// Словари по умолчанию. AssemblyAI: какими моделями распознавать, какие термины подсказать модели
// и какие систематические написания поправить после распознавания — значения по умолчанию для
// CLI и engine.js; в CLI модели и термины переопределяет конфиг (assemblySpeechModels,
// assemblyKeyterms), а свои замены добавляются к встроенным (assemblyReplacements).
// Deepgram: термины для keyterm (DEEPGRAM_KEYTERMS, в конфиге — deepgramKeyterms) — в конце файла.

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

// ─── Deepgram ───────────────────────────────────────────────────────────────

// Словарь Deepgram (параметр keyterm, только nova-3; доплата по прайсу 23.12.2026 — $0.0013 за
// минуту к $0.0043). Без подсказки Deepgram незнакомое слово чаще всего просто пропускает:
// «с [Claude] общался», «любую [LLM] можешь юзать», а «стратсессия» пишет как «страцессия».
//
// Замер 23.12.2026 на трёх созвонах (85 минут, nova-3, автоопределение языка): словарь вернул или
// исправил 17 терминов (Claude, LLM, GitHub, Fireside, GG Search, Offer Studio, мастер-резюме,
// буллеты, стратсессия) и ни одного не испортил; числа те же, метки спикеров совпали у 99,7–100 %
// слов. Остальной текст
// разошёлся на 0,2–0,6 % слов при 0,09 % между двумя одинаковыми запросами — это мелкие слова в обе
// стороны. Не помог: «кодекс» остался кириллицей, пропущенное «аутрич» не вернулось.
//
// Почему список не копия словаря AssemblyAI:
//  - Лимит — 500 токенов на запрос, и считает их токенизатор языка записи (при автоопределении —
//    определённого языка). В русской записи дороги латинские буквы (~0,67 токена на букву), в
//    английской и почти любой другой — кириллические (2,3–2,7 на букву). Словарь AssemblyAI
//    (98 терминов) Deepgram отклоняет. Поэтому здесь названия латиницей и только те русские слова,
//    по которым есть замер (плюс «Хормози» — см. ниже). Список принят с запасом для ru, en, de, es, it, fr, pl, uk, pt, nl, tr
//    и multi (самый тесный — multi: ~340 токенов).
//  - Обычные русские слова из того словаря («оффер», «собес», «сеньор») Deepgram и так пишет верно.
//  - «Клод» и «Кодекс» у AssemblyAI — подсказки, написание потом выравнивают замены. У Deepgram
//    замен нет: такая подсказка закрепила бы кириллицу.
//
// Меняете список — проверьте живым запросом, что Deepgram принимает его и для language=ru, и для
// language=en (на секунде тишины: непоместившийся список — 400 «Keyterm limit exceeded»); тест в
// test/vocabulary.test.js ловит только грубое разрастание. Имён участников созвонов здесь нет:
// термины попадают в записи об использовании на стороне Deepgram («Хормози» — автор книг, имя
// публичное; на замере оно не встретилось, в архиве Deepgram писал его «Хармози»).
export const DEEPGRAM_KEYTERMS = [
  // Инструменты и модели
  'Claude Code', 'Claude', 'Codex', 'Cursor', 'VS Code', 'Cline', 'Roo Code', 'Kilo Code', 'T3 Code',
  'Antigravity', 'Superpowers', 'Caveman', 'Context7', 'Backlog.md', 'AGENTS.md', 'CLAUDE.md', 'README',
  'MCP', 'CLI', 'LLM', 'RTK', 'Fable', 'Opus',
  // Сервисы и технологии
  'LinkedIn', 'GitHub', 'Google Meet', 'AWS', 'NDA', 'React Native',
  // Grow Global
  'Grow Global', 'Fireside', 'GG Search', 'GG daily', 'Offer Studio', 'Mentor Review', 'Roadmap & Tasks',
  'TMAY', 'Q&A',
  // Поиск работы и переезд
  'Digital Nomad', 'Blue Card', 'High-Skilled Migrant', 'product-market fit', 'product sense',
  'end-to-end', 'dead inside', 'worldwide',
  'Хормози',
  // Русские слова — только с замером: «страцессия» → «стратсессия», «мастер резюме» → через
  // дефис, пропущенные «буллеты» вернулись (и «буллетов» — падеж сохраняется).
  'стратсессия', 'мастер-резюме', 'буллеты',
];

// Термины для запроса Deepgram. Свой список (массив из конфига) — ровно он при любом языке, без
// пустых строк и повторов; иначе встроенный, и только для русского или автоопределения: он собран
// по русским созвонам. Проверки лимита здесь нет — точного счётчика токенов у нас нет; не
// поместившийся список Deepgram отклонит, и запрос повторится без словаря (runTranscription).
export function deepgramKeyterms(keyterms, lang) {
  if (!Array.isArray(keyterms)) return /^(ru|auto$)/i.test(lang || '') ? DEEPGRAM_KEYTERMS : [];
  return [...new Set(keyterms.map(term => (typeof term === 'string' ? term.trim() : '')).filter(Boolean))];
}
