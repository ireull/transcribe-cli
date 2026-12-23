import { execFileSync } from 'child_process';
import { createReadStream, readFileSync, writeFileSync, existsSync, mkdirSync, statSync, readdirSync, rmSync } from 'fs';
import { tmpdir, platform } from 'os';
import { join, basename, extname } from 'path';
import { randomBytes } from 'crypto';
import chalk from 'chalk';
import ora from 'ora';
import {
  DIRECT_AUDIO, MIME_MAP, convertToOpus, assembleMarkdown, transcribeToUtterances, uploadForAssembly,
  isRussianOnUniversal2, UNIVERSAL2_WARNING,
} from './engine.js';
import { compileReplacements, limitKeyterms } from './vocabulary.js';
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
// numerals: «двадцать три» → «23» (для русского поддержано в nova-3).
export function buildDeepgramParams({ model = 'nova-3', lang, autoLang, speakers, numerals }) {
  const params = new URLSearchParams({
    model, smart_format: 'true', punctuate: 'true', paragraphs: 'true', utterances: 'true',
  });
  if (autoLang) params.set('detect_language', 'true');
  else params.set('language', lang);
  if (speakers) params.set('diarize_model', 'latest');
  if (numerals) params.set('numerals', 'true');
  return params;
}

export async function callDeepgram(filePath, {
  model, lang, autoLang, speakers, numerals, apiKey,
  timeoutMs = DEEPGRAM_TIMEOUT_MS,
  retryAttempts = 3,
  retryBaseMs = 1000,
}) {
  const ext = extname(filePath).toLowerCase();
  const size = statSync(filePath).size;
  const params = buildDeepgramParams({ model, lang, autoLang, speakers, numerals });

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

export function formatMarkdown(data, speakers, title = '', speakerNames = {}, merge = true, summary = '') {
  const results = data?.results || {};

  // Диаризованный путь — единый сборщик из движка (один источник правды для
  // рендера спикеров; так CLI и сервис не форкаются).
  if (speakers && results.utterances) {
    return assembleMarkdown({
      utterances: results.utterances,
      duration: data?.metadata?.duration || 0,
      title, speakerNames, merge, summary,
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

  if (summary) lines.push('## Краткое содержание', '', summary.trim(), '');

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

// AssemblyAI: speechModels/keyterms/replacements/extraReplacements — переопределения из конфига;
// undefined — встроенный словарь (vocabulary.js, только для русского — см. transcribeToUtterances).
// Язык: language_detection уходит, только если включены и autoLang, и assemblyAutoLang (замер
// 06.12.2026 — README). Авто в UI без assemblyAutoLang — русский: cfg.lang при включённом авто
// в UI не меняется и мог остаться от прошлого явного выбора. Без авто — явный lang (флаг -l).
// quiet — без спиннера и итогового блока (тихий режим CLI `-q`, тесты). Спиннер и консоль тогда
// молчат, поэтому ошибка, из-за которой транскрипта нет, приходит через onError(e), а
// предупреждения (саммари не получилось, запись ушла на запасную модель) — через onWarning(text).
export async function runTranscription(source, { speakers, lang, autoLang = false, numerals = true, merge = true, numSpeakers = 0, provider = 'deepgram', assemblyKey, assemblyAutoLang = false, speechModels, keyterms, replacements, extraReplacements, pollIntervalMs, model = 'nova-3', apiKey, outputDir, onSpeakers, onError, onWarning, summarize, name = '', nameIsGeneric = false, quiet = false }) {
  const tmp = makeTmp();
  const warn = (message) => { if (quiet) onWarning?.(message); else console.log(chalk.yellow(`  ${message}`)); };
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
      const assemblyLang = autoLang && !assemblyAutoLang ? 'ru' : lang;
      if (Array.isArray(keyterms) && limitKeyterms(keyterms).length < keyterms.length) {
        warn(`Словарь: в запрос уйдёт ${limitKeyterms(keyterms).length} из ${keyterms.length} терминов — у AssemblyAI лимит 200 фраз до 6 слов, повторы и пустые выпадают.`);
      }
      const result = await transcribeToUtterances({
        uploadUrl, lang: assemblyLang, detectLanguage: autoLang && assemblyAutoLang, diarization: true,
        speakersExpected: numSpeakers, apiKey: assemblyKey,
        speechModels, keyterms, replacements, extraReplacements, pollIntervalMs,
        log: m => { spinner.text = chalk.cyan(`AssemblyAI: ${m}`); },
      });
      spinner.succeed(`AssemblyAI: ${result.speakers} спикеров${result.speechModel ? `, модель ${result.speechModel}` : ''}`);
      if (result.diarizationFallback) {
        warn('Диаризация не разделила реплики — таймстампы проставлены по абзацам, спикеры не размечены.');
      }
      if (isRussianOnUniversal2(result.speechModel, result.language || assemblyLang)) {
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
      spinner.text = chalk.cyan(`Транскрибирую (${mb} MB)...`);
      raw = await callDeepgram(audioPath, { model, lang, autoLang, speakers, numerals, apiKey });
      if (speakers && raw.results?.utterances) raw.results.utterances = splitBySpeaker(raw.results.utterances);
      const detected = autoLang ? detectedLanguage(raw) : '';
      spinner.succeed(detected ? `Транскрибировано · язык: ${detected}` : 'Транскрибировано');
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

    // Авто-саммари (если включено и передан callback). Транскрипт не теряем:
    // при любой ошибке саммари просто пропускаем и сохраняем без него.
    let summaryPara = '';
    if (summarize) {
      const llmInput = formatMarkdown(raw, speakers, '', speakerNames, merge);
      spinner.text = chalk.cyan('Делаю краткое содержание...');
      spinner.start();
      try {
        const s = await summarize(llmInput);
        summaryPara = s?.paragraph || '';
        // Имя из саммари берём только когда своего осмысленного нет:
        // дефолт Meet (nameIsGeneric) или fallback-имя 'transcript'.
        if (s?.title && (nameIsGeneric || baseName === 'transcript')) {
          baseName = sanitizeFilename(s.title);
          title = s.title;
        }
        spinner.succeed('Краткое содержание готово');
      } catch (e) {
        spinner.fail(chalk.yellow(`Саммари пропущено: ${e.message}`));
        if (quiet) onWarning?.(`Саммари пропущено: ${e.message}`);
      }
    }

    // Сохранение
    mkdirSync(outputDir, { recursive: true });
    let outPath = join(outputDir, `${baseName}.md`);
    let c = 1;
    while (existsSync(outPath)) { outPath = join(outputDir, `${baseName}_${c++}.md`); }
    writeFileSync(outPath, formatMarkdown(raw, speakers, title, speakerNames, merge, summaryPara), 'utf-8');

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
