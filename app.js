import { select, input, search, checkbox } from '@inquirer/prompts';
import chalk from 'chalk';
import ora from 'ora';
import { existsSync, statSync, readFileSync } from 'fs';
import { homedir } from 'os';
import { dirname, basename, resolve } from 'path';
import { execSync } from 'child_process';

import { loadConfig, saveConfig, CONFIG_PATH } from './config.js';
import { pickFile, pickFiles, pickFolder, pickJsonFile, openFile, revealFile, copyToClipboard } from './dialogs.js';
import { createShortcut, removeShortcut, shortcutExists } from './shortcut.js';
import { runTranscription, isUrl, makeTmp, cleanTmp, formatTs, speakerLabel } from './transcribe.js';
import { prepareVoiceCheck } from './voiceprint.js';
import { hasSaKey, getSaKeyPath, importSaKey, getMeetRecordings, downloadFile, formatDate, recordingMeta, recordingName, describeRoots, describeCounts } from './gdrive.js';
import { compileReplacements, deepgramKeyterms } from './vocabulary.js';
import { runUpgrade, checkForUpdate, getInstalledVersion, compareVersions } from './upgrade.js';
import { parseArgs, helpText } from './args.js';

// Ctrl+C внутри inquirer-промпта бросает ExitPromptError. Ловим его, чтобы
// трактовать как «назад», а не «убить приложение».
const isExitPrompt = (e) => !!e && (e.name === 'ExitPromptError' || /force closed/i.test(e.message || ''));

// ─── Переименование спикеров ────────────────────────────────────────

// Объём речи спикера одной строкой. По нему лишний спикер, которого придумала диаризация,
// виден сразу: у него единицы слов на фоне сотен. Доля меньше процента — «<1%», а не «0%».
export function speakerVolume({ utterances, words, share }) {
  const pct = share * 100;
  return `реплик: ${utterances} · слов: ${words} (${pct > 0 && pct < 1 ? '<1' : Math.round(pct)}%)`;
}

// Варианты имени для спикера и вариант по умолчанию. assigned — [{id, label}] тех, кого уже прошли
// в этой записи. Одно имя у двух спикеров объединяет их в транскрипте (assembleMarkdown склеивает
// по имени) — так лишнего спикера диаризации приписывают человеку, чья это на самом деле речь.
// Но объединённых из файла уже не разделить (только новой платной транскрипцией), поэтому Enter
// не должен объединять по ошибке: по умолчанию — первое сохранённое имя, которое ещё никому не
// дано, а если таких нет — своя метка («Оставить Speaker N»). Имена, уже данные в этой записи, и
// метки спикеров, оставленных без имени, идут с пометкой «объединить» и сами не выбираются.
export function speakerNameChoices(label, savedNames, assigned) {
  const usedBy = (name) => assigned.filter(a => a.label === name).map(a => speakerLabel(a.id));
  const names = [...new Set([...savedNames, ...assigned.map(a => a.label)])];
  const choices = names.map((value) => {
    const used = usedBy(value);
    const same = used.length === 1 && used[0] === value; // спикер без имени: метка и есть «имя»
    const note = same ? ' — тот же человек: объединить' : used.length ? ` — уже ${used.join(', ')}: объединить` : '';
    return { value, note, merges: used.length > 0 };
  });
  return { choices, default: choices.find(c => !c.merges)?.value ?? label };
}

// Имя, набранное вручную. Если оно уже дано другому спикеру, это объединение — переспрашиваем:
// два разных человека с одним именем (тёзки) иначе молча слились бы в одного.
async function typeSpeakerName(message, label, assigned) {
  while (true) {
    const name = (await input({ message, default: label })).trim() || label;
    const used = assigned.filter(a => a.label === name).map(a => speakerLabel(a.id));
    if (name === label || used.length === 0) return name;
    if (await yesNo(`«${name}» — уже ${used.join(', ')}. Это один человек — объединить?`, true)) return name;
    console.log(chalk.dim('  Тогда дайте другое имя: спикеры с одинаковым именем объединяются.'));
  }
}

// Имя одного спикера: без сохранённых имён — сразу ввод (Enter оставляет метку), с ними — список.
async function askSpeakerName(preview, savedNames, assigned) {
  const label = speakerLabel(preview.id);
  // Подсказка — самая длинная реплика: по первой («Угу», «Привет») человека не узнать.
  const hint = (preview.lines.find(l => l.longest) || preview.lines[0])?.text.slice(0, 60) || '';
  const msg = `${label} → (${hint}...):`;
  if (savedNames.length === 0) return typeSpeakerName(msg, label, assigned);

  const { choices, default: byDefault } = speakerNameChoices(label, savedNames, assigned);
  const picked = await select({
    message: msg,
    choices: [
      ...choices.map(c => ({ name: `${c.value}${chalk.dim(c.note)}`, value: c.value, short: c.value })),
      { name: chalk.dim('Ввести вручную...'), value: '__custom__' },
      { name: chalk.dim(`Оставить ${label}`), value: label },
    ],
    default: byDefault,
  });
  return picked === '__custom__' ? typeSpeakerName(`${label} →:`, label, assigned) : picked;
}

async function askSpeakerNames(previews) {
  const cfg = loadConfig();
  const savedNames = cfg.speakerNames || [];

  console.log();
  console.log(chalk.cyan('  Найдены спикеры:'));
  for (const p of previews) {
    console.log();
    console.log(`  ${chalk.bold(speakerLabel(p.id))} ${chalk.dim(`· ${speakerVolume(p)}`)}`);
    for (const { text, start, longest } of p.lines) {
      console.log(`    ${chalk.dim(`[${formatTs(start)}]${longest ? ' самая длинная:' : ''}`)} ${text}`);
    }
  }
  console.log();
  if (previews.length > 2) {
    console.log(chalk.dim('  Лишний спикер? Дайте ему имя того, чья это речь, — реплики объединятся.'));
  }

  const wantRename = await yesNo('Переименовать спикеров?', true);
  if (!wantRename) return {};

  const assigned = [];
  for (const p of previews) {
    const name = await askSpeakerName(p, savedNames, assigned);
    assigned.push({ id: p.id, label: name || speakerLabel(p.id) });
  }

  const groups = new Map();
  for (const { id, label } of assigned) groups.set(label, [...(groups.get(label) || []), speakerLabel(id)]);
  for (const [label, members] of groups) {
    if (members.length > 1) console.log(chalk.dim(`  Объединены в «${label}»: ${members.join(' + ')}`));
  }

  const names = {};
  for (const { id, label } of assigned) {
    if (label !== speakerLabel(id)) names[id] = label;
  }
  return names;
}

// ─── Число спикеров ─────────────────────────────────────────────────

// Распознавание для всех режимов CLI: спикеры AssemblyAI сверяются по голосу (voices.js).
const transcribe = (source, opts) => runTranscription(source, { ...opts, voices: prepareVoiceCheck });

// Спрашиваем ДО запуска: AssemblyAI принимает speakers_expected только при
// сабмите, поэтому уточнение постфактум означало бы вторую платную транскрипцию.
// Deepgram число спикеров не принимает вовсе — у него оно работает после распознавания:
// остаются самые говорящие, реплики лишних раздаются им (limitSpeakers в transcribe.js).
// Вопрос один на оба провайдера: человеку важно, сколько людей в записи, а не как это устроено.
// «Не знаю» стоит первым и выбирается одним Enter — это самый частый ответ.
async function askSpeakersExpected(provider) {
  const choices = [
    { name: provider === 'assembly' ? 'Не знаю / неважно — определить автоматически' : 'Не знаю / неважно — сколько найдётся', value: 0 },
    { name: '1 — монолог, лекция, стрим', value: 1 },
    { name: '2 — интервью, созвон вдвоём', value: 2 },
    { name: '3', value: 3 },
    { name: '4', value: 4 },
    { name: chalk.dim('Другое число...'), value: -1 },
  ];
  const picked = await select({ message: 'Сколько спикеров в записи?', choices });
  if (picked !== -1) return picked;
  const v = await input({ message: 'Сколько спикеров?', default: '2' });
  const n = parseInt(v, 10);
  if (Number.isFinite(n) && n > 0) return n;
  console.log(chalk.yellow('  Не число — определю автоматически.'));
  return 0;
}

// Подмешивает число спикеров в опции. Вызывается в каждом режиме после выбора
// источника — чтобы вопрос стоял рядом со стартом, а не в начале навигации.
async function withSpeakerCount(opts) {
  if (!asksSpeakerCount(opts)) return opts;
  return { ...opts, numSpeakers: await askSpeakersExpected(opts.provider) };
}

// Нужен ли вопрос о числе спикеров: AssemblyAI размечает спикеров всегда, а Deepgram без
// разделения спикеров число ни к чему.
export function asksSpeakerCount(opts) {
  return opts.provider === 'assembly' || !!opts.speakers;
}

// ─── Обработка ошибки ключа Deepgram ────────────────────────────────

async function handleDeepgramAuthError(cfg) {
  console.log();
  console.log(chalk.yellow('  Ключ Deepgram невалидный или закончился.'));
  const action = await select({
    message: 'Что делаем?',
    choices: [
      { name: '🔑  Ввести новый ключ', value: 'new' },
      { name: '↩️   Назад', value: 'back' },
    ],
  });
  if (action === 'new') {
    const k = await input({ message: 'Новый API-ключ Deepgram:' });
    if (k.trim()) {
      cfg.apiKey = k.trim();
      saveConfig(cfg);
      console.log(chalk.green('  Сохранено. Попробуйте снова.'));
      return k.trim();
    }
  }
  return null;
}

async function handleAssemblyAuthError(cfg) {
  console.log();
  console.log(chalk.yellow('  Ключ AssemblyAI невалидный или закончился.'));
  const action = await select({
    message: 'Что делаем?',
    choices: [
      { name: '🔑  Ввести новый ключ', value: 'new' },
      { name: '↩️   Назад', value: 'back' },
    ],
  });
  if (action === 'new') {
    const k = await input({ message: 'Новый API-ключ AssemblyAI:' });
    if (k.trim()) {
      cfg.assemblyKey = k.trim();
      saveConfig(cfg);
      console.log(chalk.green('  Сохранено. Попробуйте снова.'));
      return k.trim();
    }
  }
  return null;
}

// ─── UI ─────────────────────────────────────────────────────────────

// provider — чем пойдёт транскрипция: в шапке видно, какой провайдер сейчас выбран.
function showHeader(provider) {
  const ver = getInstalledVersion();
  const v = ver ? ` v${ver}` : '';
  const pad = (text) => ' '.repeat(Math.max(0, 32 - text.length));
  const title = `  transcribe${v}`;
  const stack = `  ${providerName(provider)} + yt-dlp + ffmpeg`;

  console.log();
  console.log(chalk.cyan('  ╭────────────────────────────────╮'));
  console.log(chalk.cyan('  │') + chalk.bold.cyan('  transcribe') + chalk.dim(v) + pad(title) + chalk.cyan('│'));
  console.log(chalk.cyan('  │') + chalk.dim(stack) + pad(stack) + chalk.cyan('│'));
  console.log(chalk.cyan('  ╰────────────────────────────────╯'));
  console.log();
}

function shorten(p, max = 50) {
  if (!p || p.length <= max) return p || '';
  const parts = p.split(/[/\\]/);
  return parts.length <= 3 ? p : parts[0] + '/.../' + parts.slice(-2).join('/');
}

// Y/N через select со стрелками. @inquirer/confirm требует набора y/n,
// что неудобно на трекпаде и при беглом прохождении меню.
async function yesNo(message, defaultYes = true) {
  return select({
    message,
    choices: [
      { name: 'Да', value: true },
      { name: 'Нет', value: false },
    ],
    default: defaultYes,
  });
}

async function maybeOfferUpdate(cfg) {
  const now = Date.now();
  const current = getInstalledVersion();
  if (!current) return;

  let latest = cfg.updateLatestSeen || '';
  const stale = !cfg.updateLastCheck || (now - cfg.updateLastCheck) > 24 * 60 * 60 * 1000;
  if (stale) {
    const info = await checkForUpdate();
    if (info?.latest) {
      latest = info.latest;
      cfg.updateLastCheck = now;
      cfg.updateLatestSeen = latest;
      saveConfig(cfg);
    }
  }

  if (!latest || compareVersions(latest, current) <= 0) return;
  console.log(chalk.cyan(`  ✨ Доступно обновление ${latest} (у вас ${current}).`));

  let yes;
  try {
    yes = await yesNo('Обновить сейчас?', false);
  } catch (e) {
    if (isExitPrompt(e)) return;
    throw e;
  }
  if (!yes) return;

  const ok = await runUpgrade();
  if (ok) process.exit(0);
}

// ─── Что делать с готовым результатом ───────────────────────────────

// Меню после успешной транскрипции: открыть/показать/скопировать.
// Зациклено, чтобы можно было сделать несколько действий подряд
// (например, скопировать текст И открыть файл) и потом выйти «Дальше».
async function offerPostActions(outPath) {
  while (true) {
    const action = await select({
      message: 'Результат:',
      choices: [
        { name: '📖  Открыть файл', value: 'open' },
        { name: '📂  Показать в папке', value: 'reveal' },
        { name: '📋  Скопировать текст', value: 'copy-text' },
        { name: '🔗  Скопировать путь', value: 'copy-path' },
        { name: '↩️   Дальше', value: 'done' },
      ],
      default: 'done',
    });
    if (action === 'done') return;
    try {
      if (action === 'open') { openFile(outPath); console.log(chalk.dim('  Открываю...')); }
      else if (action === 'reveal') { revealFile(outPath); console.log(chalk.dim('  Открываю папку...')); }
      else if (action === 'copy-text') { copyToClipboard(readFileSync(outPath, 'utf-8')); console.log(chalk.green('  Текст скопирован в буфер.')); }
      else if (action === 'copy-path') { copyToClipboard(outPath); console.log(chalk.green('  Путь скопирован.')); }
    } catch (e) {
      console.log(chalk.yellow(`  Не удалось: ${e.message}`));
    }
  }
}

// Для batch: предложить открыть папку целиком, а не каждый файл.
async function offerOpenFolder(dir) {
  if (await yesNo('Открыть папку с результатами?', false)) {
    try { openFile(dir); } catch (e) { console.log(chalk.yellow(`  Не удалось: ${e.message}`)); }
  }
}

// ─── Проверки ───────────────────────────────────────────────────────

async function ensureApiKey(cfg) {
  let key = cfg.apiKey || process.env.DEEPGRAM_API_KEY || '';
  if (!key) {
    console.log(chalk.yellow('DEEPGRAM_API_KEY не найден.'));
    key = await input({ message: 'Введите API-ключ Deepgram:' });
    if (!key.trim()) { console.log(chalk.red('Ключ не может быть пустым.')); process.exit(1); }
    cfg.apiKey = key.trim();
    saveConfig(cfg);
    console.log(chalk.green('Ключ сохранен.'));
  }
  return key.trim();
}

async function ensureProviderKey(cfg) {
  if ((cfg.provider || 'deepgram') === 'assembly') {
    if (!cfg.assemblyKey) {
      console.log(chalk.yellow('Для AssemblyAI задайте ключ в Настройках → Провайдер'));
      return { ok: false, apiKey: '' };
    }
    return { ok: true, apiKey: '' };
  }
  return { ok: true, apiKey: await ensureApiKey(cfg) };
}

// Неверное правило замены в конфиге бросает isConfigError — один раз здесь, до любой
// конвертации и загрузки, а не на каждом файле пакета.
function transcriptionOptionsFromConfig(cfg) {
  const provider = cfg.provider || 'deepgram';
  const opts = { ...optionsFromConfig(cfg), ...(provider === 'assembly' ? assemblyOptionsFromConfig(cfg) : deepgramOptionsFromConfig(cfg)) };
  opts.provider = provider;
  opts.assemblyKey = cfg.assemblyKey;
  return opts;
}

// Словарь AssemblyAI из конфига. Модели и термины: не массив (null по умолчанию) — undefined, то
// есть встроенные из vocabulary.js: так обновление пакета приносит новый словарь, а в конфиге не
// застывает старая копия; массив — ровно он, [] — не слать. Замены — один список своих правил:
// они добавляются к встроенным (extraReplacements), false выключает замены вовсе.
export function assemblyOptionsFromConfig(cfg) {
  const list = v => (Array.isArray(v) ? v : undefined);
  const opts = {
    speechModels: list(cfg.assemblySpeechModels),
    keyterms: list(cfg.assemblyKeyterms),
    replacements: cfg.assemblyReplacements === false ? [] : undefined,
    extraReplacements: list(cfg.assemblyReplacements) || [],
  };
  try {
    compileReplacements(opts.extraReplacements);
  } catch (e) {
    throw Object.assign(new Error(`Конфиг ${CONFIG_PATH}: ${e.message}`), { isConfigError: true });
  }
  return opts;
}

// Словарь Deepgram из конфига: массив — ровно он, [] — не слать; не массив (null по умолчанию) —
// undefined, то есть встроенный из vocabulary.js (как и у AssemblyAI, чтобы в конфиге не застывала
// старая копия). Ключ свой, а не assemblyKeyterms: лимиты и состав у словарей разные.
export function deepgramOptionsFromConfig(cfg) {
  return { keyterms: Array.isArray(cfg.deepgramKeyterms) ? cfg.deepgramKeyterms : undefined };
}

// Словарь Deepgram для экрана «Окружение»: что уйдёт в запрос при текущих настройках.
export function dictionaryLabel(cfg) {
  const { keyterms } = deepgramOptionsFromConfig(cfg);
  const lang = optionsFromConfig(cfg).lang;
  // Пустой свой список выключает словарь при любом языке — сначала о нём.
  if (keyterms && !deepgramKeyterms(keyterms, 'ru').length) return 'выключен — свой список пуст';
  if (lang === 'auto') return 'нет — при языке «авто» словарь не отправляется, задайте язык записи';
  const size = deepgramKeyterms(keyterms, lang).length;
  if (keyterms) return `свой, терминов: ${size}`;
  return size ? `встроенный, терминов: ${size}` : 'нет — встроенный только для русского';
}

// Язык в сводках: 'auto' человеку показываем как «авто».
export function languageLabel(lang) {
  return lang === 'auto' ? 'авто' : lang;
}

// ─── Опции ──────────────────────────────────────────────────────────

// Опции транскрипции живут в конфиге и редактируются в Настройках
// (editTranscriptionOptions). Перед запуском НЕ спрашиваются — все пользуются
// дефолтами, и промпт на каждый запуск был лишним действием.
// Чистый маппинг cfg → opts для runTranscription (отсутствие ключа = вкл).
// lang — код языка или 'auto' (провайдер определяет сам): одна настройка на оба провайдера.
export function optionsFromConfig(cfg) {
  const lang = String(cfg.lang || 'ru').trim();
  return {
    speakers: cfg.speakers !== false,
    merge: cfg.mergeUtterances !== false,
    // Конфиг правят и руками: «Auto» ушло бы провайдеру кодом языка и уронило запрос.
    lang: /^auto$/i.test(lang) ? 'auto' : lang,
  };
}

// Опции запуска без меню (`transcribe <файл> [флаги]`): настройки из конфига, поверх — флаги
// командной строки (flags — из parseArgs, args.js). Флаг важнее настройки: вызывающему скрипту
// нужен один вывод на любой машине, а склейку и прочее в конфиге каждый ставит под себя.
// Провайдер с флага приносит и свои опции из конфига (словарь AssemblyAI), поэтому сборка идёт
// от конфига с подменённым провайдером; неверное правило замены — isConfigError, как в меню.
// env — окружение: оттуда ключи, если их нет ни во флаге, ни в конфиге.
// Язык — та же настройка, что в меню; флаг -l её перебивает (`-l auto` — автоопределение).
export function quickModeOptions(flags, cfg, env = process.env) {
  const provider = flags.provider || cfg.provider || 'deepgram';
  const opts = transcriptionOptionsFromConfig({ ...cfg, provider });
  if (flags.lang) opts.lang = flags.lang;

  for (const key of ['speakers', 'merge']) {
    if (flags[key] !== undefined) opts[key] = flags[key];
  }
  // Имена дают спикерам: --rename включает их разделение, иначе вопрос молча не появился бы.
  if (flags.rename) opts.speakers = true;
  opts.numSpeakers = flags.speakersExpected || 0;

  if (flags.model) {
    if (provider === 'assembly') opts.speechModels = flags.model.split(',').map(m => m.trim()).filter(Boolean);
    else opts.model = flags.model;
  }
  opts.apiKey = provider === 'assembly' ? '' : (flags.apiKey || cfg.apiKey || env.DEEPGRAM_API_KEY || '');
  opts.assemblyKey = flags.assemblyKey || cfg.assemblyKey || env.ASSEMBLYAI_API_KEY || '';
  return opts;
}

const providerName = provider => (provider === 'assembly' ? 'AssemblyAI' : 'Deepgram');

// Однострочная сводка активных опций — печатается перед запуском, чтобы было
// видно, с чем пойдёт транскрипция, без лишнего промпта. Показывает то, что на запись влияет:
// AssemblyAI размечает спикеров всегда, какой бы ни была настройка.
function optionsSummary(opts) {
  return `${providerName(opts.provider)} · ${describeOptions(opts)}${dictionaryNote(opts)}`;
}

// Словарь Deepgram — платная добавка к минуте, поэтому в сводке видно, что он уйдёт и какого
// размера. Сколько терминов уйдёт на самом деле, решает deepgramKeyterms (свой список или
// встроенный для русского; при «авто» — никакого); другие модели, кроме nova-3, его не принимают.
export function dictionaryNote(opts) {
  if (opts.provider === 'assembly' || !/^nova-3/.test(opts.model || 'nova-3')) return '';
  const size = deepgramKeyterms(opts.keyterms, opts.lang).length;
  return size ? ` · словарь: ${size}` : '';
}

function describeOptions(opts) {
  return [
    opts.provider === 'assembly' || opts.speakers ? 'спикеры' : 'без спикеров',
    opts.merge ? 'склейка' : 'без склейки',
    `язык: ${languageLabel(opts.lang)}`,
  ].join(' · ');
}

// Опции транскрипции — пункт Настроек: чеклист и язык записи. Предзаполнено из конфига.
async function editTranscriptionOptions(cfg) {
  const picked = await checkbox({
    message: 'Опции транскрипции (␣ вкл/выкл · ↵ дальше · ^C назад):',
    choices: [
      { name: 'Разделять спикеров',              value: 'speakers', checked: cfg.speakers !== false },
      { name: 'Склеивать реплики одного спикера', value: 'merge',    checked: cfg.mergeUtterances !== false },
    ],
    loop: false,
  });

  // Язык — одна настройка на оба провайдера. «Авто» выбирает один язык на всю запись, тот,
  // которого в ней больше: на смешанной записи остальная речь пострадает.
  const current = optionsFromConfig(cfg).lang;
  let lang = await select({
    message: 'Язык записи',
    choices: [
      { name: '🇷🇺  Русский', value: 'ru' },
      { name: '🇬🇧  English', value: 'en' },
      { name: '🌐  Авто — определить по записи (один язык на всю запись)', value: 'auto' },
      { name: chalk.dim(['ru', 'en', 'auto'].includes(current) ? 'Другой код языка...' : `Другой код языка... (сейчас ${current})`), value: 'other' },
    ],
    default: ['ru', 'en', 'auto'].includes(current) ? current : 'other',
  });
  if (lang === 'other') {
    lang = (await input({ message: 'Код языка (например de, es, uk):', default: ['ru', 'en', 'auto'].includes(current) ? '' : current })).trim() || current;
    if (/^auto$/i.test(lang)) lang = 'auto';
  }

  // Применяем и сохраняем только после ВСЕХ промптов: Ctrl+C на любом шаге —
  // чистая отмена (ExitPromptError ловит editSettings), cfg не трогаем.
  cfg.speakers = picked.includes('speakers');
  cfg.mergeUtterances = picked.includes('merge');
  cfg.lang = lang;
  saveConfig(cfg);
  console.log(chalk.green(`  Сохранено: ${optionsSummary({ ...optionsFromConfig(cfg), ...deepgramOptionsFromConfig(cfg), provider: cfg.provider })}`));
}

// Папка по умолчанию, когда исходника на диске нет (ссылка, запись Meet): прошлая, а если её
// нет или она пропала — домашняя. Подпись называет то, что на самом деле предложено.
function fallbackOutputDir(cfg) {
  const last = cfg.lastOutputDir || '';
  return last && existsSync(last)
    ? { dir: last, label: 'Прошлая папка' }
    : { dir: homedir(), label: 'Домашняя папка' };
}

async function askOutputDir(cfg, defaultDir, label = 'Рядом с файлом') {
  const last = cfg.lastOutputDir || '';
  const choices = [
    { name: `📂  ${label}: ${shorten(defaultDir)}`, value: 'source' },
  ];
  if (last && last !== defaultDir && existsSync(last))
    choices.push({ name: `📂  Прошлая папка: ${shorten(last)}`, value: 'last' });
  choices.push({ name: '📂  Выбрать другую...', value: 'pick' });

  const choice = await select({ message: 'Куда сохранить?', choices, default: 'source' });

  let dir;
  if (choice === 'source') dir = defaultDir;
  else if (choice === 'last') dir = last;
  else {
    console.log(chalk.dim('  Открываю диалог...'));
    dir = pickFolder(defaultDir);
    if (!dir) { console.log(chalk.yellow(`  Отменено — сохраню в ${shorten(defaultDir)}.`)); dir = defaultDir; }
  }
  cfg.lastOutputDir = dir; saveConfig(cfg);
  return dir;
}

// ─── Режимы ─────────────────────────────────────────────────────────

async function runFileMode(apiKey, opts, cfg) {
  console.log(chalk.dim('  Открываю диалог выбора файла...'));
  const filePath = pickFile(cfg.lastOpenDir || homedir());
  if (!filePath) { console.log(chalk.yellow('  Отменено.')); return; }

  if (!existsSync(filePath)) {
    console.log(chalk.red(`  Файл не найден: ${filePath}`));
    console.log(chalk.dim('  Возможно проблема с кодировкой пути. Попробуйте переименовать файл без кириллицы.'));
    return;
  }

  cfg.lastOpenDir = dirname(filePath); saveConfig(cfg);
  const mb = (statSync(filePath).size / 1048576).toFixed(1);
  console.log(`  ${chalk.bold(basename(filePath))} ${chalk.dim(`(${mb} MB)`)}`);

  const outputDir = await askOutputDir(cfg, dirname(filePath));
  opts = await withSpeakerCount(opts);
  console.log();
  const out = await transcribe(filePath, { ...opts, apiKey, outputDir, onSpeakers: askSpeakerNames });
  if (out) await offerPostActions(out);
  return out;
}

async function runBatchMode(apiKey, opts, cfg) {
  console.log(chalk.dim('  Выберите файлы (Ctrl/Cmd+клик)...'));
  const files = pickFiles(cfg.lastOpenDir || homedir());
  if (!files.length) { console.log(chalk.yellow('  Отменено.')); return; }

  cfg.lastOpenDir = dirname(files[0]); saveConfig(cfg);
  console.log(`  ${chalk.bold(`Файлов: ${files.length}`)}`);
  for (const f of files) console.log(`    ${basename(f)}`);

  const outputDir = await askOutputDir(cfg, dirname(files[0]));
  // Одна подсказка на всю пачку: файлы выбирают вместе, обычно это однотипные записи.
  opts = await withSpeakerCount(opts);
  console.log();
  let anyOk = false;
  for (let i = 0; i < files.length; i++) {
    console.log(chalk.cyan(`── [${i+1}/${files.length}] ${basename(files[i])} ──`));
    try { if (await transcribe(files[i], { ...opts, apiKey, outputDir, onSpeakers: askSpeakerNames })) anyOk = true; }
    catch (e) {
      if (e.isAuthError) throw e;
      console.log(chalk.red(`  Ошибка: ${e.message}`));
    }
  }
  if (anyOk) await offerOpenFolder(outputDir);
  return anyOk;
}

async function runUrlMode(apiKey, opts, cfg) {
  const url = await input({ message: 'Вставьте ссылку:' });
  if (!isUrl(url)) { console.log(chalk.red('  Нужна ссылка http(s)://')); return; }
  const fallback = fallbackOutputDir(cfg);
  const outputDir = await askOutputDir(cfg, fallback.dir, fallback.label);
  opts = await withSpeakerCount(opts);
  console.log();
  const out = await transcribe(url.trim(), { ...opts, apiKey, outputDir, onSpeakers: askSpeakerNames });
  if (out) await offerPostActions(out);
  return out;
}

async function runMeetMode(apiKey, opts, cfg) {
  // Проверка SA-ключа — если нет, предлагаем импортировать
  if (!hasSaKey()) {
    console.log();
    console.log(chalk.yellow('  SA-ключ не найден.'));
    console.log();

    const action = await select({
      message: 'Что делаем?',
      choices: [
        { name: '📂  Выбрать service-account.json', value: 'pick' },
        { name: '📋  Показать инструкцию', value: 'help' },
        { name: '↩️   Назад', value: 'back' },
      ],
    });

    if (action === 'back') return;

    if (action === 'help') {
      console.log();
      console.log(chalk.dim('  1. Google Cloud Console → создать проект'));
      console.log(chalk.dim('  2. Включить Google Drive API'));
      console.log(chalk.dim('  3. IAM → Service Accounts → создать SA'));
      console.log(chalk.dim('  4. Скачать JSON-ключ'));
      console.log(chalk.dim('  5. Расшарить папки «Google Meet» и «Meet Recordings» на email SA'));
      console.log(chalk.dim('  6. Затем: transcribe → Meet → выбрать файл ключа'));
      console.log();
      return;
    }

    if (action === 'pick') {
      console.log(chalk.dim('  Открываю диалог...'));
      const keyFile = pickJsonFile(homedir());
      if (!keyFile) {
        console.log(chalk.yellow('  Отменено.'));
        return;
      }

      const result = importSaKey(keyFile);
      if (!result.ok) {
        console.log(chalk.red(`  Ошибка: ${result.error}`));
        return;
      }

      console.log(chalk.green(`  ✓ SA-ключ установлен (${result.email})`));
      console.log(chalk.dim(`    Скопирован в: ${getSaKeyPath()}`));
      console.log(chalk.dim(`    Расшарьте папки «Google Meet» и «Meet Recordings» на: ${result.email}`));
      console.log();
      // Не return — продолжаем к списку записей
    }
  }

  console.log();
  const spinner = ora({ text: chalk.cyan('Загружаю список записей...'), spinner: 'dots' }).start();

  let drive, files, roots;
  try {
    ({ drive, files, roots } = await getMeetRecordings());
    const where = roots.length ? chalk.dim(` · папки: ${describeRoots(roots)}`) : '';
    spinner.succeed(`Найдено записей: ${files.length}${where}`);
  } catch (e) {
    spinner.fail(chalk.red(`Ошибка: ${e.message}`));
    return;
  }

  // С июля 2026 Meet кладёт новые записи в «Google Meet» (подпапка на встречу),
  // а не в «Meet Recordings». Если такой папки SA не видит — свежих записей в
  // списке не будет, и это надо сказать явно, а не показывать «протухший» список.
  if (!roots.some(r => r.name === 'Google Meet')) {
    console.log(chalk.dim('  Папка «Google Meet» не найдена — с июля 2026 Meet сохраняет новые записи туда.'));
    console.log(chalk.dim('  Если свежих записей нет в списке — расшарьте её на SA.'));
  }

  if (files.length === 0) {
    console.log(chalk.yellow('  Записей не найдено. Проверьте, расшарены ли на SA папки «Google Meet» и «Meet Recordings».'));
    return;
  }

  // Поиск с фильтром «по мере ввода»: печатаешь часть названия или даты,
  // список сужается мгновенно (фильтрация локальная, без запросов к Drive).
  // Несколько слов через пробел — все должны встретиться (AND), так что
  // «иван 06» найдёт встречу с Иваном в июне. Пустой ввод — все записи.
  const MAX_SHOWN = 50;
  const BACK = '__back__';

  // Метка аккаунта-владельца (чей Диск) у каждой записи — только когда
  // аккаунтов больше одного, для одного это шум. Цвет — по порядку появления,
  // ширина выровнена, чтобы метки читались колонкой. Аккаунт входит и в
  // строку поиска: «londeren 09» найдёт сентябрьские записи с этого аккаунта.
  const accounts = [...new Set(files.map(f => f.account).filter(Boolean))];
  const multiAccount = accounts.length > 1;
  if (multiAccount) console.log(chalk.dim(`  Аккаунты: ${describeCounts(files.map(f => f.account).filter(Boolean))}`));
  const palette = [chalk.cyan, chalk.magenta, chalk.yellow, chalk.green, chalk.blue, chalk.red];
  const paint = new Map(accounts.map((a, i) => [a, palette[i % palette.length]]));
  const tagWidth = Math.max(0, ...accounts.map(a => a.length)) + 2;
  // Без owners (Shared Drive) — заглушка той же ширины, чтобы колонка не съезжала.
  const tagOf = f => {
    if (!multiAccount) return '';
    if (!f.account) return `${chalk.dim('[?]'.padEnd(tagWidth))} `;
    return `${paint.get(f.account)(`[${f.account}]`.padEnd(tagWidth))} `;
  };
  const labelOf = f => `${tagOf(f)}${f.name}  ${chalk.dim(`(${recordingMeta(f)})`)}`;
  const hayOf = f => `${f.account || ''} ${f.name} ${formatDate(f.createdTime)}`.toLowerCase();

  const selectedId = await search({
    message: `Найдите запись (${files.length} шт. · печатайте для фильтра · ^C назад):`,
    source: (term) => {
      const tokens = (term || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
      const matched = tokens.length
        ? files.filter(f => { const h = hayOf(f); return tokens.every(t => h.includes(t)); })
        : files;

      if (matched.length === 0)
        return [{ name: chalk.dim('Ничего не найдено — ↩️  назад'), value: BACK }];

      const choices = matched.slice(0, MAX_SHOWN).map(f => ({ name: labelOf(f), value: f.id }));
      // Неактивная подпись-индикатор: показывает, что совпадений больше, чем влезло.
      // Не выбирается (disabled) — это не кнопка «показать ещё», а подсказка «сузь запрос».
      if (matched.length > MAX_SHOWN)
        choices.push({ name: `…ещё ${matched.length - MAX_SHOWN} — уточните запрос`, value: '__more__', disabled: true });
      if (!tokens.length)
        choices.push({ name: chalk.dim('↩️  Назад'), value: BACK });
      return choices;
    },
  });
  if (selectedId === BACK) return;

  const selectedFile = files.find(f => f.id === selectedId);
  if (!selectedFile) return;

  // Опции транскрипции — из конфига (менять: Настройки → Опции транскрипции).
  console.log(chalk.dim(`  Опции: ${optionsSummary(opts)} · менять: Настройки`));
  // Чистим авто-имя Meet (файл или, если файл назван кодом встречи, папка встречи);
  // если и там код — транскрипт называется «Запись — дата».
  const { clean } = recordingName(selectedFile);

  // Куда сохранить
  const fallback = fallbackOutputDir(cfg);
  const outputDir = await askOutputDir(cfg, fallback.dir, fallback.label);
  opts = await withSpeakerCount({ ...opts, name: clean });

  // Скачиваем во временную папку
  const tmpDir = makeTmp();

  let out = null;
  try {
    const filePath = await downloadFile(drive, selectedFile.id, selectedFile.name, tmpDir);
    console.log();
    out = await transcribe(filePath, { ...opts, apiKey, outputDir, onSpeakers: askSpeakerNames });
    if (out) await offerPostActions(out);
  } catch (e) {
    if (e.isAuthError) throw e;
    console.log(chalk.red(`  Ошибка: ${e.message}`));
  } finally {
    cleanTmp(tmpDir);
  }
  return out;
}

// ─── Управление списком спикеров ─────────────────────────────────────

async function editSpeakerNames(cfg) {
  if (!cfg.speakerNames) cfg.speakerNames = [];

  while (true) {
    console.log();
    if (cfg.speakerNames.length) {
      console.log(chalk.cyan('  Текущий список:'));
      cfg.speakerNames.forEach((n, i) => console.log(`    ${i + 1}. ${n}`));
    } else {
      console.log(chalk.dim('  Список пуст.'));
    }
    console.log();

    const choices = [
      { name: '➕  Добавить имя', value: 'add' },
    ];
    if (cfg.speakerNames.length) {
      choices.push({ name: '🗑️   Удалить имя', value: 'remove' });
    }
    choices.push({ name: '↩️   Назад', value: 'back' });

    const action = await select({ message: 'Список спикеров', choices });
    if (action === 'back') break;

    if (action === 'add') {
      const name = await input({ message: 'Имя спикера:' });
      if (name.trim()) {
        if (!cfg.speakerNames.includes(name.trim())) {
          cfg.speakerNames.push(name.trim());
          saveConfig(cfg);
          console.log(chalk.green(`  Добавлено: ${name.trim()}`));
        } else {
          console.log(chalk.yellow('  Уже есть в списке.'));
        }
      }
    } else if (action === 'remove') {
      const toRemove = await select({
        message: 'Кого удалить?',
        choices: cfg.speakerNames.map(n => ({ name: n, value: n })),
      });
      cfg.speakerNames = cfg.speakerNames.filter(n => n !== toRemove);
      saveConfig(cfg);
      console.log(chalk.green(`  Удалено: ${toRemove}`));
    }
  }
}

// ─── Настройки провайдера транскрипции ──────────────────────────────

async function editProviderSettings(cfg) {
  while (true) {
    console.log();
    console.log(chalk.cyan('  Провайдер транскрипции:'));
    console.log(`    Текущий: ${cfg.provider === 'assembly' ? chalk.bold('AssemblyAI') : chalk.bold('Deepgram')}`);
    console.log(`    Ключ AssemblyAI: ${cfg.assemblyKey ? chalk.green('✓ задан') : chalk.dim('нет')}`);
    console.log(chalk.dim('    AssemblyAI: транскрипт + спикеры в облаке, можно задать число спикеров.'));
    console.log(chalk.dim('    Ключ бесплатно (без карты): https://www.assemblyai.com'));
    console.log();

    const action = await select({
      message: 'Провайдер транскрипции',
      choices: [
        { name: `${cfg.provider !== 'assembly' ? '●' : '○'}  Deepgram (по умолчанию)`, value: 'deepgram' },
        { name: `${cfg.provider === 'assembly' ? '●' : '○'}  AssemblyAI (число спикеров, облако)`, value: 'assembly' },
        { name: '🔑  Ключ AssemblyAI', value: 'key' },
        { name: '↩️   Назад', value: 'back' },
      ],
    });
    if (action === 'back') break;

    if (action === 'deepgram') {
      cfg.provider = 'deepgram'; saveConfig(cfg); console.log(chalk.green('  Провайдер: Deepgram'));
    } else if (action === 'assembly') {
      if (!cfg.assemblyKey) { console.log(chalk.yellow('  Сначала задайте ключ AssemblyAI.')); continue; }
      cfg.provider = 'assembly'; saveConfig(cfg);
      console.log(chalk.green('  Провайдер: AssemblyAI'));
      console.log(chalk.dim('  Число спикеров спросит перед запуском (можно «не знаю»).'));
      // «Авто» у AssemblyAI — определение языка: он выберет один язык на всю запись, и на
      // созвоне с английскими кусками это бывает английский (README, «Провайдер транскрипции»).
      if (optionsFromConfig(cfg).lang === 'auto') {
        console.log(chalk.yellow('  Язык записи сейчас «авто»: AssemblyAI сам выберет один язык на всю запись.'));
        console.log(chalk.dim('  Для русских созвонов надёжнее «Русский»: Настройки → Опции транскрипции.'));
      }
    } else if (action === 'key') {
      const k = await input({ message: 'Ключ AssemblyAI:' });
      if (k.trim()) { cfg.assemblyKey = k.trim(); saveConfig(cfg); console.log(chalk.green('  Сохранено.')); }
    }
  }
}

// ─── Настройки ──────────────────────────────────────────────────────

// Цикл, а не одно действие: после действия остаёмся в Настройках. Иначе главное меню тут же
// очищало экран, и вывод действия — «Показать текущие», «Сохранено» — никто не успевал прочитать. Ctrl+C внутри действия возвращает сюда же, Ctrl+C в самом списке — в главное
// меню (ловит interactiveMenu).
async function editSettings(cfg) {
  while (true) {
    console.log();
    const hasShortcut = shortcutExists();
    const action = await select({
      message: 'Настройки',
      choices: [
        { name: '🔑  Изменить API-ключ Deepgram', value: 'key' },
        { name: `☁️   Провайдер транскрипции (${providerName(cfg.provider)})`, value: 'provider' },
        { name: `🎚  Опции транскрипции (${describeOptions({ ...optionsFromConfig(cfg), provider: cfg.provider })})`, value: 'options' },
        { name: hasSaKey() ? '🔄  Заменить SA-ключ Google Drive' : '📂  Добавить SA-ключ Google Drive', value: 'sa' },
        { name: `👤  Список спикеров (${(cfg.speakerNames||[]).length})`, value: 'speakers-list' },
        { name: hasShortcut ? '🗑️   Удалить ярлык' : '🖥️   Добавить ярлык', value: 'shortcut' },
        { name: '🔍  Показать текущие', value: 'show' },
        { name: '↩️   Назад', value: 'back' },
      ],
      pageSize: 8, // все пункты на экране, без прокрутки
    });
    if (action === 'back') return;
    try {
      await runSettingsAction(action, cfg, hasShortcut);
    } catch (e) {
      if (!isExitPrompt(e)) throw e;
      console.log(chalk.dim('\n  ↩ Назад в настройки'));
    }
  }
}

async function runSettingsAction(action, cfg, hasShortcut) {
  if (action === 'key') {
    const k = await input({ message: 'Новый API-ключ:' });
    if (k.trim()) { cfg.apiKey = k.trim(); saveConfig(cfg); console.log(chalk.green('  Сохранено.')); }
  } else if (action === 'sa') {
    console.log(chalk.dim('  Выберите service-account.json...'));
    const keyFile = pickJsonFile(homedir());
    if (!keyFile) { console.log(chalk.yellow('  Отменено.')); }
    else {
      const result = importSaKey(keyFile);
      if (result.ok) {
        console.log(chalk.green(`  ✓ SA-ключ установлен (${result.email})`));
        console.log(chalk.dim(`    Расшарьте папки «Google Meet» и «Meet Recordings» на: ${result.email}`));
      } else {
        console.log(chalk.red(`  Ошибка: ${result.error}`));
      }
    }
  } else if (action === 'speakers-list') {
    await editSpeakerNames(cfg);
  } else if (action === 'provider') {
    await editProviderSettings(cfg);
  } else if (action === 'options') {
    await editTranscriptionOptions(cfg);
  } else if (action === 'shortcut') {
    if (hasShortcut) removeShortcut() ? console.log(chalk.green('  Удален.')) : console.log(chalk.yellow('  Не найден.'));
    else createShortcut();
  } else if (action === 'show') {
    const key = cfg.apiKey || process.env.DEEPGRAM_API_KEY || '';
    const masked = key.length > 10 ? key.slice(0,6) + '...' + key.slice(-4) : key ? '***' : '';
    const has = n => { try { execSync(`${process.platform==='win32'?'where':'which'} ${n}`,{stdio:'pipe'}); return true; } catch { return false; } };
    console.log();
    console.log(chalk.cyan('  ┌─ Окружение ─────────────────────'));
    console.log(chalk.cyan('  │') + ` API-ключ Deepgram:  ${key ? chalk.green('✓')+' '+masked : chalk.red('✗ не задан')}`);
    console.log(chalk.cyan('  │') + ` Провайдер:  ${cfg.provider === 'assembly' ? 'AssemblyAI'+(cfg.assemblyKey?'':chalk.red(' (нет ключа!)')) : 'Deepgram'}`);
    console.log(chalk.cyan('  │') + ` Язык:      ${languageLabel(optionsFromConfig(cfg).lang)}`);
    console.log(chalk.cyan('  │') + ` Спикеры:   ${cfg.speakers!==false?'да':'нет'}`);
    console.log(chalk.cyan('  │') + ` Склейка реплик: ${cfg.mergeUtterances!==false?'да':'нет'}`);
    if (cfg.provider !== 'assembly') console.log(chalk.cyan('  │') + ` Словарь Deepgram: ${dictionaryLabel(cfg)}`);
    console.log(chalk.cyan('  │') + ` Прошлая папка: ${cfg.lastOutputDir||chalk.dim('нет')}`);
    console.log(chalk.cyan('  │') + ` Ярлык:     ${shortcutExists()?chalk.green('✓ есть'):chalk.dim('нет')}`);
    console.log(chalk.cyan('  │') + ` SA-ключ Google Drive:   ${hasSaKey()?chalk.green('✓')+' '+getSaKeyPath():chalk.dim('нет')}`);
    console.log(chalk.cyan('  │') + ` ffmpeg:    ${has('ffmpeg')?chalk.green('✓'):chalk.red('✗')}`);
    console.log(chalk.cyan('  │') + ` yt-dlp:    ${has('yt-dlp')?chalk.green('✓'):chalk.red('✗')}`);
    console.log(chalk.cyan('  │') + ` Конфиг:    ${CONFIG_PATH}`);
    console.log(chalk.cyan('  └──────────────────────────────────'));
  }
}

// ─── Главное меню ───────────────────────────────────────────────────

async function interactiveMenu() {
  const cfg = loadConfig();
  showHeader(cfg.provider);
  await maybeOfferUpdate(cfg);
  let apiKey = '';

  while (true) {
    console.clear();
    showHeader(cfg.provider);

    const choices = [
      { name: '📁  Файл → транскрипт', value: 'file' },
      { name: '📁  Несколько файлов (batch)', value: 'batch' },
      { name: '🔗  Ссылка → транскрипт (Youtube, Vimeo…)', value: 'url' },
      { name: '📹  Google Meet → транскрипт', value: 'meet' },
      { name: '⚙️   Настройки', value: 'settings' },
      { name: '👋  Выход', value: 'exit' },
    ];

    // Ctrl+C в ГЛАВНОМ меню — выход. В под-флоу (ниже) — «назад».
    let mode;
    try {
      mode = await select({ message: 'Что делаем?', choices });
    } catch (e) {
      if (isExitPrompt(e)) break;
      throw e;
    }

    if (mode === 'exit') { break; }

    let produced;
    try {
      if (mode === 'settings') {
        await editSettings(cfg);
        continue;
      }
      const key = await ensureProviderKey(cfg);
      if (!key.ok) {
        produced = null;
      } else {
        apiKey = key.apiKey;
        const opts = transcriptionOptionsFromConfig(cfg);
        if (mode === 'meet') {
          produced = await runMeetMode(apiKey, opts, cfg);
        } else {
          console.log(chalk.dim(`  Опции: ${optionsSummary(opts)} · менять: Настройки`));
          if (mode === 'file') produced = await runFileMode(apiKey, opts, cfg);
          else if (mode === 'batch') produced = await runBatchMode(apiKey, opts, cfg);
          else if (mode === 'url') produced = await runUrlMode(apiKey, opts, cfg);
        }
      }
    } catch (e) {
      if (e.isAuthError) {
        const newKey = e.provider === 'assembly'
          ? await handleAssemblyAuthError(cfg)
          : await handleDeepgramAuthError(cfg);
        if (newKey && e.provider !== 'assembly') apiKey = newKey;
        continue;
      }
      // Ctrl+C на любом шаге под-флоу — не выход, а возврат в меню.
      if (isExitPrompt(e)) { console.log(chalk.dim('\n  ↩ Назад в меню')); continue; }
      // Неверное правило замены в конфиге — сообщаем до любой конвертации и загрузки.
      if (!e.isConfigError) throw e;
      console.log(chalk.red(`  ${e.message}`));
      produced = null;
    }

    // Успех (результат был, пользователь уже взаимодействовал с меню «Результат») —
    // сразу обратно в главное меню, без вопроса «Ещё?». При отмене/ошибке —
    // короткая пауза, чтобы успеть прочитать сообщение до console.clear().
    if (!produced) {
      try { await input({ message: chalk.dim('↵ — в меню') }); }
      catch (e) { if (isExitPrompt(e)) break; throw e; }
    }
  }
}

// ─── CLI ────────────────────────────────────────────────────────────

// Код выхода: 0 — готово, 1 — хотя бы один источник не обработан, 2 — ошибка в параметрах.
export async function cli(argv = process.argv.slice(2)) {
  const { command, sources, flags, errors } = parseArgs(argv);
  if (errors.length) {
    for (const e of errors) console.error(chalk.red(e));
    console.error(chalk.dim('Справка: transcribe --help'));
    process.exitCode = 2;
    return;
  }

  if (command === 'help') { showHelp(); return; }
  if (command === 'version') { console.log(getInstalledVersion()); return; }
  if (command === 'install-shortcut') { showHeader(loadConfig().provider); createShortcut(); return; }
  if (command === 'remove-shortcut') { showHeader(loadConfig().provider); removeShortcut() ? console.log(chalk.green('Удален.')) : console.log(chalk.yellow('Не найден.')); return; }
  if (command === 'upgrade') { showHeader(loadConfig().provider); await runUpgrade(); return; }
  if (command === 'menu') { await interactiveMenu(); return; }
  await runQuickMode(sources, flags);
}

// Справка и то, с чем запуск пойдёт без флагов: настройки у каждого свои, а флаги их только
// перебивают.
function showHelp() {
  console.log(helpText());
  console.log();
  try {
    console.log(`Сейчас в Настройках: ${optionsSummary(quickModeOptions({}, loadConfig()))}`);
  } catch (e) {
    if (!e.isConfigError) throw e;
    console.log(chalk.red(e.message));
  }
  console.log(`Файл настроек: ${CONFIG_PATH}`);
}

// Запуск без меню: каждый источник по очереди, с опциями из конфига и флагов. Ошибка одного
// источника не останавливает остальные (как в batch-режиме меню); неверный ключ — останавливает,
// с ним не пройдёт ни один. С -q в stdout идут только пути готовых файлов, ошибки — в stderr.
async function runQuickMode(sources, flags) {
  const quiet = !!flags.quiet;
  const cfg = loadConfig();
  const fail = (message) => { console.error(chalk.red(message)); process.exitCode = 1; };

  let opts;
  try {
    opts = quickModeOptions(flags, cfg);
  } catch (e) {
    if (!e.isConfigError) throw e;
    return fail(e.message);
  }
  if (opts.provider === 'assembly' && !opts.assemblyKey) {
    return fail('Нужен ключ AssemblyAI: Настройки → Провайдер, флаг --assembly-key или переменная ASSEMBLYAI_API_KEY.');
  }
  if (opts.provider !== 'assembly' && !opts.apiKey) {
    return fail('Нужен ключ Deepgram: Настройки, флаг --api-key или переменная DEEPGRAM_API_KEY.');
  }

  // Имена спикеров спрашиваем только по флагу и только у человека: скрипту отвечать некому.
  const rename = !!flags.rename && !quiet && process.stdin.isTTY === true;
  if (flags.rename && !rename) console.error(chalk.dim('--rename пропущен: нужен интерактивный терминал и запуск без -q.'));

  if (!quiet) {
    showHeader(opts.provider);
    if (cfg.updateLatestSeen && compareVersions(cfg.updateLatestSeen, getInstalledVersion()) > 0) {
      console.log(chalk.dim(`  ✨ Доступно обновление ${cfg.updateLatestSeen} — transcribe upgrade`));
    }
    console.log(chalk.dim(`  Опции: ${optionsSummary(opts)}`));
    if (opts.numSpeakers && opts.provider !== 'assembly' && !opts.speakers) {
      console.log(chalk.dim('  -n у Deepgram работает только с разделением спикеров, а оно выключено.'));
    }
  }

  let failed = 0;
  for (const [i, source] of sources.entries()) {
    const url = isUrl(source);
    if (sources.length > 1 && !quiet) {
      console.log(chalk.cyan(`── [${i + 1}/${sources.length}] ${url ? source : basename(source)} ──`));
    }
    if (!url && !existsSync(source)) {
      console.error(chalk.red(`Файл не найден: ${source}`));
      failed++;
      continue;
    }
    let out = null;
    try {
      out = await transcribe(source, {
        ...opts,
        outputDir: flags.outputDir || (url ? process.cwd() : dirname(resolve(source))),
        name: flags.name || '',
        quiet,
        onSpeakers: rename ? askSpeakerNames : undefined,
        onError: quiet ? (e) => console.error(e.message) : undefined,
        onWarning: quiet ? (message) => console.error(message) : undefined,
      });
    } catch (e) {
      // runTranscription пробрасывает только ошибку ключа (и сам её уже показал).
      if (!e.isAuthError) throw e;
      failed += sources.length - i;
      break;
    }
    if (!out) { failed++; continue; }
    if (quiet) console.log(out);
  }
  if (failed) process.exitCode = 1;
}
