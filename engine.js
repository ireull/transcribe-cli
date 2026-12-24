// ─────────────────────────────────────────────────────────────────────────
// engine.js — единое НЕинтерактивное ядро транскрипции.
//
// Один движок, две оболочки:
//   • CLI (app.js → transcribe.js) оборачивает ядро спиннером/меню/именованием;
//   • сервис transcriber вызывает ядро напрямую (вендорится в transcriber/vendor/).
//
// КОНТРАКТ ЯДРА (жёсткий):
//   • НИКАКОГО ввода: ни prompt, ни readline, ни чтения process.stdin, ни TUI.
//   • НИКАКОГО process.exit — только throw Error (решает вызывающий).
//   • НИКАКОГО именования спикеров: ядро отдаёт «Speaker A/B/C» как есть.
//     Переименование происходит позже (в CLI или через Telegram).
//   • Зависимости только от стандартной библиотеки Node + global fetch + ./assembly.js
//     (+ его ./http.js) + ./vocabulary.js. Ни chalk, ни ora, ни @inquirer — чтобы модуль
//     вендорился копированием.
//
// Если какой-либо путь в этом файле ждёт ввода — это БАГ.
// ─────────────────────────────────────────────────────────────────────────

import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir, platform } from 'os';
import { join, extname, dirname } from 'path';
import { transcribeAssembly, uploadAssembly } from './assembly.js';
import {
  ASSEMBLY_KEYTERMS, ASSEMBLY_REPLACEMENTS, ASSEMBLY_SPEECH_MODELS, compileReplacements, limitKeyterms,
} from './vocabulary.js';

// Форматы, которые AssemblyAI/ffmpeg-апстрим принимают как аудио напрямую —
// для них конвертация в opus не нужна.
export const DIRECT_AUDIO = new Set(['.wav', '.mp3', '.ogg', '.flac', '.m4a', '.opus', '.webm']);

export const MIME_MAP = {
  '.wav': 'audio/wav', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg',
  '.flac': 'audio/flac', '.m4a': 'audio/mp4', '.opus': 'audio/opus', '.webm': 'audio/webm',
};

// ─── Утилиты времени/кодирования ────────────────────────────────────────

// Потолок склейки. Внутри диалога реплики короче, поэтому поведение не меняется;
// у монолога гарантирует таймстамп хотя бы раз в минуту.
export const MERGE_MAX_SPAN_S = 60;

// Метка спикера без имени. Deepgram нумерует с нуля, читателю привычнее с единицы;
// буквы AssemblyAI показываем как есть. Ключи speakerNames — исходные id, не метка.
export function speakerLabel(id) {
  return `Speaker ${typeof id === 'number' ? id + 1 : id ?? '?'}`;
}

export function formatTs(sec) {
  const s = Math.floor(sec);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = s % 60;
  return h
    ? `${h}:${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`
    : `${String(m).padStart(2, '0')}:${String(ss).padStart(2, '0')}`;
}

// Аудио-аргументы ffmpeg для opus.
//  - обычный режим: 32 kbps mono voip — для распознавания СЛОВ хватает с запасом.
//  - hq (диаризация): 128 kbps + сохраняем каналы (не mono). Диаризация строит
//    голосовые эмбеддинги по тонким спектральным признакам; на 32k mono тихих/
//    редко говорящих спикеров она сливает. 128k — компактный потолок из ресёрча.
export function opusEncodeArgs(hq) {
  return hq
    ? '-c:a libopus -b:a 128k -ar 16000 -application audio'
    : '-c:a libopus -b:a 32k -ar 16000 -ac 1 -application voip';
}

// Проверка наличия бинарника. В ОТЛИЧИЕ от CLI — бросает Error, не зовёт process.exit.
function ensureBin(name) {
  try {
    execFileSync(platform() === 'win32' ? 'where' : 'which', [name], { stdio: 'pipe' });
  } catch {
    throw new Error(`${name} не найден в PATH (нужен для конвертации аудио)`);
  }
}

// Конвертация в opus. Бросает Error при любой проблеме — НЕ process.exit, НЕ chalk.
// execFileSync с argv (не shell-строкой): путь — реальный, инъекции `$(...)` нет.
export function convertToOpus(input, outDir, { hq = false } = {}) {
  ensureBin('ffmpeg');
  const out = join(outDir, 'converted.opus');
  try {
    execFileSync(
      'ffmpeg',
      ['-i', input, '-vn', ...opusEncodeArgs(hq).split(' '), '-y', '-loglevel', 'error', out],
      { stdio: ['pipe', 'pipe', 'pipe'], timeout: 20 * 60000 }
    );
  } catch (e) {
    const stderr = (e.stderr?.toString() || '').trim();
    if (e.killed || e.signal === 'SIGTERM') {
      throw new Error('Конвертация прервана: превышен таймаут (20 мин). Файл слишком большой?');
    }
    if (stderr.includes('Unknown encoder') && stderr.includes('libopus')) {
      throw new Error('ffmpeg собран без libopus — переустановите ffmpeg с поддержкой libopus');
    }
    if (stderr.includes('Invalid data found')) throw new Error('Файл повреждён или формат не поддерживается ffmpeg');
    if (stderr.includes('No such file')) throw new Error(`Файл не найден: ${input}`);
    if (stderr.includes('does not contain')) throw new Error('В файле нет аудиодорожки');
    throw new Error(`Ошибка конвертации: ${stderr || e.message}`);
  }
  if (!existsSync(out)) throw new Error('ffmpeg завершился без ошибок, но opus-файл не создан');
  return out;
}

// ─── Сборка Markdown ─────────────────────────────────────────────────────

/**
 * Собирает Markdown-транскрипт из реплик с диаризацией.
 * Метка спикера по умолчанию — speakerLabel: «Speaker A/B/C» или «Speaker 1/2/3».
 * speakerNames (опц.) перебивает метку: {A:'Иван'} → «**Иван**». По умолчанию пусто —
 * ядро НИКОГО не переименовывает; имена приходят позже (CLI/Telegram).
 * Спикеры с одинаковым именем — один человек: {A:'Иван', C:'Иван'} склеивает их подряд идущие
 * реплики в общий блок (так лишнего спикера диаризации приписывают настоящему).
 *
 * merge склеивает подряд идущие реплики одного спикера, но НЕ безгранично: блок
 * закрывается, когда его длительность доходит до MERGE_MAX_SPAN_S. Без этой
 * границы монолог (один спикер на всю запись) сливался в один блок и от
 * транскрипта оставался единственный таймстамп.
 * Метка спикера не печатается, если спикер один и имени для него не задано —
 * различать в таком транскрипте нечего; формат блока тогда «**[ts]**».
 * model (опц.) — модель, которая распознала запись (speech_model_used AssemblyAI):
 * строка «> Модель: …» в шапке. Без model шапка прежняя.
 *
 * @param {{utterances:Array<{speaker:any,start:number,transcript:string}>,
 *          duration?:number, title?:string, speakerNames?:object,
 *          merge?:boolean, model?:string}} arg
 * @returns {string}
 */
export function assembleMarkdown({ utterances = [], duration = 0, title = '', speakerNames = {}, merge = true, model = '' } = {}) {
  // Метку «Speaker A» печатаем, только если она что-то различает: спикеров
  // больше одного или спикеру задали имя. У монолога она — шум в каждом блоке.
  const distinct = new Set(utterances.map(u => u.speaker));
  const showSpeaker = distinct.size > 1 || [...distinct].some(s => speakerNames[s]);

  const lines = [];
  if (title) lines.push(`# ${title}`, '');

  if (duration) {
    let s = Math.floor(duration);
    const h = Math.floor(s / 3600); s %= 3600;
    const m = Math.floor(s / 60); s %= 60;
    lines.push(`> Длительность: ${h ? h + ':' + String(m).padStart(2, '0') : m}:${String(s).padStart(2, '0')}`, '');
  }
  if (model) lines.push(`> Модель: ${model}`, '');

  const labelOf = spk => speakerNames[spk] || speakerLabel(spk);

  let i = 0;
  while (i < utterances.length) {
    const name = labelOf(utterances[i].speaker);
    const ts = formatTs(utterances[i].start ?? 0);
    lines.push(showSpeaker ? `**${name}** [${ts}]` : `**[${ts}]**`);
    if (merge) {
      // Склеиваем подряд идущие реплики одного спикера в один блок: чище читать
      // и меньше токенов при последующей обработке LLM. Но не дольше
      // MERGE_MAX_SPAN_S — иначе монолог становится одним блоком на всю запись.
      // «Один спикер» — по имени, а не по id: лишнего спикера диаризации называют именем
      // настоящего, и его реплики вливаются в блоки этого человека.
      const parts = [];
      const blockStart = utterances[i].start ?? 0;
      while (i < utterances.length
             && labelOf(utterances[i].speaker) === name
             && (utterances[i].start ?? 0) - blockStart <= MERGE_MAX_SPAN_S) {
        parts.push((utterances[i].transcript || '').trim());
        i++;
      }
      lines.push(parts.join(' ').trim(), '');
    } else {
      lines.push(utterances[i].transcript || '', '');
      i++;
    }
  }
  return lines.join('\n');
}

// ─── Транскрипция ──────────────────────────────────────────────────────────

/**
 * Низкоуровневый шаг: файл → upload_url AssemblyAI.
 * Конвертирует в opus при необходимости и заливает аудио один раз. Разводит
 * аплоад и сабмит: повторный submit по тому же upload_url не перезаливает аудио.
 *
 * @returns {Promise<{uploadUrl:string}>}
 */
export async function uploadForAssembly({
  input,
  apiKey = process.env.ASSEMBLYAI_API_KEY,
  // Affects only the optional conversion inside this helper. CLI passes .opus
  // after its own HQ conversion, so uploadForAssembly just uploads that file.
  diarization = true,
  uploadTimeoutMs,
  retryAttempts,
  retryBaseMs,
  log = () => {},
} = {}) {
  if (!input) throw new Error('engine: не указан input (путь к медиафайлу)');
  if (!existsSync(input)) throw new Error(`engine: файл не найден: ${input}`);
  if (!apiKey) throw new Error('engine: нужен ключ AssemblyAI (apiKey или ASSEMBLYAI_API_KEY)');

  const tmp = mkdtempSync(join(tmpdir(), 'tx-engine-'));
  try {
    let audioPath = input;
    if (!DIRECT_AUDIO.has(extname(audioPath).toLowerCase())) {
      log('конвертация в opus');
      audioPath = convertToOpus(audioPath, tmp, { hq: diarization });
    }
    const uploadUrl = await uploadAssembly(audioPath, {
      apiKey,
      log,
      ...(uploadTimeoutMs != null ? { uploadTimeoutMs } : {}),
      ...(retryAttempts != null ? { retryAttempts } : {}),
      ...(retryBaseMs != null ? { retryBaseMs } : {}),
    });
    return { uploadUrl };
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

// Русскую запись распознала запасная universal-2 вместо stt-3-7: ошибок примерно вдвое больше,
// английскую речь она пересказывает по-русски. Язык — из ответа AssemblyAI или заданный.
export const UNIVERSAL2_WARNING = 'Русскую запись распознала запасная модель universal-2, а не assemblyai-stt-3-7: '
  + 'ошибок примерно вдвое больше, английская речь может быть пересказана по-русски.';

export function isRussianOnUniversal2(speechModel, language) {
  return /^universal-2/.test(speechModel || '') && /^ru/i.test(language || '');
}

/**
 * Низкоуровневый шаг: файл → реплики с диаризацией (AssemblyAI).
 * Конвертирует в opus при необходимости, заливает, диаризует, опрашивает статус.
 * Возвращает реплики с метками спикеров A/B/C. НЕ пишет файлов, НЕ форматирует Markdown.
 * Если detectLanguage=true, AssemblyAI сам определяет язык вместо явного language_code.
 *
 * Встроенный словарь (vocabulary.js) — русский: модели [assemblyai-stt-3-7, universal-2],
 * кириллические термины, замены. Он уходит, только когда язык ru или язык определяет AssemblyAI
 * (определению тоже нужна stt-3-7, иначе русский уйдёт на universal-2); с явным другим языком
 * встроенного нет — как в оркестраторе. null/undefined — встроенный по этому правилу, массив —
 * ровно он при любом языке, [] — не слать / не применять. extraReplacements добавляются к тому,
 * что получилось. Перенос обрывков от языка не зависит.
 *
 * relabel — сверка спикеров по голосу (см. transcribeAssembly); без неё — разметка AssemblyAI.
 *
 * @returns {Promise<{utterances:Array, duration:number, speakers:number,
 *                    diarizationFallback:boolean, speechModel:string, language:string,
 *                    replacements:number, voiceCheck:object|null}>}
 */
export async function transcribeToUtterances({
  input,
  uploadUrl = '',
  lang = 'ru',
  detectLanguage = false,
  diarization = true,
  speakersExpected = 0,
  apiKey = process.env.ASSEMBLYAI_API_KEY,
  speechModels = null,
  keyterms = null,
  mergeFragments = true,
  replacements = null,
  extraReplacements = [],
  relabel = null,
  pollIntervalMs,
  pollTimeoutMs,
  uploadTimeoutMs,
  submitTimeoutMs,
  retryAttempts,
  retryBaseMs,
  log = () => {},
} = {}) {
  if (!uploadUrl && !input) throw new Error('engine: не указан input (путь к медиафайлу)');
  if (!uploadUrl && !existsSync(input)) throw new Error(`engine: файл не найден: ${input}`);
  if (!apiKey) throw new Error('engine: нужен ключ AssemblyAI (apiKey или ASSEMBLYAI_API_KEY)');

  const russian = detectLanguage || /^ru/i.test(lang || '');
  const orBuiltIn = (value, builtIn) => (Array.isArray(value) ? value : russian ? builtIn : []);
  const rules = [
    ...orBuiltIn(replacements, ASSEMBLY_REPLACEMENTS),
    ...(Array.isArray(extraReplacements) ? extraReplacements : []),
  ];
  compileReplacements(rules); // неверное правило — ошибка до конвертации и загрузки
  const options = {
    apiKey,
    lang,
    detectLanguage,
    speakersExpected,
    speechModels: orBuiltIn(speechModels, ASSEMBLY_SPEECH_MODELS),
    keyterms: limitKeyterms(orBuiltIn(keyterms, ASSEMBLY_KEYTERMS)),
    mergeFragments,
    replacements: rules,
    relabel,
    // Поллинг-ручки пробрасываем только если заданы — дефолты живут в assembly.js.
    ...(pollIntervalMs != null ? { pollIntervalMs } : {}),
    ...(pollTimeoutMs != null ? { pollTimeoutMs } : {}),
    ...(uploadTimeoutMs != null ? { uploadTimeoutMs } : {}),
    ...(submitTimeoutMs != null ? { submitTimeoutMs } : {}),
    ...(retryAttempts != null ? { retryAttempts } : {}),
    ...(retryBaseMs != null ? { retryBaseMs } : {}),
    log,
  };
  const finish = (result) => {
    if (isRussianOnUniversal2(result.speechModel, result.language || (detectLanguage ? '' : lang))) {
      log(`внимание: ${UNIVERSAL2_WARNING}`);
    }
    return {
      utterances: result.utterances,
      duration: result.duration,
      speakers: result.speakers,
      diarizationFallback: result.diarizationFallback,
      speechModel: result.speechModel,
      language: result.language,
      replacements: result.replacements,
      voiceCheck: result.voiceCheck,
    };
  };

  if (uploadUrl) {
    log('диаризация');
    return finish(await transcribeAssembly(input, { ...options, uploadUrl }));
  }

  // Свой временный каталог под конвертацию; чистим в finally. Глобальные
  // обработчики сигналов НЕ ставим — библиотека не должна звать process.exit
  // и перехватывать сигналы за хост-процесс (это решает вызывающий сервис).
  const tmp = mkdtempSync(join(tmpdir(), 'tx-engine-'));
  try {
    let audioPath = input;
    if (!DIRECT_AUDIO.has(extname(audioPath).toLowerCase())) {
      log('конвертация в opus');
      audioPath = convertToOpus(audioPath, tmp, { hq: diarization });
    }
    log('загрузка + диаризация');
    return finish(await transcribeAssembly(audioPath, options));
  } finally {
    try { rmSync(tmp, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Высокоуровневый вход для сервиса: медиафайл → Markdown с диаризацией.
 * Чистая сигнатура: input (путь), опции, outputPath (путь). Без TUI/prompt/stdin.
 * Модель, которая распознала запись, попадает в шапку строкой «> Модель: …».
 *
 * @param {{input:string, outputPath?:string, lang?:string, detectLanguage?:boolean, diarization?:boolean,
 *          speakersExpected?:number, apiKey?:string, title?:string, merge?:boolean,
 *          speechModels?:string[], keyterms?:string[], mergeFragments?:boolean,
 *          replacements?:Array<{from:string,to:string}>, extraReplacements?:Array<{from:string,to:string}>,
 *          pollIntervalMs?:number, pollTimeoutMs?:number, log?:(m:string)=>void}} arg
 * @returns {Promise<{outputPath:string, markdown:string, speakers:number,
 *                    duration:number, utterances:Array, diarizationFallback:boolean,
 *                    speechModel:string, language:string, replacements:number}>}
 */
export async function transcribeFile({
  input,
  outputPath = '',
  lang = 'ru',
  detectLanguage = false,
  diarization = true,
  speakersExpected = 0,
  apiKey = process.env.ASSEMBLYAI_API_KEY,
  title = '',
  merge = true,
  speechModels,
  keyterms,
  mergeFragments,
  replacements,
  extraReplacements,
  pollIntervalMs,
  pollTimeoutMs,
  log = () => {},
} = {}) {
  const result = await transcribeToUtterances({
    input, lang, detectLanguage, diarization, speakersExpected, apiKey,
    speechModels, keyterms, mergeFragments, replacements, extraReplacements, pollIntervalMs, pollTimeoutMs, log,
  });
  const { utterances, duration, speechModel } = result;
  const markdown = assembleMarkdown({ utterances, duration, title, merge, model: speechModel });
  if (outputPath) {
    mkdirSync(dirname(outputPath), { recursive: true });
    writeFileSync(outputPath, markdown, 'utf-8');
  }
  return { outputPath: outputPath || '', markdown, ...result };
}
