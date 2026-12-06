import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  ASSEMBLY_KEYTERMS, ASSEMBLY_KEYTERMS_LIMIT, ASSEMBLY_KEYTERM_MAX_WORDS, ASSEMBLY_REPLACEMENTS,
  ASSEMBLY_SPEECH_MODELS, applyReplacements, compileReplacements, limitKeyterms,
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
