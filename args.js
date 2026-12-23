// args.js — разбор командной строки. Чистый модуль: ни зависимостей, ни ввода-вывода.
//
// `transcribe <файл|ссылка>... [флаги]` запускает транскрипцию без меню, и вызывают его не только
// люди, но и скрипты. Поэтому опечатка во флаге и флаг без значения здесь ошибка, а не молчаливый
// пропуск: иначе транскрипт выходит не с теми настройками, и никто об этом не узнаёт.

// Флаги. `value` — за флагом идёт значение (здесь его подпись для справки); `negatable` — у флага
// есть пара `--no-<имя>`; `help` — строка справки. Справка собирается из этого же списка, поэтому
// флаг нельзя добавить и забыть описать. `hidden` — служебные, в справке их нет.
export const FLAGS = [
  { key: 'provider', long: 'provider', short: 'p', value: 'имя', help: 'провайдер: deepgram или assembly' },
  { key: 'lang', long: 'lang', short: 'l', value: 'код', help: 'язык записи: ru, en, … или auto — определить' },
  { key: 'speakers', long: 'speakers', short: 's', negatable: true, help: 'разделять спикеров (без них — сплошной текст)' },
  { key: 'merge', long: 'merge', negatable: true, help: 'склеивать подряд идущие реплики одного спикера' },
  { key: 'speakersExpected', long: 'speakers-expected', short: 'n', value: 'N', help: 'сколько спикеров в записи (только AssemblyAI)' },
  { key: 'rename', long: 'rename', short: 'r', help: 'после транскрипции спросить имена спикеров' },
  { key: 'summary', long: 'summary', negatable: true, help: 'краткое содержание (нужен ключ Gemini в Настройках)' },
  { key: 'model', long: 'model', value: 'id', help: 'модель: у Deepgram одна, у AssemblyAI — список через запятую' },
  { key: 'outputDir', long: 'output-dir', short: 'o', value: 'папка', help: 'куда сохранить (иначе рядом с файлом, для ссылки — текущая папка)' },
  { key: 'name', long: 'name', value: 'имя', help: 'имя файла и заголовок (для одного источника)' },
  { key: 'quiet', long: 'quiet', short: 'q', help: 'без оформления: в stdout только путь к готовому файлу' },
  { key: 'apiKey', long: 'api-key', value: 'ключ', help: 'ключ Deepgram (иначе из Настроек или DEEPGRAM_API_KEY)' },
  { key: 'assemblyKey', long: 'assembly-key', value: 'ключ', help: 'ключ AssemblyAI (иначе из Настроек или ASSEMBLYAI_API_KEY)' },
  { key: 'help', long: 'help', short: 'h', help: 'эта справка' },
  { key: 'version', long: 'version', short: 'v', help: 'версия' },
  { key: 'installShortcut', long: 'install-shortcut', hidden: true },
  { key: 'removeShortcut', long: 'remove-shortcut', hidden: true },
  { key: 'upgrade', long: 'upgrade', hidden: true },
];

// Флаги-команды: источник им не нужен. Порядок — приоритет: справка важнее запуска.
const COMMANDS = [
  ['help', 'help'], ['version', 'version'], ['installShortcut', 'install-shortcut'],
  ['removeShortcut', 'remove-shortcut'], ['upgrade', 'upgrade'],
];

const PROVIDERS = { deepgram: 'deepgram', dg: 'deepgram', assembly: 'assembly', assemblyai: 'assembly', aai: 'assembly' };

const byLong = new Map(FLAGS.map(f => [f.long, f]));
const byShort = new Map(FLAGS.filter(f => f.short).map(f => [f.short, f]));

// Проверка значения флага: { value } или { error }. `shown` — флаг, как его набрал пользователь.
function checkValue(key, raw, shown) {
  const value = raw.trim();
  if (key === 'provider') {
    const provider = PROVIDERS[value.toLowerCase()];
    return provider ? { value: provider } : { error: `Провайдер «${value}» не поддерживается: ${shown} deepgram или ${shown} assembly` };
  }
  if (key === 'speakersExpected') {
    return /^\d+$/.test(value)
      ? { value: Number(value) }
      : { error: `Флагу ${shown} нужно целое число спикеров (0 — определить автоматически), а не «${value}»` };
  }
  if (key === 'lang' && /^auto$/i.test(value)) return { value: 'auto' };
  return { value };
}

/**
 * Разбирает параметры командной строки (без `node` и пути к скрипту).
 *
 * @param {string[]} argv
 * @returns {{command:'menu'|'run'|'help'|'version'|'upgrade'|'install-shortcut'|'remove-shortcut',
 *            sources:string[], flags:object, errors:string[]}}
 *   `flags` — только заданные флаги, ключи из FLAGS; `errors` не пуст — запускать нельзя.
 */
export function parseArgs(argv = []) {
  const flags = {};
  const sources = [];
  const errors = [];

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') { sources.push(...argv.slice(i + 1)); break; }
    if (!token.startsWith('-') || token === '-') { sources.push(token); continue; }

    const eq = token.indexOf('=');
    const shown = eq === -1 ? token : token.slice(0, eq);
    const inline = eq === -1 ? undefined : token.slice(eq + 1);

    let spec;
    let negated = false;
    if (shown.startsWith('--')) {
      spec = byLong.get(shown.slice(2));
      if (!spec && shown.startsWith('--no-') && byLong.get(shown.slice(5))?.negatable) {
        spec = byLong.get(shown.slice(5));
        negated = true;
      }
    } else {
      spec = byShort.get(shown.slice(1));
    }
    if (!spec) { errors.push(`Неизвестный флаг: ${shown}`); continue; }

    if (!spec.value) {
      if (inline !== undefined) errors.push(`Флаг ${shown} не принимает значение`);
      else flags[spec.key] = !negated;
      continue;
    }

    let value = inline;
    if (value === undefined) {
      const next = argv[i + 1];
      // Следующий флаг значением не считается: `-o -s` — забытая папка, а не папка «-s».
      if (next !== undefined && !next.startsWith('-')) { value = next; i++; }
    }
    if (value === undefined) { errors.push(`Флагу ${shown} нужно значение`); continue; }
    // Пустое значение (`-o "$OUT"` с пустой переменной) — как будто флага нет: так было всегда,
    // и скрипты на это опираются.
    if (!value.trim()) continue;
    const checked = checkValue(spec.key, value, shown);
    if (checked.error) errors.push(checked.error);
    else flags[spec.key] = checked.value;
  }

  // Команда `upgrade` — слово без дефиса.
  if (sources.length === 1 && sources[0] === 'upgrade') { flags.upgrade = true; sources.length = 0; }

  const command = COMMANDS.find(([key]) => flags[key])?.[1] || (sources.length ? 'run' : 'menu');
  if (command === 'menu' && Object.keys(flags).length) {
    errors.push('Укажите файл или ссылку: без источника флаги не работают. Меню — transcribe без параметров.');
  }
  if (flags.rename && flags.speakers === false) {
    errors.push('--rename спрашивает имена спикеров и с --no-speakers не сочетается');
  }
  if (flags.name && sources.length > 1) {
    errors.push(`--name задаёт имя одному транскрипту, а источников ${sources.length}`);
  }
  return { command, sources, flags, errors };
}

/**
 * Текст справки (`transcribe --help`). Список флагов — из FLAGS.
 */
export function helpText() {
  const rows = FLAGS.filter(f => !f.hidden).map(f => {
    const long = f.negatable ? `--${f.long}, --no-${f.long}` : `--${f.long}`;
    return [`${f.short ? `-${f.short}, ` : '    '}${long}${f.value ? ` <${f.value}>` : ''}`, f.help];
  });
  const width = Math.max(...rows.map(([head]) => head.length)) + 2;
  return [
    'transcribe — транскрипция аудио и видео через Deepgram или AssemblyAI',
    '',
    'Запуск:',
    '  transcribe                            интерактивное меню',
    '  transcribe <файл|ссылка>... [флаги]   без меню; несколько источников — по очереди',
    '  transcribe upgrade                    обновить до последней версии',
    '',
    'Флаги (не задан — берётся значение из Настроек):',
    ...rows.map(([head, help]) => `  ${head.padEnd(width)}${help}`),
    '',
    'Примеры:',
    '  transcribe созвон.mp4',
    '  transcribe созвон.mp4 -p assembly -n 2 --rename',
    '  transcribe https://youtu.be/… -l en --no-speakers -o ~/transcripts',
    '  transcribe *.m4a -q > готово.txt',
    '',
    'Код выхода: 0 — готово, 1 — хотя бы один источник не обработан, 2 — ошибка в параметрах.',
  ].join('\n');
}
