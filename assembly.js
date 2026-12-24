import { createReadStream, statSync } from 'fs';
import { fetchWithTimeout, isRetriableStatus, sleep, withRetry } from './http.js';
import { applyReplacements, compileReplacements } from './vocabulary.js';

// AssemblyAI — облачный провайдер: транскрипт + диаризация в одном вызове,
// с подсказкой числа спикеров (speakers_expected). Язык задаётся явно или
// определяется AssemblyAI автоматически.
// Возвращает utterances {speaker, start(сек), end, transcript}; speaker — буква
// A/B/C как её отдаёт AssemblyAI (метки «Speaker A/B/C»). formatMarkdown/
// getSpeakerPreviews/assembleMarkdown работают с любым типом метки.
const API = 'https://api.assemblyai.com/v2';
const UPLOAD_TIMEOUT_MS = 30 * 60000;
const SUBMIT_TIMEOUT_MS = 60000;
const POLL_FETCH_TIMEOUT_MS = 30000;

// Поллинг: жёсткий дедлайн на весь job + терпимость к транзиентным сбоям.
// Сколько НЕУДАЧНЫХ опросов подряд терпим, прежде чем сдаться (сеть/5xx/429).
const MAX_POLL_FAILURES = 5;

function assemblyAuthError(stage, status, detail = '') {
  const e = new Error(`AssemblyAI ${stage}: неверный API-ключ или он деактивирован (${status})${detail ? `: ${detail}` : ''}`);
  e.isAuthError = true;
  e.provider = 'assembly';
  return e;
}

// Диаризация иногда схлопывается: на длинной записи AssemblyAI отдаёт одного
// спикера и одну-две utterance на весь файл — навигации по такому транскрипту
// нет. Признак: спикер один И реплики реже одной на COLLAPSE_DENSITY_S, на
// записи от COLLAPSE_MIN_DURATION_S. Спикер один, поэтому переход на абзацы
// ничего не различает хуже — только добавляет таймстампы.
// Оба порога обязаны быть binding: 60 с даёт минимум один таймстамп в минуту,
// 120 с отсекает короткие клипы, где одна реплика на весь файл — норма.
const COLLAPSE_MIN_DURATION_S = 120;
const COLLAPSE_DENSITY_S = 60;

// Доля текста, ниже которой абзацы считаются неполным ответом и отбрасываются:
// оплаченный транскрипт нельзя подменить усечённой версией самого себя.
const COVERAGE_MIN_RATIO = 0.9;

export function isDiarizationCollapsed(utterances, duration) {
  if (!Array.isArray(utterances) || utterances.length === 0) return false;
  if (!(duration >= COLLAPSE_MIN_DURATION_S)) return false;
  const speakers = new Set(utterances.map(u => u.speaker));
  return speakers.size <= 1 && utterances.length < duration / COLLAPSE_DENSITY_S;
}

const textLength = (arr) => arr.reduce((n, u) => n + (u.transcript || '').length, 0);

// Обрывки диаризации: реплика до MAX_FRAGMENT_WORDS слов без знака на конце, после которой
// ДРУГОЙ спикер продолжает со строчной буквы, — начало его фразы («Мы нашли» / «себе» /
// «новую Катю, которую…»). Такая реплика вливается в следующую. Принимает её только реплика
// длиннее MAX_FRAGMENT_WORDS: иначе цепочка коротких реплик («Ну» / «да» / «нет» / «конечно.»)
// схлопнулась бы в одну. Порог и правило — как endsMidPhrase у Deepgram (transcribe.js).
// Замер 06.12.2026 на парах universal-2/stt-3-7: согласие спикеров по словам с stt-3-7
// 98,28→98,63 % (Phoenix #3, 2:35:49) и 98,44→98,90 % (интервью 36 мин); порог 4–6 слов хуже.
const MAX_FRAGMENT_WORDS = 3;
// Знак на конце, в том числе перед закрывающей кавычкой или скобкой: «Да.» — законченная фраза.
const TERMINAL = /[.,!?…:;][»"'”’)\]]*$/;

const wordCount = (text) => text.split(/\s+/).filter(Boolean).length;

// Перенос обрывков нужен там, где диаризация рвёт фразы, — у universal-2 (замер 06.12.2026). У
// stt-3-7 границы реплик точные, и перенос портит верную разметку: замер 23.12.2026 судьёй по
// голосу (20 записей) — из 33 перенесённых обрывков в 25 слова говорил тот, у кого их забрали
// (чужое «угу» или «да» посреди фразы), и только в 7 — новый спикер. Поэтому реплики stt-3-7
// остаются как есть, даже когда mergeFragments включён.
const keepsOwnBoundaries = (model) => /^assemblyai-stt-3/.test(model || '');

export function attachFragments(utterances = []) {
  const out = [...utterances];
  for (let i = out.length - 2; i >= 0; i--) {
    const cur = out[i], next = out[i + 1];
    const text = (cur.transcript || '').trim();
    const nextText = (next.transcript || '').trim();
    const words = wordCount(text);
    if (words >= 1 && words <= MAX_FRAGMENT_WORDS
        && !TERMINAL.test(text)
        && next.speaker !== cur.speaker
        && /^\p{Ll}/u.test(nextText) // первая буква строчная; цифра или знак — не строчная
        && wordCount(nextText) > MAX_FRAGMENT_WORDS) {
      out.splice(i, 2, { ...next, start: cur.start, transcript: `${text} ${nextText}` });
    }
  }
  return out;
}

// Абзацы уже посчитанного job'а — отдельный ресурс того же транскрипта, повторно
// НЕ биллится. Нужны только как фоллбэк, поэтому вызывающий гасит сетевые ошибки:
// транскрипт уже получен, терять его из-за абзацев нельзя.
async function fetchParagraphs(id, {
  apiKey,
  timeoutMs = POLL_FETCH_TIMEOUT_MS,
  retryAttempts = 3,
  retryBaseMs = 1000,
} = {}) {
  const r = await withRetry(
    () => fetchWithTimeout(
      `${API}/transcript/${id}/paragraphs`,
      { headers: { authorization: apiKey } },
      { timeoutMs, service: 'AssemblyAI paragraphs' }
    ),
    { attempts: retryAttempts, baseMs: retryBaseMs }
  );
  if (!r.ok) {
    // Тело читаем всегда: недоеденный body undici держит сокет до GC.
    const detail = (await r.text().catch(() => '')).slice(0, 200);
    throw new Error(`AssemblyAI paragraphs (${r.status})${detail ? `: ${detail}` : ''}`);
  }
  const { paragraphs = [] } = await r.json();
  return paragraphs;
}

export async function uploadAssembly(audioPath, {
  apiKey,
  log = () => {},
  uploadTimeoutMs = UPLOAD_TIMEOUT_MS,
  retryAttempts = 3,
  retryBaseMs = 1000,
} = {}) {
  if (!apiKey) throw new Error('Нет ключа AssemblyAI');

  log('загрузка аудио…');
  const size = statSync(audioPath).size;
  const up = await withRetry(
    () => fetchWithTimeout(`${API}/upload`, {
      method: 'POST',
      headers: {
        authorization: apiKey,
        'content-type': 'application/octet-stream',
        'content-length': String(size),
      },
      body: createReadStream(audioPath),
      duplex: 'half',
    }, { timeoutMs: uploadTimeoutMs, service: 'AssemblyAI upload' }),
    { attempts: retryAttempts, baseMs: retryBaseMs }
  );
  if (!up.ok) {
    const detail = (await up.text()).slice(0, 200);
    if (up.status === 401 || up.status === 403) throw assemblyAuthError('upload', up.status, detail);
    throw new Error(`AssemblyAI upload (${up.status}): ${detail}`);
  }
  const { upload_url } = await up.json();
  return upload_url;
}

// speechModels — список моделей по приоритету (speech_models). Без него AssemblyAI берёт
// дефолт аккаунта, и язык, которого в дефолтной модели нет, молча уходит на запасную: так
// русский распознавала старая universal-2, хотя у AssemblyAI уже была модель с русским.
// keyterms — слова и фразы, которые модель должна узнавать (keyterms_prompt): жаргон,
// названия инструментов, имена. Пустые и не переданные параметры в запрос не попадают.
// mergeFragments — обрывки диаризации вливаются в фразу следующего спикера (attachFragments);
// replacements — правила {from, to} поверх текста реплик (vocabulary.js, ASSEMBLY_REPLACEMENTS).
// relabel — сверка спикеров по голосу: async (words, { speakers }) → { utterances, …числа } или null,
// если сверять нечего (собирает её CLI: voices.js + voiceprint.js). В результате voiceCheck — числа
// сверки или { error }, если она не удалась: реплики тогда остаются как у AssemblyAI.
// По умолчанию все три выключены: вызывающие без этих опций получают ответ как раньше.
export async function transcribeAssembly(audioPath, {
  apiKey, lang = 'ru', detectLanguage = false, speakersExpected = 0, log = () => {},
  speechModels = [],
  keyterms = [],
  mergeFragments = false,
  replacements = [],
  relabel = null,
  pollIntervalMs = 3000,
  pollTimeoutMs = 60 * 60000, // дедлайн всего поллинга; иначе завис job = завис вызывающий
  uploadTimeoutMs = UPLOAD_TIMEOUT_MS,
  submitTimeoutMs = SUBMIT_TIMEOUT_MS,
  pollFetchTimeoutMs = POLL_FETCH_TIMEOUT_MS,
  retryAttempts = 3,
  retryBaseMs = 1000,
  uploadUrl = '',
}) {
  if (!apiKey) throw new Error('Нет ключа AssemblyAI');
  // Неверное правило замены — ошибка до загрузки и платного распознавания.
  const rules = compileReplacements(replacements);

  // 1. Загрузка аудио (raw bytes) → upload_url.
  const upload_url = uploadUrl || await uploadAssembly(audioPath, {
    apiKey,
    log,
    uploadTimeoutMs,
    retryAttempts,
    retryBaseMs,
  });

  // 2. Запуск задачи: диаризация + (опц.) подсказка числа спикеров.
  log('распознавание + диаризация…');
  const submitBody = { audio_url: upload_url, speaker_labels: true };
  if (detectLanguage) submitBody.language_detection = true; // авто-язык; language_code НЕ слать
  else submitBody.language_code = lang; // ручной язык
  // Точное число — жёсткий предел: если AssemblyAI приняла одного человека в разной обстановке за
  // нескольких, лишние метки она приклеивает к чужим (замер 24.12.2026: до 12 % слов записи не у
  // того). С relabel просим «не меньше», а лишние метки сводятся по голосу.
  if (relabel && speakersExpected > 1) submitBody.speaker_options = { min_speakers_expected: speakersExpected };
  else if (speakersExpected > 0) submitBody.speakers_expected = speakersExpected;
  if (speechModels?.length) submitBody.speech_models = speechModels;
  if (keyterms?.length) submitBody.keyterms_prompt = keyterms;
  const sub = await withRetry(
    () => fetchWithTimeout(`${API}/transcript`, {
      method: 'POST',
      headers: { authorization: apiKey, 'content-type': 'application/json' },
      body: JSON.stringify(submitBody),
    }, { timeoutMs: submitTimeoutMs, service: 'AssemblyAI submit' }),
    // Submit is not idempotent: if AssemblyAI accepted the request but returned
    // 408/429/5xx, retrying can create a second billable job. Retry only throws
    // where fetch did not produce a server response.
    { attempts: retryAttempts, baseMs: retryBaseMs, retryStatuses: false }
  );
  if (!sub.ok) {
    const detail = (await sub.text()).slice(0, 200);
    if (sub.status === 401 || sub.status === 403) throw assemblyAuthError('submit', sub.status, detail);
    throw new Error(`AssemblyAI submit (${sub.status}): ${detail}`);
  }
  const { id } = await sub.json();

  // 3. Поллинг до готовности — с дедлайном и устойчивостью к транзиентным сбоям.
  // Job уже отправлен и БИЛЛИТСЯ: бросить его из-за одного сетевого чиха нельзя —
  // ретрай вызывающего перезальёт аудио и пересабмитит job (двойной счёт). Поэтому
  // сетевые ошибки и 5xx/408/429 ретраим с бэкоффом; жёстко падаем только по
  // дедлайну, по t.status === 'error' или по невосстановимому 4xx (ключ/джоб протух).
  const deadline = Date.now() + pollTimeoutMs;
  let failures = 0; // неудачные опросы ПОДРЯД; сбрасывается успешным ответом
  let t;
  for (;;) {
    if (Date.now() >= deadline) {
      throw new Error(`AssemblyAI: job ${id} не завершился за ${Math.round(pollTimeoutMs / 60000)} мин — прекращаю поллинг`);
    }
    await sleep(Math.min(pollIntervalMs * 2 ** failures, 60000)); // сбои → реже опрос
    try {
      const r = await fetchWithTimeout(
        `${API}/transcript/${id}`,
        { headers: { authorization: apiKey } },
        { timeoutMs: pollFetchTimeoutMs, service: 'AssemblyAI poll' }
      );
      if (!r.ok) {
        if (r.status >= 400 && r.status < 500 && r.status !== 408 && r.status !== 429) {
          const detail = (await r.text()).slice(0, 200);
          if (r.status === 401 || r.status === 403) {
            throw Object.assign(assemblyAuthError('poll', r.status, detail), { fatal: true });
          }
          // Невосстановимо (401/403/404…): ретраи бессмысленны, падаем сразу.
          throw Object.assign(
            new Error(`AssemblyAI poll (${r.status}): ${detail}`),
            { fatal: true }
          );
        }
        if (isRetriableStatus(r.status)) await r.text().catch(() => {});
        throw new Error(`AssemblyAI poll (${r.status})`); // 5xx/408/429 — транзиентно
      }
      t = await r.json();
      failures = 0;
    } catch (e) {
      if (e.fatal) throw e;
      failures++;
      if (failures > MAX_POLL_FAILURES) {
        throw new Error(`AssemblyAI: поллинг job ${id} не восстановился после ${failures} сбоев подряд: ${e.message}`);
      }
      log(`сбой поллинга (${failures}/${MAX_POLL_FAILURES}): ${e.message} — повторю…`);
      continue;
    }
    if (t.status === 'completed') break;
    if (t.status === 'error') throw new Error(`AssemblyAI: ${t.error || 'ошибка обработки'}`);
    log(`статус: ${t.status}…`);
  }

  // 4. Маппинг utterances: метку спикера (A/B/C) СОХРАНЯЕМ как есть, время мс → сек.
  //    Именование — не дело движка: «Speaker A/B/C» переименовывают позже (Telegram/CLI).
  let utterances = (t.utterances || []).map(u => ({
    speaker: u.speaker,
    start: (u.start || 0) / 1000,
    end: (u.end || 0) / 1000,
    transcript: u.text || '',
  }));
  const duration = t.audio_duration || (utterances.at(-1)?.end ?? 0);

  // 5. Диаризация схлопнулась — режем по абзацам того же job'а (см. isDiarizationCollapsed).
  let diarizationFallback = false;
  if (isDiarizationCollapsed(utterances, duration)) {
    log('диаризация не разделила реплики — беру абзацы');
    try {
      const paragraphs = await fetchParagraphs(id, {
        apiKey, timeoutMs: pollFetchTimeoutMs, retryAttempts, retryBaseMs,
      });
      const byParagraph = paragraphs.map(p => ({
        speaker: utterances[0]?.speaker ?? 'A',
        start: (p.start || 0) / 1000,
        end: (p.end || 0) / 1000,
        transcript: (p.text || '').trim(),
      })).filter(u => u.transcript);
      // Абзацы должны и дробить мельче, и покрывать тот же текст: частичный
      // ответ прошёл бы первую проверку и молча срезал часть оплаченного
      // транскрипта.
      const covered = textLength(byParagraph) >= textLength(utterances) * COVERAGE_MIN_RATIO;
      if (byParagraph.length > utterances.length && covered) {
        utterances = byParagraph;
        diarizationFallback = true;
        log(`абзацев: ${utterances.length}`);
      } else if (!covered) {
        log(`абзацы покрывают лишь часть текста (${textLength(byParagraph)} из ${textLength(utterances)}) — оставляю реплики как есть`);
      }
    } catch (e) {
      // Сетевые сбои и ответы не-2xx гасим: транскрипт уже есть и уже оплачен.
      // Ошибка в самом коде фоллбэка — не то же самое, её надо видеть.
      if (!/AssemblyAI paragraphs|истёк таймаут/.test(e.message || '')) {
        log(`ошибка в фоллбэке на абзацы: ${e.stack || e.message}`);
      } else {
        log(`абзацы недоступны (${e.message}) — оставляю реплики как есть`);
      }
    }
  }

  // 6. Сверка спикеров по голосу. Транскрипт уже получен и оплачен: её сбой его не стоит.
  let voiceCheck = null;
  if (relabel && !diarizationFallback) {
    const words = (t.words || []).map(w => ({
      text: w.text, speaker: w.speaker, start: w.start / 1000, end: w.end / 1000,
    }));
    try {
      // После сверки реплики собираются из слов заново, а текст меняться не должен.
      const text = utterances.map(u => u.transcript).join(' ');
      if (!words.every(w => w.speaker) || words.map(w => w.text).join(' ') !== text) {
        throw new Error('слова ответа AssemblyAI не складываются в её реплики');
      }
      const checked = await relabel(words, { speakers: speakersExpected });
      if (checked) {
        const { utterances: byVoice, ...stats } = checked;
        utterances = byVoice;
        voiceCheck = { ...stats, words: words.length };
      }
    } catch (e) {
      voiceCheck = { error: e.message };
    }
  }

  // 7. Обрывки — к фразе следующего спикера (границы, сверенные по голосу, уже на месте), затем
  //    замены по словарю.
  const voiced = voiceCheck && !voiceCheck.error;
  if (mergeFragments && !voiced && !keepsOwnBoundaries(t.speech_model_used)) utterances = attachFragments(utterances);
  let replaced = 0;
  if (rules.length) {
    utterances = utterances.map(u => {
      const r = applyReplacements(u.transcript, rules);
      replaced += r.count;
      return r.count ? { ...u, transcript: r.text } : u;
    });
  }

  return {
    utterances,
    duration,
    speakers: new Set(utterances.map(u => u.speaker)).size,
    diarizationFallback,
    // Модель, которая распознала запись на самом деле: по ней вызывающий видит уход на запасную.
    speechModel: t.speech_model_used || '',
    // Язык записи: заданный или определённый AssemblyAI (language_code в ответе).
    language: t.language_code || '',
    replacements: replaced,
    voiceCheck,
  };
}
