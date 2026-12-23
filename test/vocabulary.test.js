import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ASSEMBLY_KEYTERMS, ASSEMBLY_KEYTERMS_LIMIT, ASSEMBLY_KEYTERM_MAX_WORDS, ASSEMBLY_REPLACEMENTS,
  ASSEMBLY_SPEECH_MODELS, DEEPGRAM_KEYTERMS, applyReplacements, compileReplacements, deepgramKeyterms, limitKeyterms,
} from '../vocabulary.js';

const RULES = compileReplacements(ASSEMBLY_REPLACEMENTS);
const fix = (text) => applyReplacements(text, RULES);

test('словарь по умолчанию: stt-3-7 с запасной universal-2, термины в лимитах AssemblyAI', () => {
  assert.deepEqual(ASSEMBLY_SPEECH_MODELS, ['assemblyai-stt-3-7', 'universal-2']);
  assert.equal(ASSEMBLY_KEYTERMS_LIMIT, 200);
  assert.equal(ASSEMBLY_KEYTERM_MAX_WORDS, 6);
  assert.ok(ASSEMBLY_KEYTERMS.length > 0 && ASSEMBLY_KEYTERMS.length <= 200);
  // Уже в пределах лимитов и без повторов: limitKeyterms ничего не выбрасывает.
  assert.deepEqual(limitKeyterms(ASSEMBLY_KEYTERMS), ASSEMBLY_KEYTERMS);
  assert.ok(ASSEMBLY_KEYTERMS.includes('Offer Studio'));
});

test('limitKeyterms: длинные, пустые и повторы выпадают, список режется до 200', () => {
  assert.deepEqual(
    limitKeyterms([' собес ', 'собес', '', '   ', 42, null, 'раз два три четыре пять шесть', 'раз два три четыре пять шесть семь']),
    ['собес', 'раз два три четыре пять шесть'],
  );
  const many = Array.from({ length: 250 }, (_, i) => `term${i}`);
  const limited = limitKeyterms(many);
  assert.equal(limited.length, 200);
  assert.equal(limited.at(-1), 'term199');
  assert.deepEqual(limitKeyterms('собес'), []);
  assert.deepEqual(limitKeyterms(undefined), []);
});

test('замены: Offer Studio — одна или две «ф»; через дефис с падежами, через пробел только «студио»', () => {
  assert.deepEqual(fix('Это офер-студио, а в офер-студии тесно.'), { text: 'Это Offer Studio, а в Offer Studio тесно.', count: 2 });
  assert.deepEqual(fix('Оффер студио работает, в оффер-студию зайди, оффер-студией горжусь'),
    { text: 'Offer Studio работает, в Offer Studio зайди, Offer Studio горжусь', count: 3 });
  // Через пробел со склонением — обычная речь: оффер от студии.
  for (const text of ['получил оффер студии Wargaming', 'сделали оффер студию', 'доволен офер студией']) {
    assert.deepEqual(fix(text), { text, count: 0 }, text);
  }
});

test('замены: Хормози, LinkedIn (и «линкдин»), Q&A', () => {
  assert.deepEqual(fix('книга хармози и хармази'), { text: 'книга Хормози и Хормози', count: 2 });
  assert.deepEqual(fix('в линкедыне, линкедыном, линкдин и линкдине'), { text: 'в LinkedIn, LinkedIn, LinkedIn и LinkedIn', count: 4 });
  assert.deepEqual(fix('Потом куа. Куа будет в четверг'), { text: 'Потом Q&A. Q&A будет в четверг', count: 2 });
});

test('замены: Claude во всех падежах, «клод код» — Claude Code', () => {
  assert.deepEqual(fix('Клод, клода, клоду, клодом и в клоде.'), { text: 'Claude, Claude, Claude, Claude и в Claude.', count: 5 });
  assert.deepEqual(fix('Поставь клод код, в клод-коде проще.'), { text: 'Поставь Claude Code, в Claude Code проще.', count: 2 });
  // Склоняются обе части: «Claude Кода» не получается.
  assert.deepEqual(fix('Нет Клода Кода, к клоду коду, с клодом кодом, в клоде коде'),
    { text: 'Нет Claude Code, к Claude Code, с Claude Code, в Claude Code', count: 4 });
});

test('замены: слова с тем же началом не трогаются', () => {
  for (const text of ['Клодина пришла', 'оферта подписана', 'это офер, а не студия', 'линкедынщик?', 'Куала-Лумпур', 'кодекс', 'клод-шмод']) {
    assert.deepEqual(fix(text), { text, count: 0 }, text);
  }
  // Уже правильное написание совпадает с шаблоном, но заменой не считается.
  assert.deepEqual(fix('Хормози'), { text: 'Хормози', count: 0 });
});

test('замены: заглавная в начале предложения переходит на замену со строчной', () => {
  const rules = compileReplacements([{ from: 'вайбкодинг', to: 'вайб-кодинг' }]);
  assert.deepEqual(applyReplacements('Вайбкодинг — это вайбкодинг.', rules), { text: 'Вайб-кодинг — это вайб-кодинг.', count: 2 });
  // Имя собственное остаётся с заглавной и посреди предложения.
  assert.equal(fix('а потом хармози сказал').text, 'а потом Хормози сказал');
});

test('compileReplacements: неверное правило — ошибка с его шаблоном, не массив — без замен', () => {
  assert.throws(() => compileReplacements([{ from: 'клод(', to: 'Claude' }]), /Замена «клод\(»: неверное регулярное выражение/);
  assert.throws(() => compileReplacements([{ from: 'клод' }]), /Замена «клод»: нужна строка to/);
  assert.throws(() => compileReplacements([{ to: 'Claude' }]), /Замена №1 \(\{"to":"Claude"\}\): нужна строка from/);
  assert.throws(() => compileReplacements([null]), /Замена №1/);
  assert.deepEqual(compileReplacements(undefined), []);
  assert.deepEqual(compileReplacements({ from: 'клод', to: 'Claude' }), []);
  assert.deepEqual(applyReplacements('клод', []), { text: 'клод', count: 0 });
});

test('compileReplacements: шаблон, совпадающий с пустой строкой, отклоняется', () => {
  for (const from of ['а?', 'x*', '(?:)', 'клод|']) {
    assert.throws(() => compileReplacements([{ from, to: 'X' }]), /шаблон совпадает с пустой строкой/, from);
  }
});

test('applyReplacements: совпадение нулевой длины не заменяется', () => {
  // (?=\s) проходит проверку компиляции, но между двумя пробелами совпадает с пустотой.
  const rules = compileReplacements([{ from: '(?=\\s)', to: 'X' }]);
  assert.deepEqual(applyReplacements('a  b', rules), { text: 'a  b', count: 0 });
});

// ─── Словарь Deepgram ───────────────────────────────────────────────────────

test('deepgramKeyterms: встроенный словарь — только для явно заданного русского', () => {
  assert.deepEqual(deepgramKeyterms(undefined, 'ru'), DEEPGRAM_KEYTERMS);
  assert.deepEqual(deepgramKeyterms(null, 'ru-RU'), DEEPGRAM_KEYTERMS);
  assert.deepEqual(deepgramKeyterms('мусор', 'RU'), DEEPGRAM_KEYTERMS);
  assert.deepEqual(deepgramKeyterms(undefined, 'en'), []);
  assert.deepEqual(deepgramKeyterms(undefined, 'multi'), []);
  assert.deepEqual(deepgramKeyterms(undefined, ''), []);
  assert.deepEqual(deepgramKeyterms(undefined, undefined), []);
});

// Замер 23.12.2026: при автоопределении языка Deepgram со словарём молча потерял 9 минут обычной
// русской речи из 45 (три запроса из трёх, на opus и на исходной дорожке; со списком из 18 терминов —
// те же минуты прорежены). С явным language=ru тот же словарь на той же записи потерь не дал.
// Поэтому при «авто» словарь не уходит вовсе — ни встроенный, ни свой.
test('deepgramKeyterms: при автоопределении языка словаря нет — ни встроенного, ни своего', () => {
  assert.deepEqual(deepgramKeyterms(undefined, 'auto'), []);
  assert.deepEqual(deepgramKeyterms(null, 'AUTO'), []);
  assert.deepEqual(deepgramKeyterms(['Свой термин'], 'auto'), []);
  assert.deepEqual(deepgramKeyterms(['Свой термин'], 'Auto'), []);
});

test('deepgramKeyterms: свой список — ровно он при любом заданном языке: без пустых, повторов и не-строк', () => {
  assert.deepEqual(deepgramKeyterms([' Свой термин ', 'Свой термин', '', '  ', 7, null, 'Q&A'], 'en'), ['Свой термин', 'Q&A']);
  assert.deepEqual(deepgramKeyterms(['Свой'], 'ru'), ['Свой']);
  assert.deepEqual(deepgramKeyterms([], 'ru'), []);
});

// Лимит Deepgram — 500 токенов на запрос, и считает он их токенизатором языка записи: в русской
// записи дороги латинские буквы, в английской и прочих — кириллические. Оценки — калибровка
// 23.12.2026 (сколько букв Deepgram принимал сверх списка, nova-3): токенов на букву латиницы и
// кириллицы. Точного счётчика нет, поэтому держим запас 20 %: тест ловит разросшийся список, а не
// заменяет проверку живым запросом: не поместившийся список Deepgram отклоняет сразу, до распознавания.
const TOKENS_PER_LETTER = {
  ru: { latin: 0.67, cyrillic: 0.57 },
  en: { latin: 0.40, cyrillic: 2.3 },
  'другие языки на латинице (худший — pl)': { latin: 0.60, cyrillic: 2.7 },
  multi: { latin: 0.84, cyrillic: 1.2 },
};

test('словарь Deepgram: помещается в лимит 500 токенов на любом языке записи с запасом', () => {
  const text = DEEPGRAM_KEYTERMS.join('');
  const latin = text.replace(/[^A-Za-z0-9]/g, '').length;
  const cyrillic = text.replace(/[^а-яёА-ЯЁ]/g, '').length;
  for (const [lang, cost] of Object.entries(TOKENS_PER_LETTER)) {
    const tokens = latin * cost.latin + cyrillic * cost.cyrillic;
    assert.ok(tokens <= 400, `${lang}: около ${Math.round(tokens)} токенов из 500 — список разросся, проверьте живым запросом`);
  }
});

// Замер 23.12.2026 (клипы с упоминаниями терминов из 11 записей, language=ru): чем длиннее список,
// тем слабее подсказка. «Claude» — самый частый термин записей — верно в 5 упоминаниях из 27 без
// словаря, в 15–16 со списком из 2–4 терминов, в 11–13 со списком из 6–14 и в 10 со списком из
// 18–50. Поэтому список короткий, и место в нём — только у частого термина, который Deepgram без
// подсказки теряет или искажает и который подсказка на замере исправила.
test('словарь Deepgram: короткий список без повторов и без кириллических двойников', () => {
  assert.equal(new Set(DEEPGRAM_KEYTERMS).size, DEEPGRAM_KEYTERMS.length);
  assert.deepEqual(deepgramKeyterms(DEEPGRAM_KEYTERMS, 'ru'), DEEPGRAM_KEYTERMS); // уже чистый
  assert.ok(DEEPGRAM_KEYTERMS.length >= 8 && DEEPGRAM_KEYTERMS.length <= 14,
    'длинный список ослабляет каждый термин (замер 23.12.2026): добавляя новый, уберите менее нужный');
  for (const term of ['Claude Code', 'Claude', 'LinkedIn', 'Offer Studio', 'Grow Global', 'стратсессия', 'буллеты', 'аутрич']) {
    assert.ok(DEEPGRAM_KEYTERMS.includes(term), term);
  }
  // «Клод» и «Кодекс» у AssemblyAI — подсказки, которые потом правят замены; у Deepgram замен нет,
  // и такая подсказка закрепила бы кириллическое написание.
  assert.ok(!DEEPGRAM_KEYTERMS.includes('Клод'));
  assert.ok(!DEEPGRAM_KEYTERMS.includes('Кодекс'));
});

// В 2.1.0 список был копией части словаря оркестратора — 50 терминов. По архиву расшифровок
// (3,7 млн слов) именно эти названия звучат от нуля до четырёх раз; место в коротком списке они не окупают.
test('словарь Deepgram: редких названий из списка 2.1.0 в нём нет', () => {
  for (const term of ['Cline', 'Roo Code', 'Kilo Code', 'T3 Code', 'Caveman', 'Context7', 'Superpowers', 'Backlog.md', 'Mentor Review', 'Roadmap & Tasks', 'High-Skilled Migrant']) {
    assert.ok(!DEEPGRAM_KEYTERMS.includes(term), term);
  }
});
