import { copyFileSync, readFileSync, writeFileSync, mkdirSync, renameSync, rmSync } from 'fs';
import { homedir } from 'os';
import { join, dirname } from 'path';

/**
 * XDG-совместимый путь к конфигу: $XDG_CONFIG_HOME/transcribe-cli или
 * ~/.config/transcribe-cli. Держим всё вне пакета, чтобы переживало
 * переустановку и `npm uninstall -g`.
 */
function computeConfigDir() {
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg) return join(xdg, 'transcribe-cli');
  return join(homedir(), '.config', 'transcribe-cli');
}

export const CONFIG_DIR = computeConfigDir();
export const CONFIG_PATH = join(CONFIG_DIR, 'config.json');

const DEFAULTS = {
  // Язык записи: код ('ru', 'en', …) или 'auto' — провайдер определяет сам, один язык на запись.
  lang: 'ru',
  speakers: true,
  mergeUtterances: true,   // склеивать подряд идущие реплики одного спикера
  lastOutputDir: '',
  lastOpenDir: '',
  updateLastCheck: 0,
  updateLatestSeen: '',
  apiKey: '',
  speakerNames: [],
  // Провайдер транскрипции: deepgram (дефолт) или assembly (AssemblyAI — облако,
  // транскрипт+спикеры в одном вызове, можно задать число спикеров).
  provider: 'deepgram',
  assemblyKey: '',
  // AssemblyAI: модели по приоритету (speech_models) и словарь терминов (keyterms_prompt).
  // null — встроенные (vocabulary.js; уходят только для русского или при автоопределении);
  // массив — ровно он при любом языке, [] — не слать.
  assemblySpeechModels: null,
  assemblyKeyterms: null,
  // Свои замены после распознавания ([{ "from": "регулярка целого слова", "to": "как писать" }]):
  // добавляются к встроенным. false — без замен вовсе, ни встроенных, ни своих.
  assemblyReplacements: [],
  // Deepgram: словарь терминов (keyterm, платная добавка к минуте). null — встроенный
  // (vocabulary.js; уходит, только когда язык задан как русский); массив — ровно он при любом
  // заданном языке, [] — не слать. При языке 'auto' словарь не уходит вовсе: с автоопределением
  // Deepgram с ним молча теряет минуты записи.
  deepgramKeyterms: null,
};

// Ключи настроек, которых больше нет: вычищаются из файла, чтобы не лежали мёртвым грузом и не
// выглядели работающими. geminiKey здесь нет намеренно: это секрет, который ввёл пользователь, —
// молча его не стираем, хотя саммари убрано.
const REMOVED_KEYS = [
  'autoLang', 'assemblyAutoLang', 'assemblyExtraReplacements',
  'numerals', 'summaryEnabled', 'summaryModel', 'renameDriveSource', 'shortcutOffered',
];

// Приводит сохранённый конфиг старой схемы к текущей. Каждая миграция узнаёт старую форму по
// ключам, которых в новой схеме нет, поэтому на конфиге новой схемы ничего не делает.
function migrate(saved) {
  const cfg = { ...saved };

  // 2.0: язык — одна настройка lang вместо autoLang + lang + assemblyAutoLang. Сохраняем то, как
  // запись уходила из меню у текущего провайдера: «авто» у Deepgram было автоопределением, у
  // AssemblyAI — русским, пока отдельно не включён assemblyAutoLang. Иначе после обновления
  // транскрипты молча начали бы выходить на другом языке.
  // lang: 'auto' бывает только в новой схеме — значит, его вписали руками, это не трогаем.
  if (('autoLang' in cfg || 'assemblyAutoLang' in cfg) && cfg.lang !== 'auto') {
    if (cfg.autoLang !== false) {
      cfg.lang = cfg.provider === 'assembly' && cfg.assemblyAutoLang !== true ? 'ru' : 'auto';
    }
  }

  // 2.0: замены AssemblyAI — один список своих правил вместо пары assemblyReplacements
  // (null — встроенные, [] — без замен, список — вместо встроенных) + assemblyExtraReplacements.
  // Свой список «вместо встроенных» становится добавкой к ним: выключить встроенные по отдельности
  // больше нельзя, только все замены разом (false).
  if ('assemblyExtraReplacements' in cfg) {
    const extra = Array.isArray(cfg.assemblyExtraReplacements) ? cfg.assemblyExtraReplacements : [];
    const main = cfg.assemblyReplacements;
    if (main === false) { /* значение новой схемы, вписано руками — оставляем */ }
    else if (!Array.isArray(main)) cfg.assemblyReplacements = extra;
    else if (main.length === 0 && extra.length === 0) cfg.assemblyReplacements = false;
    else cfg.assemblyReplacements = [...main, ...extra];
  }

  for (const key of REMOVED_KEYS) delete cfg[key];
  if (!cfg.geminiKey) delete cfg.geminiKey; // пустой ключ — не секрет
  return cfg;
}

export function loadConfig() {
  let raw;
  try {
    raw = readFileSync(CONFIG_PATH, 'utf-8');
  } catch (e) {
    return { ...DEFAULTS };
  }

  try {
    const saved = JSON.parse(raw);
    // Не объект (null, массив, число) — не конфиг: дефолты, файл не трогаем.
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return { ...DEFAULTS };
    const migrated = migrate(saved);
    const cfg = { ...DEFAULTS, ...migrated };
    // Миграцию записываем сразу. Запуск без меню конфиг не сохраняет, и ключи старой схемы иначе
    // оставались бы в файле: на каждом чтении они перебивали бы то, что человек правит руками по
    // новой схеме. Не записалось (нет прав) — работаем с тем, что получилось в памяти.
    if (JSON.stringify(migrated) !== JSON.stringify(saved)) {
      try { saveConfig(cfg); } catch { /* миграция повторится при следующем чтении */ }
    }
    return cfg;
  } catch {
    const bak = `${CONFIG_PATH}.bak`;
    try { copyFileSync(CONFIG_PATH, bak); } catch {}
    console.error(`Конфиг повреждён, использую дефолты; бэкап: ${bak}`);
    return { ...DEFAULTS };
  }
}

export function saveConfig(cfg) {
  let tmpPath = '';
  try {
    mkdirSync(CONFIG_DIR, { recursive: true });
    tmpPath = join(CONFIG_DIR, `.config.${process.pid}.${Date.now()}.tmp`);
    writeFileSync(tmpPath, JSON.stringify(cfg, null, 2), { encoding: 'utf-8', mode: 0o600 });
    renameSync(tmpPath, CONFIG_PATH);
  } catch (e) {
    if (tmpPath) {
      try { rmSync(tmpPath, { force: true }); } catch {}
    }
    if (e.code === 'EACCES') {
      const dir = e.path ? dirname(e.path) : CONFIG_DIR;
      const cmd = `sudo chown $(whoami) "${dir}"`;
      throw new Error(
        `Нет прав на запись в ${dir}\n\n` +
        `  Выполните в терминале:\n\n` +
        `  >>> ${cmd}\n`
      );
    }
    throw e;
  }
}
