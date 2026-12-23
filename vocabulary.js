// Словарь AssemblyAI по умолчанию: какими моделями распознавать, какие термины подсказать модели
// и какие систематические написания поправить после распознавания. Это значения по умолчанию для
// CLI и engine.js; в CLI модели и термины переопределяет конфиг (assemblySpeechModels,
// assemblyKeyterms), а свои замены добавляются к встроенным (assemblyReplacements).

// Модели по приоритету (speech_models). Без них AssemblyAI берёт дефолт аккаунта
// [universal-3-5-pro, universal-2]: русского в universal-3-5-pro нет, и русская запись молча
// уходит на старую universal-2 — ошибок примерно вдвое больше, а английскую речь она
// пересказывает по-русски. assemblyai-stt-3-7 русский знает; universal-2 остаётся запасной.
export const ASSEMBLY_SPEECH_MODELS = ['assemblyai-stt-3-7', 'universal-2'];

// Ограничения keyterms_prompt: 1000 фраз у assemblyai-stt-3-7 и 200 у universal-2, фраза — не
// длиннее шести слов. Держим словарь в пределах меньшего: запись может уйти на запасную модель.
export const ASSEMBLY_KEYTERMS_LIMIT = 200;
export const ASSEMBLY_KEYTERM_MAX_WORDS = 6;

// Копия прод-словаря оркестратора (orkestrator-gg/src/keyterms.js, 05.12.2026): слова, которые
// модель без подсказки пишет неверно, — жаргон поиска работы и разработки, названия продуктов
// Grow Global и инструментов. Обычные слова, которые модель и так знает, не добавлять: подсказка
// тянет к себе похожие по звучанию слова. Имён людей здесь нет.
export const ASSEMBLY_KEYTERMS = [
  // Поиск работы и переезд
  'релоцироваться', 'релоцировать', 'релокейт', 'релок', 'собес', 'собеситься', 'собесился',
  'мок-собес',
  'оффер', 'рекрутер', 'вакуха', 'аутрич', 'фоллоуап', 'мастер-резюме', 'буллеты',
  'карьерная история', 'самопрезентация', 'стратсессия', 'ремоут', 'worldwide',
  'B2B-контракт', 'Digital Nomad', 'Blue Card', 'High-Skilled Migrant', 'зэпэшка', 'грейд',
  // Роли и разработка
  'тимлид', 'продакт', 'продакт-оунер', 'продакт-инженер', 'фуллстек', 'бэкенд', 'бэкендер',
  'фронтенд', 'фронтендер', 'девопс', 'сеньор', 'мидл', 'джун', 'скоуп', 'лендос', 'канбан',
  'дашборд', 'кэширует', 'матчит', 'ресерчить', 'воркфлоу', 'майндсет',
  'product-market fit', 'product sense', 'end-to-end', 'dead inside', 'NDA', 'AWS',
  'React Native', 'LinkedIn', 'GitHub',
  // Разговорное
  'варик', 'флудилка', 'нейронка', 'тула', 'тулза', 'скилл', 'слэш-команда', 'онбординг',
  // Grow Global
  'Grow Global', 'Fireside', 'GG Search', 'GG daily', 'Offer Studio', 'Mentor Review',
  'Roadmap & Tasks', 'TMAY',
  // Инструменты и модели
  'Claude', 'Клод', 'Claude Code', 'Codex', 'Кодекс', 'Cursor', 'VS Code', 'Cline', 'Roo Code',
  'Kilo Code', 'RTK', 'Backlog.md', 'Superpowers', 'Caveman', 'Context7', 'AGENTS.md',
  'CLAUDE.md', 'README', 'MCP', 'CLI', 'LLM', 'Antigravity', 'T3 Code', 'Fable', 'Opus',
];

// Приводит словарь к ограничениям AssemblyAI: пустые фразы и фразы длиннее шести слов выпадают,
// повторы схлопываются, список режется до 200 фраз. Не массив — пустой словарь.
export function limitKeyterms(list) {
  if (!Array.isArray(list)) return [];
  const seen = new Set();
  for (const item of list) {
    const term = typeof item === 'string' ? item.trim() : '';
    if (!term || term.split(/\s+/).length > ASSEMBLY_KEYTERM_MAX_WORDS) continue;
    seen.add(term);
    if (seen.size === ASSEMBLY_KEYTERMS_LIMIT) break;
  }
  return [...seen];
}

// Замены после распознавания: написания, которые stt-3-7 выдаёт систематически и которые словарь
// не чинит (замер на шести записях со словарём, 06.12.2026). from — регулярное выражение JS для
// целого слова, регистр не важен; to — как слово должно стоять в тексте. Правила применяются по
// порядку. Окончания перечислены явно: падежи заменяются, производные слова («линкедынщик») — нет.
// «кодекс» сюда не входит: это обычное русское слово. Ограничение: «Клод Моне» тоже станет
// «Claude Моне» — в созвонах, для которых список собран, «клод» всегда означает Claude.
export const ASSEMBLY_REPLACEMENTS = [
  // «офер-студио» ×13, «офер-студии» ×1, одна или две «ф». Через пробел — только несклоняемое
  // «офер студио»: «получил оффер студии Wargaming» — обычная речь, а не название.
  { from: 'оф{1,2}ер(?:-студи(?:о|и|я|ю|ей)| студио)', to: 'Offer Studio' },
  { from: 'х[оа]рм[оа]зи', to: 'Хормози' }, // «хармози» ×8, «хармази» ×1
  { from: 'линк[еи]?д[иы]н(?:а|е|у|ом)?', to: 'LinkedIn' }, // «линкедын», «линкедыне», «линкдин»
  { from: 'куа', to: 'Q&A' }, // «куа» ×3
  // Раньше правила «клод»: иначе получится «Claude код» или «Claude Кода».
  { from: 'клод(?:а|у|ом|е)?[- ]код(?:а|у|ом|е)?', to: 'Claude Code' },
  { from: 'клод(?:а|у|ом|е)?', to: 'Claude' }, // «клод» ×3, «в клоде»
];

// Границы целого слова. \b в JS знает только латиницу, поэтому границы — через \p{L}. Дефис внутри
// слова считается его частью: «клод-шмод» не трогаем по «клод», как и «Клодина».
const WORD_BEFORE = '(?<![\\p{L}\\p{N}_-])';
const WORD_AFTER = '(?![\\p{L}\\p{N}_]|-[\\p{L}\\p{N}])';

// Правила {from, to} → регулярки. Неверное правило — ошибка сразу, до платного распознавания.
// Шаблон, который совпадает с пустой строкой, отклоняется: он «заменял» бы промежутки между словами.
export function compileReplacements(rules = []) {
  if (!Array.isArray(rules)) return [];
  return rules.map((rule, i) => {
    if (typeof rule?.from !== 'string' || !rule.from) {
      throw new Error(`Замена №${i + 1} (${JSON.stringify(rule)}): нужна строка from`);
    }
    if (typeof rule.to !== 'string') throw new Error(`Замена «${rule.from}»: нужна строка to`);
    let re;
    try {
      re = new RegExp(`${WORD_BEFORE}(?:${rule.from})${WORD_AFTER}`, 'giu');
    } catch (e) {
      throw new Error(`Замена «${rule.from}»: неверное регулярное выражение — ${e.message}`);
    }
    if (new RegExp(`^(?:${rule.from})$`, 'iu').test('')) {
      throw new Error(`Замена «${rule.from}»: шаблон совпадает с пустой строкой`);
    }
    return { re, to: rule.to };
  });
}

// Заглавная в начале найденного слова (начало предложения) переходит на замену со строчной.
function keepCapital(found, to) {
  const first = found.match(/\p{L}/u)?.[0];
  return first && first === first.toUpperCase() && first !== first.toLowerCase()
    ? to.charAt(0).toUpperCase() + to.slice(1)
    : to;
}

// Применяет скомпилированные правила к тексту. count — сколько слов на самом деле поменялось:
// «Хормози» по правилу «х[оа]рм[оа]зи» заменой не считается. Совпадение нулевой длины (шаблон из
// одних проверок вроде (?=\s), compileReplacements его не ловит) не заменяется.
export function applyReplacements(text, compiled = []) {
  let count = 0;
  let out = text || '';
  for (const { re, to } of compiled) {
    out = out.replace(re, (found) => {
      if (!found) return found;
      const next = keepCapital(found, to);
      if (next !== found) count++;
      return next;
    });
  }
  return { text: out, count };
}
