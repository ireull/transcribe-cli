import { execFileSync } from 'child_process';
import { createReadStream, readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, rmSync } from 'fs';
import { tmpdir, platform } from 'os';
import { join, basename, extname } from 'path';
import { randomBytes } from 'crypto';
import chalk from 'chalk';
import ora from 'ora';
import {
  DIRECT_AUDIO, MIME_MAP, convertToOpus, assembleMarkdown, transcribeToUtterances, uploadForAssembly,
  isRussianOnUniversal2, UNIVERSAL2_WARNING, formatTs,
} from './engine.js';
import { compileReplacements, deepgramKeyterms, limitKeyterms } from './vocabulary.js';
import { relabelByVoice, utterancesFromWords } from './voices.js';
import { fetchWithTimeout, withRetry } from './http.js';

// Реэкспорт ядровых утилит — публичная поверхность transcribe.js не меняется
// (их импортируют app.js и тесты). Единый источник — engine.js.
export { formatTs, opusEncodeArgs, speakerLabel } from './engine.js';

const DEEPGRAM_API = 'https://api.deepgram.com/v1/listen';
const DEEPGRAM_TIMEOUT_MS = 30 * 60000;

// Централизованный реестр временных директорий: чтобы при SIGINT/SIGTERM/exit
// мы могли вычистить ВСЕ активные tmp, а не только ту, которую "видит" конкретная
// функция. Без этого Ctrl-C во время скачивания из Drive оставлял многогигабайтные
// недокачанные файлы в /tmp.
const activeTmpDirs = new Set();
let signalsInstalled = false;

// Необязательная долгая работа (сверка спикеров по голосу): первое Ctrl+C прерывает только её —
// расшифровка уже получена и оплачена. Второе завершает программу, как обычно.
let interruptOptional = null;

function cleanAllTmpDirs() {
  for (const d of activeTmpDirs) {
    try { rmSync(d, { recursive: true, force: true }); } catch {}
  }
  activeTmpDirs.clear();
}

function installSignalHandlers() {
  if (signalsInstalled) return;
  signalsInstalled = true;
  const onSignal = (code) => () => {
    if (code === 130 && interruptOptional) {
      interruptOptional();
      interruptOptional = null;
      return;
    }
    const hadTmps = activeTmpDirs.size > 0;
    cleanAllTmpDirs();
    if (hadTmps) console.error(chalk.dim('\n  Прервано. Временные файлы удалены.'));
    process.exit(code);
  };
  process.on('SIGINT',  onSignal(130));
  process.on('SIGTERM', onSignal(143));
  // Safety net: если finally не отработал (uncaughtException, нестандартный выход)
  process.on('exit', cleanAllTmpDirs);
}

export function makeTmp() {
  const d = join(tmpdir(), `transcribe-${randomBytes(4).toString('hex')}`);
  mkdirSync(d, { recursive: true });
  activeTmpDirs.add(d);
  installSignalHandlers();
  return d;
}

export function cleanTmp(d) {
  activeTmpDirs.delete(d);
  try { rmSync(d, { recursive: true, force: true }); } catch {}
}

export function isUrl(s) { return /^https?:\/\//.test(s.trim()); }

export function sanitizeFilename(name) {
  let c = name.replace(/[\\/:*?"<>|]/g, '_').trim().slice(0, 120);
  if (platform() === 'win32') {
    const reserved = new Set(['CON','PRN','AUX','NUL',...[...Array(10)].map((_,i)=>`COM${i}`),...[...Array(10)].map((_,i)=>`LPT${i}`)]);
    if (reserved.has(c.toUpperCase().split('.')[0])) c = `_${c}`;
  }
  return c || 'transcript';
}

// Сам ничего не печатает: сообщение даёт вызывающий через Error — оно и так выводится (спиннером
// или onError), а лишняя строка в stdout ломала тихий режим, где там только пути файлов.
function checkBin(name) {
  try {
    execFileSync(platform() === 'win32' ? 'where' : 'which', [name], { stdio: 'pipe' });
    return true;
  } catch {
    return false;
  }
}

// Окружение для subprocess — принудительный UTF-8 для yt-dlp (Python)
const SUBPROCESS_ENV = { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' };

function getVideoTitle(url) {
  try {
    // execFileSync с argv (не shell-строкой): имя/URL не парсятся шеллом — нет инъекции
    // через `$(...)`/backticks в путях и ссылках (tree-режим скармливает произвольные имена файлов).
    return execFileSync('yt-dlp', ['--get-title', '--no-playlist', url], {
      encoding: 'utf-8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'],
      env: SUBPROCESS_ENV,
    }).trim().slice(0, 200);
  } catch { return ''; }
}

function downloadAudio(url, tmp) {
  if (!checkBin('yt-dlp')) {
    throw new Error('yt-dlp не найден. Установите: pip install yt-dlp');
  }
  const out = join(tmp, 'audio.%(ext)s');
  try {
    // opus вместо wav: файл в ~10× меньше, Deepgram его жуёт напрямую (он в DIRECT_AUDIO),
    // и fetch не падает по таймауту на длинных роликах.
    execFileSync('yt-dlp', ['-x', '--audio-format', 'opus', '--audio-quality', '0', '-o', out, '--no-playlist', '--concurrent-fragments', '4', '--quiet', url], {
      stdio: ['pipe', 'pipe', 'pipe'], timeout: 3600000,
      env: SUBPROCESS_ENV,
    });
  } catch (e) {
    const stderr = (e.stderr?.toString() || '').trim();
    if (e.killed || e.signal === 'SIGTERM') {
      throw new Error('Скачивание прервано: превышен таймаут (60 мин). Попробуйте скачать видео вручную через yt-dlp');
    }
    if (stderr.includes('is not a valid URL'))        throw new Error(`Невалидная ссылка: ${url}`);
    if (stderr.includes('Video unavailable'))          throw new Error('Видео недоступно (удалено, приватное или заблокировано в вашем регионе)');
    if (stderr.includes('Private video'))              throw new Error('Видео приватное — нет доступа');
    if (stderr.includes('Sign in to confirm'))         throw new Error('YouTube требует авторизацию для этого видео (возрастное ограничение или региональная блокировка)');
    if (stderr.includes('This live event will begin')) throw new Error('Стрим ещё не начался — дождитесь начала трансляции');
    if (stderr.includes('Premieres in'))               throw new Error('Это премьера — видео ещё не вышло');
    if (stderr.includes('HTTP Error 403'))             throw new Error('Доступ запрещён (403). Попробуйте обновить yt-dlp: pip install -U yt-dlp');
    if (stderr.includes('HTTP Error 429'))             throw new Error('Слишком много запросов (429). Подождите пару минут и попробуйте снова');
    if (stderr.includes('Unable to download'))         throw new Error(`Не удалось скачать: ${stderr.split('\n').pop()}`);
    if (stderr.includes('Unsupported URL'))            throw new Error(`Ссылка не поддерживается: ${url}`);
    throw new Error(`Ошибка скачивания: ${stderr || e.message}`);
  }
  const f = readdirSync(tmp).find(f => f.startsWith('audio'));
  if (!f) throw new Error('yt-dlp завершился без ошибок, но файл не создан. Попробуйте обновить yt-dlp: pip install -U yt-dlp');
  return join(tmp, f);
}

// Сборка query-параметров для Deepgram вынесена отдельно — чистая и тестируемая.
// Язык: либо автоопределение, либо явный код (оба сразу слать нельзя).
// diarize_model=latest — новый (v2) диаризатор; сам включает диаризацию и
// НЕ комбинируется с legacy `diarize=true` (Deepgram отклонит запрос при обоих).
// numerals: «двадцать три» → «23». При smart_format=true на вывод не влияет — числа цифрами
// даёт уже он (замер 23.12.2026 на nova-3, русский); параметр остаётся для вызывающих.
// keyterms — словарь терминов: по параметру keyterm на термин (запятые и переводы строк внутри
// одного параметра Deepgram молча считает одним термином). Его понимает только nova-3 — любая
// другая модель отвечает 400, поэтому с ней словарь не шлём. И никогда не шлём вместе с
// автоопределением языка: в этом сочетании Deepgram молча теряет минуты записи (замер
// 23.12.2026 — см. deepgramKeyterms в vocabulary.js).
export function buildDeepgramParams({ model = 'nova-3', lang, autoLang, speakers, numerals, keyterms = [] }) {
  const params = new URLSearchParams({
    model, smart_format: 'true', punctuate: 'true', paragraphs: 'true', utterances: 'true',
  });
  if (autoLang) params.set('detect_language', 'true');
  else params.set('language', lang);
  if (speakers) params.set('diarize_model', 'latest');
  if (numerals) params.set('numerals', 'true');
  if (/^nova-3/.test(model) && !autoLang && Array.isArray(keyterms)) for (const term of keyterms) params.append('keyterm', term);
  return params;
}

// keyterms по умолчанию нет: вызывающие без него (оркестратор) получают прежний запрос. Отказ
// из-за словаря (400 с упоминанием keyterm) — ошибка с isKeytermError, а если словарь не поместился
// в лимит — ещё и с isKeytermLimit: запрос отклонён до распознавания, вызывающий может повторить
// его без словаря.
export async function callDeepgram(filePath, {
  model, lang, autoLang, speakers, numerals, keyterms, apiKey,
  timeoutMs = DEEPGRAM_TIMEOUT_MS,
  retryAttempts = 3,
  retryBaseMs = 1000,
}) {
  const ext = extname(filePath).toLowerCase();
  const size = statSync(filePath).size;
  const params = buildDeepgramParams({ model, lang, autoLang, speakers, numerals, keyterms });

  let resp;
  try {
    resp = await withRetry(
      () => fetchWithTimeout(`${DEEPGRAM_API}?${params}`, {
        method: 'POST',
        headers: {
          Authorization: `Token ${apiKey}`,
          'Content-Type': MIME_MAP[ext] || 'application/octet-stream',
          'Content-Length': String(size),
        },
        body: createReadStream(filePath),
        duplex: 'half',
      }, { timeoutMs, service: 'Deepgram' }),
      { attempts: retryAttempts, baseMs: retryBaseMs }
    );
  } catch (e) {
    if (e.isTimeout) throw e;
    // Node fetch (undici) бросает голое "fetch failed" — реальная причина в e.cause.
    // Без этого пользователь видит загадочный текст без шансов на диагностику.
    const cause = e.cause || {};
    const detail = cause.code || cause.message || '';
    const sizeMb = (size / 1048576).toFixed(1);
    if (detail) throw new Error(`Сеть упала при отправке в Deepgram (${sizeMb} MB): ${detail}`);
    throw new Error(`Сеть упала при отправке в Deepgram (${sizeMb} MB): ${e.message}`);
  }
  if (!resp.ok) {
    const err = await resp.json().catch(() => ({}));
    const msg = err.err_msg || err.message || resp.statusText;
    if (resp.status === 401 || resp.status === 403) {
      const e = new Error(`Deepgram: неверный API-ключ или он деактивирован (${resp.status})`);
      e.isAuthError = true;
      e.provider = 'deepgram';
      throw e;
    }
    if (resp.status === 402) throw new Error('Deepgram: закончился баланс. Пополните на console.deepgram.com');
    if (resp.status === 413) throw new Error('Deepgram: файл слишком большой. Попробуйте обрезать аудио');
    if (resp.status === 429) throw new Error('Deepgram: слишком много запросов. Подождите минуту');
    if (resp.status >= 500) throw new Error(`Deepgram: сервер недоступен (${resp.status}). Попробуйте позже`);
    if (resp.status === 400 && /keyterm/i.test(msg)) {
      const isKeytermLimit = /keyterm limit/i.test(msg);
      throw Object.assign(
        new Error(isKeytermLimit ? 'Deepgram: словарь терминов не помещается в лимит — 500 токенов на запрос' : `Deepgram не принял словарь терминов: ${msg}`),
        { isKeytermError: true, isKeytermLimit },
      );
    }
    throw new Error(`Deepgram (${resp.status}): ${msg}`);
  }
  return resp.json();
}

// Язык, который Deepgram определил сам (detect_language): «ru, уверенность 0.97». Он выбирает
// один язык на всю запись; если ошибся, текст выходит мусором, и без этой строки непонятно почему.
// Пусто, если язык был задан явно или в ответе его нет.
export function detectedLanguage(data) {
  const channel = data?.results?.channels?.[0];
  if (!channel?.detected_language) return '';
  const confidence = Number(channel.language_confidence);
  return channel.language_confidence != null && Number.isFinite(confidence)
    ? `${channel.detected_language}, уверенность ${confidence.toFixed(2)}`
    : channel.detected_language;
}

export function formatMarkdown(data, speakers, title = '', speakerNames = {}, merge = true) {
  const results = data?.results || {};

  // Диаризованный путь — единый сборщик из движка (один источник правды для
  // рендера спикеров; так CLI и сервис не форкаются).
  if (speakers && results.utterances) {
    return assembleMarkdown({
      utterances: results.utterances,
      duration: data?.metadata?.duration || 0,
      title, speakerNames, merge,
      model: data?.metadata?.speechModel || '',
    });
  }

  // Путь без спикеров (Deepgram paragraphs/channels): шапка + параграфы.
  const lines = [];
  if (title) lines.push(`# ${title}`, '');

  const dur = data?.metadata?.duration || 0;
  if (dur) {
    let s = Math.floor(dur);
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    lines.push(`> Длительность: ${h ? h + ':' + String(m).padStart(2,'0') : m}:${String(s).padStart(2,'0')}`, '');
  }

  const alt = results.channels?.[0]?.alternatives?.[0] || {};
  const paras = alt?.paragraphs?.paragraphs || [];
  if (paras.length) {
    for (const p of paras) {
      lines.push((p.sentences || []).map(s => s.text || '').join(' '), '');
    }
    return lines.join('\n');
  }
  lines.push(alt.transcript || '');
  return lines.join('\n');
}

// Deepgram режет utterances не по смене спикера: в быстром диалоге слова двух людей
// попадают в одну реплику, а `speaker` у неё один. Метки слов точнее — режем по ним,
// с двумя поправками на их шум. Метка, которой нет ни у одной реплики, спикером не
// считается: новое имя в переименовании хуже слова у соседа. Короткий кусок, оборванный
// посреди фразы, относится к следующим словам: реплика не заканчивается на полуслове.
// speaker_confidence здесь не годится: её шкала разная от записи к записи.
const MAX_FRAGMENT_WORDS = 3;

const wordText = w => w.punctuated_word ?? w.word;

function endsMidPhrase(run, next) {
  return run.words.length <= MAX_FRAGMENT_WORDS
    && !/[.,!?…:;]$/.test(wordText(run.words.at(-1)))
    && /^\p{Ll}/u.test(wordText(next.words[0]));
}

function addToRuns(runs, speaker, words) {
  const last = runs.at(-1);
  if (last?.speaker === speaker) last.words.push(...words);
  else runs.push({ speaker, words: [...words] });
}

export function splitBySpeaker(utterances = []) {
  const known = new Set(utterances.map(u => u.speaker));
  return utterances.flatMap(u => {
    const labeled = [];
    for (const w of u.words || []) {
      addToRuns(labeled, known.has(w.speaker) ? w.speaker : (labeled.at(-1)?.speaker ?? u.speaker), [w]);
    }
    // С конца: обрывок перед обрывком должен увидеть уже итогового спикера.
    for (let i = labeled.length - 2; i >= 0; i--) {
      if (endsMidPhrase(labeled[i], labeled[i + 1])) labeled[i].speaker = labeled[i + 1].speaker;
    }
    const runs = [];
    for (const { speaker, words } of labeled) addToRuns(runs, speaker, words);

    if (!runs.length || (runs.length === 1 && runs[0].speaker === u.speaker)) return [u];
    return runs.map(({ speaker, words }) => ({
      ...u,
      speaker,
      start: words[0].start,
      end: words.at(-1).end,
      transcript: words.map(wordText).join(' '),
      words,
    }));
  });
}

// ─── Число спикеров у Deepgram ──────────────────────────────────────────────
// Подсказать число спикеров Deepgram нельзя, а лишних он находит часто: на записи двоих — трое, и
// у третьего обрывки чужих фраз да отдельные «угу». Когда число известно, оставляем самых
// говорящих, а реплики остальных раздаём. Кому — решают правила ниже; они выбраны замером
// 23.12.2026 на 20 записях (617 минут, от двух до четырёх человек; 234 серии лишних реплик,
// сверка с уже принятыми расшифровками): «отдать предыдущему» совпало в 52 % серий, эти правила —
// в 76 % (на записях, которые при подборе правил не смотрели, — 75 %). Больше всего дают правило
// про собеседника и правило про отклик слушателя; лишние реплики — 2–4 % слов записи.

// Конец фразы. Запятая фразу не заканчивает: «Но с другой стороны, / мы это не тестировали».
const ENDS_PHRASE = /[.!?…][»"'”’)\]]*$/;
// Оборванное начало: «Тогда...» — человек запнулся и начал заново.
const TRAILS_OFF = /(?:\.\.\.|…)[»"'”’)\]]*$/;

const textOf = u => String(u?.transcript ?? '').trim();
const wordCount = u => (textOf(u) ? textOf(u).split(/\s+/).length : 0);

// Вторая реплика продолжает первую посреди фразы: та не закончена, эта начинается со строчной.
function continuesPhrase(before, after) {
  return !!before && !!after && !ENDS_PHRASE.test(before) && /^\p{Ll}/u.test(after);
}

// Отклик слушателя: с таких слов начинают, когда дослушали чужую речь («Угу.», «Понятно.»,
// «Да, конечно.»). На стыке двух спикеров такую реплику говорит тот, кто заговорит следом: на
// замере 23.12.2026 — 9 таких серий из 11. Остальные серии на стыке чаще принадлежат предыдущему
// (13 из 20). Случаев немного, но правило одинаково сработало на записях, по которым его
// подбирали, и на остальных (3 из 4 и 6 из 7).
const LISTENER_WORDS = new Set(('угу ага мгм мхм понял поняла понятно окей ок ok okay хорошо ясно точно конечно спасибо '
  + 'класс круто супер отлично да нет ого вау серьезно правда согласен согласна интересно').split(' '));
// Первое слово реплики: знаки — в пробел, так что «Да-да.» начинается с «да».
const firstWord = text => text.toLowerCase().replace(/ё/g, 'е').replace(/[^\p{L}]+/gu, ' ').trim().split(' ')[0] || '';

// Кому из оставленных спикеров отдать серию лишних реплик. prev и next — реплики оставленных
// спикеров вокруг серии (с края записи одной из них нет); interlocutor() — собеседник того, кто
// говорит вокруг серии.
function foldTarget(prev, run, next, interlocutor) {
  if (!prev) return next.speaker;
  if (!next) return prev.speaker;
  const first = textOf(run[0]);
  const last = textOf(run.at(-1));
  if (continuesPhrase(textOf(prev), first)) return prev.speaker;   // конец чужой фразы
  if (continuesPhrase(last, textOf(next))) return next.speaker;    // начало чужой фразы
  if (TRAILS_OFF.test(last)) return next.speaker;                  // запнулся и начал заново
  // Законченная реплика посреди речи одного человека — вопрос или «угу» его собеседника (на
  // замере — 56 серий из 85; тому, кто говорит вокруг, принадлежали 27).
  if (prev.speaker === next.speaker) return interlocutor();
  // На стыке двух спикеров: отклик слушателя — следующему, всё остальное — предыдущему.
  return LISTENER_WORDS.has(firstWord(first)) ? next.speaker : prev.speaker;
}

/**
 * Оставляет в записи не больше `max` спикеров: самых говорящих (по словам; при равенстве — того,
 * кто заговорил раньше). Реплики остальных раздаются оставленным — см. foldTarget; подряд идущие
 * лишние реплики уходят одной серией. Числовые метки (Deepgram) после этого идут подряд по
 * появлению: иначе на записи двоих остались бы «Speaker 1» и «Speaker 3».
 *
 * Только убирает лишних: разделить спикеров, которых диаризация слила, нельзя. Вход не меняется.
 *
 * @param {Array<{speaker:any, transcript:string, words?:Array}>} utterances
 * @param {number} max  0 (и всё, что меньше одного или не число) — не ограничивать
 * @returns {{utterances:Array, found:number, folded:Array<{id:any, words:number, share:number}>}}
 *   found — сколько спикеров было; folded — убранные спикеры с объёмом речи (share — доля слов
 *   записи). Нечего убирать — тот же массив и пустой folded.
 */
export function limitSpeakers(utterances = [], max = 0) {
  const volume = new Map(); // спикер → слов; порядок ключей — порядок появления
  let total = 0;
  for (const u of utterances) {
    volume.set(u.speaker, (volume.get(u.speaker) || 0) + wordCount(u));
    total += wordCount(u);
  }
  const found = volume.size;
  // Сюда может прийти не только целое из -n: дробное число — как целое, меньше одного и не число —
  // не ограничивать. Падать нельзя: транскрипт уже получен и оплачен.
  const limit = Math.floor(Number(max));
  if (!(limit >= 1) || found <= limit) return { utterances, found, folded: [] };

  // Сортируем номера, а не сами метки: метка может быть и undefined, а его sort всегда ставит в конец.
  const ids = [...volume.keys()];
  const ranked = ids.map((_, i) => i).sort((a, b) => volume.get(ids[b]) - volume.get(ids[a]) || a - b).map(i => ids[i]);
  const kept = ranked.slice(0, limit);
  const folded = ranked.slice(limit).map(id => ({ id, words: volume.get(id), share: total ? volume.get(id) / total : 0 }));
  const isKept = u => kept.includes(u.speaker);

  // Собеседник спикера в этом месте записи: кто из остальных оставленных говорил последним перед
  // серией (никто — кто первым заговорит после). Когда оставлено двое, это всегда второй из них.
  const interlocutorAt = (i, speaker) => {
    const other = u => isKept(u) && u.speaker !== speaker;
    for (let k = i - 1; k >= 0; k--) if (other(utterances[k])) return utterances[k].speaker;
    // Метка может быть и undefined (реплика без спикера) — поэтому смотрим, нашлась ли реплика.
    const later = utterances.slice(i).find(other);
    return later ? later.speaker : speaker;
  };

  const target = utterances.map(u => u.speaker);
  for (let i = 0; i < utterances.length; i++) {
    if (isKept(utterances[i])) continue;
    let j = i;
    while (j + 1 < utterances.length && !isKept(utterances[j + 1])) j++;
    const to = foldTarget(utterances[i - 1], utterances.slice(i, j + 1), utterances[j + 1],
      () => interlocutorAt(i, utterances[i - 1].speaker));
    for (let k = i; k <= j; k++) target[k] = to;
    i = j;
  }

  // Числовые метки — подряд по появлению; буквенные оставляем как есть.
  const renumber = new Map();
  if (kept.every(id => Number.isInteger(id))) {
    for (const id of target) if (!renumber.has(id)) renumber.set(id, renumber.size);
  }
  const relabel = id => (renumber.has(id) ? renumber.get(id) : id);
  return {
    found,
    folded,
    utterances: utterances.map((u, i) => {
      const speaker = relabel(target[i]);
      if (speaker === u.speaker) return u;
      return { ...u, speaker, ...(Array.isArray(u.words) ? { words: u.words.map(w => ({ ...w, speaker })) } : {}) };
    }),
  };
}

// Строка превью не длиннее maxChars: режем по границе слова и ставим «…».
function clipText(text, maxChars) {
  if (text.length <= maxChars) return text;
  const head = text.slice(0, maxChars + 1); // +1: пробел ровно на границе — тоже граница слова
  const cut = head.lastIndexOf(' ');
  return `${(cut > 0 ? head.slice(0, cut) : text.slice(0, maxChars)).trimEnd()}…`;
}

/**
 * Спикеры записи и реплики, по которым человека можно узнать по смыслу: `first` первых и самая
 * длинная из остальных (у неё `longest: true`). Первые реплики лишнего спикера, которого
 * придумала диаризация, — обрывки, а длинная фраза показывает, чья это на самом деле речь.
 * Объём речи — `utterances`, `words`, `share` (доля слов записи) — по полному тексту; текст строк
 * обрезается до `maxChars`: реплика AssemblyAI бывает на несколько минут. Пустые реплики не
 * считаются. Порядок спикеров — по появлению, строк — по времени.
 *
 * Функцию импортирует оркестратор (карточка в Telegram берёт первые три строки) — форму
 * `[{id, lines: [{text, start}]}]` не ломать, новые поля только добавлять.
 *
 * @returns {Array<{id:any, lines:Array<{text:string,start:number,longest?:boolean}>,
 *                  utterances:number, words:number, share:number}>}
 */
export function getSpeakerPreviews(data, { first = 2, maxChars = 280 } = {}) {
  const bySpeaker = new Map();
  let totalWords = 0;
  for (const u of data?.results?.utterances || []) {
    if (u.speaker == null) continue;
    const text = (u.transcript || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const words = text.split(' ').length;
    totalWords += words;
    if (!bySpeaker.has(u.speaker)) bySpeaker.set(u.speaker, { said: [], words: 0 });
    const s = bySpeaker.get(u.speaker);
    s.said.push({ text, start: u.start ?? 0 });
    s.words += words;
  }
  return [...bySpeaker.entries()].map(([id, { said, words }]) => {
    const lines = said.slice(0, first);
    // Из одинаково длинных — более ранняя: строгое «больше» не даёт поздней её вытеснить.
    const longest = said.slice(first).reduce((best, l) => (!best || l.text.length > best.text.length ? l : best), null);
    if (longest) lines.push({ ...longest, longest: true });
    return {
      id,
      lines: lines.map(l => ({ ...l, text: clipText(l.text, maxChars) })),
      utterances: said.length,
      words,
      share: totalWords ? words / totalWords : 0,
    };
  });
}

// Русское склонение по числу: plural(2, 'спикер', 'спикера', 'спикеров').
function plural(n, one, few, many) {
  const tens = Math.abs(n) % 100, units = Math.abs(n) % 10;
  if (tens > 10 && tens < 20) return many;
  return units === 1 ? one : units >= 2 && units <= 4 ? few : many;
}

// Доля в процентах для сообщений: меньше процента — «<1», как в превью спикеров.
const percent = share => (share > 0 && share < 0.01 ? '<1' : String(Math.round(share * 100)));

// Спикер с такой долей слов среди убранных — скорее ошибка в числе спикеров, чем выдумка
// диаризации: на замере лишние спикеры занимали до 4 % слов записи (медиана по архиву — 1,4 %).
const SUSPICIOUS_FOLDED_SHARE = 0.1;

// Что сделало ограничение числа спикеров у Deepgram (limitSpeakers) — человеку. Сводка печатается
// только в обычном режиме, а два случая — предупреждения и в тихом: спикеров нашлось меньше, чем
// просили (ограничение только убирает лишних, разделить слившихся нельзя), и среди убранных
// спикер с заметной долей речи.
function reportSpeakerLimit({ found, folded }, max, { warn, quiet }) {
  if (found < max) {
    if (found > 0) {
      warn(`Deepgram различил ${found} ${plural(found, 'спикера', 'спикеров', 'спикеров')} из ${max}: число спикеров ему подсказать нельзя. Такую запись лучше разделит AssemblyAI — ему число задаётся до распознавания.`);
    }
    return;
  }
  if (!folded.length) return;
  const words = folded.reduce((sum, f) => sum + f.words, 0);
  const share = folded.reduce((sum, f) => sum + f.share, 0);
  if (!quiet) {
    console.log(chalk.dim(`  Спикеров: ${found} → ${max}. Реплики лишних (${words} ${plural(words, 'слово', 'слова', 'слов')}, ${percent(share)}% записи) отданы оставшимся.`));
  }
  const biggest = Math.max(...folded.map(f => f.share));
  if (biggest >= SUSPICIOUS_FOLDED_SHARE) {
    warn(`Среди лишних спикер с ${percent(biggest)}% слов — возможно, говорящих больше ${max}.`);
  }
}

// ─── Провалы в ответе Deepgram со словарём ──────────────────────────────────
// Со словарём терминов Deepgram может молча вернуть часть записи пустой. Замер 23.12.2026: 9 минут
// обычной речи из 45 (словарь из 50 терминов, автоопределение языка — три запроса из трёх), а со
// списком из 18 терминов те же минуты пришли прореженными: паузы без слов 99, 58, 58 и 31 с. В
// самом ответе об этом ничего не говорит. С явным языком провалов не было (5 записей целиком), но
// пять записей — не доказательство, поэтому ответ со словарём проверяем на паузы. Обычная речь
// выглядит иначе: в 20 записях без словаря (617 минут) самая длинная пауза — 45 с, а пауз от 20 с
// набиралось не больше 50 с на запись.
const GAP_MIN_S = 20;         // паузу короче не считаем
const GAP_SINGLE_S = 60;      // одна такая пауза — уже повод проверить
const GAP_TOTAL_S = 120;      // или столько в сумме: прореженный ответ
const GAP_REFILL_WORDS = 20;  // столько слов на месте пауз в ответе без словаря — там говорили

/**
 * Паузы без слов от 20 секунд: между словами, до первого слова и после последнего (для пустого
 * ответа — вся запись).
 * @param {Array<{start:number, end?:number}>} words  слова ответа Deepgram по порядку
 * @param {number} duration  длительность записи, с
 * @returns {Array<{start:number, end:number}>}
 */
export function findWordGaps(words = [], duration = 0) {
  const gaps = [];
  const add = (start, end) => { if (end - start >= GAP_MIN_S) gaps.push({ start, end }); };
  let cursor = 0;
  for (const w of words || []) {
    if (!Number.isFinite(w?.start)) continue;
    add(cursor, w.start);
    cursor = Math.max(cursor, Number.isFinite(w.end) ? w.end : w.start);
  }
  add(cursor, Number(duration) || 0);
  return gaps;
}

const gapsTotal = gaps => gaps.reduce((sum, g) => sum + g.end - g.start, 0);

/** Паузы, из-за которых ответ стоит перепроверить: одна от минуты или от двух минут в сумме. */
export function suspiciousGaps(words, duration) {
  const gaps = findWordGaps(words, duration);
  return gaps.some(g => g.end - g.start >= GAP_SINGLE_S) || gapsTotal(gaps) >= GAP_TOTAL_S ? gaps : [];
}

const deepgramWords = data => data?.results?.channels?.[0]?.alternatives?.[0]?.words || [];

// «с 09:59 по 20:00 (10 мин)»; больше двух пауз — первые две и сколько ещё.
function describeGaps(gaps) {
  const shown = gaps.slice(0, 2).map(g => `с ${formatTs(g.start)} по ${formatTs(g.end)}`).join(', ');
  const rest = gaps.length - 2;
  const minutes = gapsTotal(gaps) / 60;
  const total = minutes >= 10 ? Math.round(minutes) : String(Math.round(minutes * 10) / 10).replace('.', ',');
  return `${shown}${rest > 0 ? ` и ещё в ${rest} ${plural(rest, 'месте', 'местах', 'местах')}` : ''} (${total} мин)`;
}

// Ответ со словарём проверяем на провалы: запись с долгими паузами распознаём ещё раз без словаря
// (transcribePlain). Есть на месте пауз речь — в файл идёт второй ответ; нет — пауза настоящая,
// остаётся первый, с исправленными терминами. Второй запрос платный, но нужен редко: на замере
// таких пауз в обычных записях не было. Никакая ошибка здесь — ни сети, ни самой проверки — не
// должна стоить транскрипта: первый ответ уже получен и оплачен.
async function recheckGaps(raw, transcribePlain, { spinner, warn, quiet }) {
  try {
    const gaps = suspiciousGaps(deepgramWords(raw), raw?.metadata?.duration);
    if (!gaps.length) return raw;
    const where = describeGaps(gaps);
    spinner.text = chalk.cyan(`В ответе нет слов ${where} — проверяю без словаря...`);
    const resume = () => { spinner.text = chalk.cyan('Собираю расшифровку...'); spinner.start(); };
    const rerun = 'Если там говорили, распознайте запись ещё раз без словаря: "deepgramKeyterms": [] в config.json.';
    let plain;
    try {
      plain = await transcribePlain();
    } catch (e) {
      spinner.stop();
      warn(`В расшифровке нет слов ${where}, а проверить без словаря не удалось (${e.message}). ${rerun}`);
      resume();
      return raw;
    }
    const refilled = deepgramWords(plain).filter(w => gaps.some(g => w.start >= g.start && w.start < g.end)).length;
    spinner.stop();
    if (refilled < GAP_REFILL_WORDS) {
      // Пауза настоящая: и без словаря слов там нет (или считаные — шум, а не речь).
      if (!quiet) console.log(chalk.dim(`  Пауза без слов ${where} перепроверена: без словаря там тоже тихо${refilled ? ` (слов: ${refilled})` : ''}.`));
      resume();
      return raw;
    }
    // Там говорили. Но второй ответ берём, только если он не короче первого в целом: иначе он сам
    // неполный, и лучше оставить первый.
    if (deepgramWords(plain).length < deepgramWords(raw).length) {
      warn(`В расшифровке нет слов ${where}, а без словаря ответ ещё короче — оставляю первый. ${rerun}`);
      resume();
      return raw;
    }
    warn(`Словарь терминов для этой записи отключён: с ним Deepgram вернул пустыми отрезки ${where}. Расшифровка сделана без словаря.`);
    const left = suspiciousGaps(deepgramWords(plain), plain?.metadata?.duration);
    if (left.length) warn(`В расшифровке без словаря тоже есть отрезки без слов: ${describeGaps(left)}. Возможно, там молчали.`);
    resume();
    return plain;
  } catch (e) {
    spinner.stop();
    warn(`Проверка расшифровки на пропуски не сработала (${e.message}) — сохраняю как есть.`);
    spinner.start();
    return raw;
  }
}

// Итог сверки для человека: сколько лишних меток сведено и сколько слов сменили хозяина.
export function describeVoiceCheck({ found, speakers, moved, words, checked }) {
  const share = 100 * moved / words;
  const moves = moved
    ? `другому человеку передано ${share < 1 ? 'меньше 1' : Math.round(share)} % слов`
    : 'слова на своих местах';
  return [
    found > speakers ? `меток было ${found}, людей ${speakers}` : '',
    checked ? moves : 'голоса не различить, слова — как у AssemblyAI',
  ].filter(Boolean).join(', ');
}

// quiet: тихий режим (`transcribe -q`, тесты) — заменяем ora-спиннер заглушкой
// (в stdout вызывающий печатает только путь) и глушим финальный блок «Готово».
function noopSpinner() {
  // Покрываем все методы ora, которые может дёрнуть runTranscription — иначе будущий
  // spinner.warn/info/stopAndPersist упал бы только в quiet-режиме (асимметричный баг).
  const s = {
    text: '',
    start() { return s; }, succeed() { return s; }, fail() { return s; },
    stop() { return s; }, warn() { return s; }, info() { return s; }, stopAndPersist() { return s; },
  };
  return s;
}

// lang — код языка ('ru', 'en', …) или 'auto': провайдер определяет язык сам, один на всю запись
// (Deepgram — detect_language, AssemblyAI — language_detection). Одна опция на оба провайдера.
// AssemblyAI: speechModels/keyterms/replacements/extraReplacements — переопределения из конфига;
// undefined — встроенный словарь (vocabulary.js; уходит для русского и при 'auto' — см.
// transcribeToUtterances).
// Deepgram: keyterms — свой список или встроенный DEEPGRAM_KEYTERMS (только для заданного
// русского; при 'auto' словарь не уходит вовсе — см. deepgramKeyterms). numSpeakers — число спикеров: AssemblyAI получает его подсказкой до
// распознавания, у Deepgram лишние спикеры убираются из ответа (limitSpeakers).
// quiet — без спиннера и итогового блока (тихий режим CLI `-q`, тесты). Спиннер и консоль тогда
// молчат, поэтому ошибка, из-за которой транскрипта нет, приходит через onError(e), а
// предупреждения (запись ушла на запасную модель, диаризация схлопнулась) — через onWarning(text).
// voices — подготовка сверки спикеров по голосу (prepareVoiceCheck из voiceprint.js), передаёт её CLI;
// без неё у AssemblyAI остаётся её собственная разметка.
export async function runTranscription(source, { speakers, lang = 'ru', merge = true, numSpeakers = 0, provider = 'deepgram', assemblyKey, speechModels, keyterms, replacements, extraReplacements, pollIntervalMs, model = 'nova-3', apiKey, outputDir, onSpeakers, onError, onWarning, name = '', quiet = false, voices = null }) {
  const auto = lang === 'auto';
  const tmp = makeTmp();
  // Предупреждение не должно стоить транскрипта: сбой в обработчике вызывающего гасим.
  const warn = (message) => {
    try { if (quiet) onWarning?.(message); else console.log(chalk.yellow(`  ${message}`)); } catch { /* см. выше */ }
  };
  // Сигналы SIGINT/SIGTERM обрабатываются глобально в makeTmp — он почистит tmp
  // через activeTmpDirs, так что локальный handler больше не нужен.

  let baseName = 'transcript', title = '';
  const spinner = quiet ? noopSpinner() : ora({ text: chalk.cyan('Подготовка...'), spinner: 'dots' }).start();

  try {
    // Правила замен проверяем до скачивания, конвертации и загрузки: неверное правило не должно
    // стоить аплоада. Пакетный режим проверяет их один раз ещё раньше — при сборке опций (app.js).
    if (provider === 'assembly') { compileReplacements(replacements); compileReplacements(extraReplacements); }

    let audioPath;

    if (isUrl(source)) {
      spinner.text = chalk.cyan('Определяю название...');
      title = getVideoTitle(source);
      baseName = title ? sanitizeFilename(title) : 'transcript';
      spinner.text = chalk.cyan(`Скачиваю: ${title || source}...`);
      audioPath = downloadAudio(source, tmp);
      spinner.succeed('Скачано');
      spinner.start();
    } else {
      baseName = basename(source, extname(source));
      title = baseName;
      audioPath = source;
      spinner.succeed(`Файл: ${basename(source)}`);
      spinner.start();
    }

    // Явное имя (напр. почищенное имя записи Meet) перебивает выведенное из источника.
    if (name) { baseName = sanitizeFilename(name); title = name; }

    // AssemblyAI всегда отдаёт спикеров — для него рендерим в режиме спикеров.
    if (provider === 'assembly') speakers = true;

    let raw;
    if (provider === 'assembly') {
      // Конвертируем в opus один раз ДО аплоада, в CLI-tmp (реестр activeTmpDirs —
      // чистится и по SIGINT); ядро увидит .opus (DIRECT_AUDIO) и свою конвертацию
      // пропустит. hq: AssemblyAI всегда диаризует.
      if (!DIRECT_AUDIO.has(extname(audioPath).toLowerCase())) {
        spinner.text = chalk.cyan('Конвертирую аудио в opus...');
        audioPath = convertToOpus(audioPath, tmp, { hq: true });
        spinner.succeed('Сконвертировано в opus');
        spinner.start();
      }
      // Готовим сверку до отправки: от неё зависит, как просить AssemblyAI о числе спикеров
      // (relabel в assembly.js). Не вышло — распознаём, как раньше, по её разметке.
      let relabel = null;
      if (voices && numSpeakers !== 1) {
        try {
          const { embed } = await voices({ audioPath, tmp, status: m => { spinner.text = chalk.cyan(m); } });
          relabel = async (words, { speakers: count }) => {
            let stopped = false;
            interruptOptional = () => { stopped = true; };
            try {
              const checked = await relabelByVoice(words, {
                speakers: count,
                embed: (from, to) => {
                  if (stopped) throw new Error('прервано');
                  return embed(from, to);
                },
                onProgress: share => {
                  spinner.text = chalk.cyan(`Сверяю спикеров по голосу: ${Math.round(100 * share)} % (Ctrl+C — пропустить)`);
                },
              });
              if (!checked) return null;
              const { labels, ...stats } = checked;
              return { ...stats, utterances: utterancesFromWords(words, labels) };
            } finally {
              interruptOptional = null;
            }
          };
        } catch (e) {
          spinner.stop();
          warn(`Спикеры не будут сверены по голосу: ${e.message}.`);
          spinner.start();
        }
      }
      spinner.text = chalk.cyan('AssemblyAI: загружаю аудио...');
      const { uploadUrl } = await uploadForAssembly({
        input: audioPath,
        apiKey: assemblyKey,
        log: m => { spinner.text = chalk.cyan(`AssemblyAI: ${m}`); },
      });
      spinner.succeed('AssemblyAI: аудио загружено');
      // Число спикеров — подсказка, заданная ДО старта (speakers_expected принимается
      // только при сабмите). Уточнять постфактум нельзя: это вторая платная транскрипция.
      spinner.text = chalk.cyan(numSpeakers > 0 ? `AssemblyAI (${numSpeakers} спикеров)...` : 'AssemblyAI (транскрипт + спикеры)...');
      spinner.start();
      if (Array.isArray(keyterms) && limitKeyterms(keyterms).length < keyterms.length) {
        warn(`Словарь: в запрос уйдёт ${limitKeyterms(keyterms).length} из ${keyterms.length} терминов — у AssemblyAI лимит 200 фраз до 6 слов, повторы и пустые выпадают.`);
      }
      const result = await transcribeToUtterances({
        uploadUrl, lang, detectLanguage: auto, diarization: true,
        speakersExpected: numSpeakers, apiKey: assemblyKey,
        speechModels, keyterms, replacements, extraReplacements, relabel, pollIntervalMs,
        log: m => { spinner.text = chalk.cyan(`AssemblyAI: ${m}`); },
      });
      spinner.succeed(`AssemblyAI: ${result.speakers} спикеров${result.speechModel ? `, модель ${result.speechModel}` : ''}`);
      if (result.diarizationFallback) {
        warn('Диаризация не разделила реплики — таймстампы проставлены по абзацам, спикеры не размечены.');
      }
      if (result.voiceCheck?.error) {
        // Точного числа людей в запросе уже не было — меток может оказаться больше.
        const extra = numSpeakers && result.speakers > numSpeakers
          ? `, спикеров в ней ${result.speakers}: лишних можно объединить, дав им одно имя` : '';
        warn(`Спикеры не сверены по голосу: ${result.voiceCheck.error}. Разметка — как у AssemblyAI${extra}.`);
      } else if (result.voiceCheck && !quiet) {
        console.log(chalk.dim(`  Спикеры сверены по голосу: ${describeVoiceCheck(result.voiceCheck)}`));
      }
      if (isRussianOnUniversal2(result.speechModel, result.language || (auto ? '' : lang))) {
        warn(`Внимание: ${UNIVERSAL2_WARNING}`);
      }
      if (result.replacements && !quiet) {
        console.log(chalk.dim(`  Замены по словарю: ${result.replacements}`));
      }
      raw = { metadata: { duration: result.duration, speechModel: result.speechModel }, results: { utterances: result.utterances } };
    } else {
      if (!DIRECT_AUDIO.has(extname(audioPath).toLowerCase())) {
        spinner.text = chalk.cyan('Конвертирую аудио в opus...');
        // hq (битрейт + каналы) для облачной диаризации: выше битрейт = точнее спикеры.
        audioPath = convertToOpus(audioPath, tmp, { hq: speakers });
        spinner.succeed('Сконвертировано в opus');
        spinner.start();
      }
      const mb = (statSync(audioPath).size / 1048576).toFixed(1);
      // Словарь терминов: свой список из конфига или встроенный (для заданного русского языка).
      const terms = /^nova-3/.test(model) ? deepgramKeyterms(keyterms, lang) : [];
      // Свой словарь при «авто» не уходит (см. deepgramKeyterms) — человек его настроил и должен
      // об этом узнать. Про встроенный молчим: его никто не включал.
      // Только для nova-3: другим моделям словарь не уходит при любом языке.
      if (auto && /^nova-3/.test(model) && Array.isArray(keyterms) && deepgramKeyterms(keyterms, 'ru').length) {
        spinner.stop();
        warn('Словарь терминов не отправлен: при автоопределении языка Deepgram с ним теряет куски записи. Задайте язык записи явно (Настройки → Опции транскрипции или -l ru).');
        spinner.start();
      }
      spinner.text = chalk.cyan(`Транскрибирую (${mb} MB${terms.length ? `, словарь: ${terms.length}` : ''})...`);
      const request = { model, lang, autoLang: auto, speakers, numerals: true, apiKey };
      let withTerms = terms.length > 0;
      try {
        raw = await callDeepgram(audioPath, { ...request, keyterms: terms });
      } catch (e) {
        // Повтор — только когда запрос отклонён из-за словаря, который мы сами и послали; любая
        // другая ошибка идёт обычным путём, без второго аплоада.
        if (!e.isKeytermError || !terms.length) throw e;
        // Лимит словаря Deepgram считает в токенах языка записи: список, который проходит для
        // русской записи, может не пройти для записи на другом языке. Запрос отклонён до
        // распознавания — повторяем без словаря, а не теряем транскрипт.
        spinner.stop();
        warn(e.isKeytermLimit
          ? `Словарь терминов не поместился в лимит Deepgram для языка этой записи — распознаю без словаря.${Array.isArray(keyterms) ? ' Сократите deepgramKeyterms в конфиге.' : ''}`
          : `${e.message} — распознаю без словаря.`);
        spinner.text = chalk.cyan(`Транскрибирую (${mb} MB)...`);
        spinner.start();
        withTerms = false;
        raw = await callDeepgram(audioPath, request);
      }
      if (withTerms) raw = await recheckGaps(raw, () => callDeepgram(audioPath, request), { spinner, warn, quiet });
      let limited = null;
      if (speakers && raw.results?.utterances) {
        raw.results.utterances = splitBySpeaker(raw.results.utterances);
        // Число спикеров Deepgram подсказать нельзя — лишних убираем уже из ответа.
        limited = limitSpeakers(raw.results.utterances, numSpeakers);
        raw.results.utterances = limited.utterances;
      }
      const detected = auto ? detectedLanguage(raw) : '';
      spinner.succeed(detected ? `Транскрибировано · язык: ${detected}` : 'Транскрибировано');
      if (limited && numSpeakers > 0) reportSpeakerLimit(limited, numSpeakers, { warn, quiet });
    }

    // Переименование спикеров. Транскрипт уже получен и оплачен: отмена вопроса (Ctrl+C) или
    // сбой в нём не должны его стоить — сохраняем с метками по умолчанию.
    let speakerNames = {};
    if (speakers && onSpeakers) {
      const previews = getSpeakerPreviews(raw);
      if (previews.length > 1) {
        try {
          speakerNames = (await onSpeakers(previews)) || {};
        } catch (e) {
          const why = e?.name === 'ExitPromptError' ? 'отменено' : e.message;
          warn(`Имена спикеров не заданы (${why}) — сохраняю с метками по умолчанию.`);
        }
      }
    }

    // Сохранение
    mkdirSync(outputDir, { recursive: true });
    let outPath = join(outputDir, `${baseName}.md`);
    let c = 1;
    while (existsSync(outPath)) { outPath = join(outputDir, `${baseName}_${c++}.md`); }
    writeFileSync(outPath, formatMarkdown(raw, speakers, title, speakerNames, merge), 'utf-8');

    // Итог
    if (!quiet) {
      const d = raw?.metadata?.duration;
      let durStr = '';
      if (d) { let s = Math.floor(d); const h = Math.floor(s/3600); s%=3600; const m = Math.floor(s/60); s%=60; durStr = h ? `${h}ч ${m}мин ${s}сек` : `${m}мин ${s}сек`; }
      const sz = statSync(outPath).size;

      const preview = readFileSync(outPath, 'utf-8').trim().split('\n');
      let prev = preview.slice(0, 5).join('\n');
      if (preview.length > 5) prev += chalk.dim(`\n... еще ${preview.length - 5} строк`);

      console.log();
      console.log(chalk.green('┌─ Готово ─────────────────────────────'));
      console.log(chalk.green('│') + ` Файл:         ${outPath}`);
      console.log(chalk.green('│') + ` Размер:       ${sz > 1024 ? (sz/1024).toFixed(1)+' KB' : sz+' B'}`);
      if (durStr) console.log(chalk.green('│') + ` Длительность: ${durStr}`);
      console.log(chalk.green('│') + ` Превью:`);
      for (const l of prev.split('\n')) console.log(chalk.green('│') + `   ${l}`);
      console.log(chalk.green('└──────────────────────────────────────'));
      console.log();
    }
    return outPath;
  } catch (e) {
    spinner.fail(chalk.red(e.message));
    onError?.(e);
    if (e.isAuthError) throw e;
    return null;
  } finally {
    cleanTmp(tmp);
  }
}
