import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  optionsFromConfig, quickModeMerge, quickModeLanguage, assemblyOptionsFromConfig, languageLabel,
} from '../app.js';

// Опции перед запуском больше не спрашиваются — runTranscription получает их
// из конфига через optionsFromConfig. Семантика: отсутствие ключа = вкл
// (только явный false выключает), язык по умолчанию ru.

test('optionsFromConfig: пустой конфиг → все опции включены, язык ru', () => {
  assert.deepEqual(optionsFromConfig({}), {
    speakers: true,
    merge: true,
    numerals: true,
    autoLang: true,
    lang: 'ru',
  });
});

test('optionsFromConfig: явный false выключает каждую опцию', () => {
  const opts = optionsFromConfig({
    speakers: false,
    mergeUtterances: false,
    numerals: false,
    autoLang: false,
  });
  assert.equal(opts.speakers, false);
  assert.equal(opts.merge, false);
  assert.equal(opts.numerals, false);
  assert.equal(opts.autoLang, false);
});

test('optionsFromConfig: язык берётся из конфига при выключенном авто', () => {
  const opts = optionsFromConfig({ autoLang: false, lang: 'en' });
  assert.equal(opts.autoLang, false);
  assert.equal(opts.lang, 'en');
});

test('optionsFromConfig: не-boolean мусор не выключает опции (truthy ≠ false)', () => {
  const opts = optionsFromConfig({ speakers: 1, mergeUtterances: 'yes' });
  assert.equal(opts.speakers, true);
  assert.equal(opts.merge, true);
});

// Быстрый режим: склейка из конфига, но --no-merge ее выключает при любом конфиге.

test('quickModeMerge: без флага склейка берётся из конфига', () => {
  assert.equal(quickModeMerge(['voice.oga'], {}), true);
  assert.equal(quickModeMerge(['voice.oga'], { mergeUtterances: false }), false);
});

test('quickModeMerge: --no-merge выключает склейку, даже если она включена в конфиге', () => {
  assert.equal(quickModeMerge(['voice.oga', '-s', '--no-merge'], {}), false);
  assert.equal(quickModeMerge(['voice.oga', '--no-merge'], { mergeUtterances: true }), false);
});

test('quickModeLanguage: -l явный у всех; без флага AssemblyAI при авто не берёт устаревший cfg.lang', () => {
  const stale = { provider: 'assembly', autoLang: true, lang: 'en' };
  assert.deepEqual(quickModeLanguage(['rec.mp3'], stale), { lang: 'en', autoLang: true }); // runTranscription → ru
  assert.deepEqual(quickModeLanguage(['rec.mp3', '-l', 'de'], stale), { lang: 'de', autoLang: false });
  assert.deepEqual(quickModeLanguage(['rec.mp3', '--lang', 'de'], stale), { lang: 'de', autoLang: false });
  assert.deepEqual(quickModeLanguage(['rec.mp3'], { ...stale, autoLang: false }), { lang: 'en', autoLang: false });
  // Deepgram — как раньше: язык из конфига, явный.
  assert.deepEqual(quickModeLanguage(['rec.mp3'], { autoLang: true, lang: 'en' }), { lang: 'en', autoLang: false });
  assert.deepEqual(quickModeLanguage(['rec.mp3'], {}), { lang: 'ru', autoLang: false });
});

test('assemblyOptionsFromConfig: пустой конфиг и null — встроенный словарь, язык явный', () => {
  const empty = {
    speechModels: undefined, keyterms: undefined, replacements: undefined, extraReplacements: [], assemblyAutoLang: false,
  };
  assert.deepEqual(assemblyOptionsFromConfig({}), empty);
  // null в конфиге (так его пишет DEFAULTS) — тоже встроенный словарь.
  assert.deepEqual(assemblyOptionsFromConfig({
    assemblySpeechModels: null, assemblyKeyterms: null, assemblyReplacements: null, assemblyExtraReplacements: null,
  }), empty);
});

test('assemblyOptionsFromConfig: массивы из конфига идут как есть, [] — не слать / без замен', () => {
  const own = { from: 'вайбкодинг', to: 'вайб-кодинг' };
  const o = assemblyOptionsFromConfig({
    assemblySpeechModels: [], assemblyKeyterms: ['собес'], assemblyReplacements: [], assemblyAutoLang: true,
  });
  assert.deepEqual(o.speechModels, []);
  assert.deepEqual(o.keyterms, ['собес']);
  assert.deepEqual(o.replacements, []);
  assert.equal(o.assemblyAutoLang, true);
  // Свой список замен вместо встроенного; дополнительные — отдельно, движок добавит их к итогу.
  const custom = assemblyOptionsFromConfig({ assemblyReplacements: [own], assemblyExtraReplacements: [own] });
  assert.deepEqual(custom.replacements, [own]);
  assert.deepEqual(custom.extraReplacements, [own]);
  // Мусор вместо массива/boolean — встроенный словарь и явный язык.
  const junk = assemblyOptionsFromConfig({ assemblySpeechModels: 'universal-2', assemblyKeyterms: 5, assemblyReplacements: true, assemblyAutoLang: 'yes' });
  assert.equal(junk.speechModels, undefined);
  assert.equal(junk.keyterms, undefined);
  assert.equal(junk.replacements, undefined);
  assert.equal(junk.assemblyAutoLang, false);
});

test('assemblyOptionsFromConfig: неверное правило — isConfigError с шаблоном правила', () => {
  assert.throws(
    () => assemblyOptionsFromConfig({ assemblyExtraReplacements: [{ from: 'клод' }] }),
    e => e.isConfigError === true && /Замена «клод»: нужна строка to/.test(e.message),
  );
  assert.throws(
    () => assemblyOptionsFromConfig({ assemblyReplacements: [{ from: '(', to: 'x' }] }),
    e => e.isConfigError === true && /неверное регулярное выражение/.test(e.message),
  );
});

test('languageLabel: авто в UI у AssemblyAI без assemblyAutoLang — русский, с подсказкой', () => {
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'assembly', assemblyAutoLang: false }), 'ru (у AssemblyAI авто выкл., см. README)');
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'assembly', assemblyAutoLang: true }), 'авто');
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'deepgram' }), 'авто');
  assert.equal(languageLabel({ autoLang: false, lang: 'en', provider: 'assembly' }), 'en');
  assert.equal(languageLabel({ autoLang: false, lang: '' }), 'ru');
});
