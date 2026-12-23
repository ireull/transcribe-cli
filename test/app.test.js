import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  optionsFromConfig, quickModeOptions, assemblyOptionsFromConfig, languageLabel, speakerVolume, speakerNameChoices,
} from '../app.js';
import { parseArgs } from '../args.js';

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

// Запуск без меню (`transcribe <файл> [флаги]`): опции из конфига, флаги их перебивают.
// Третий аргумент — окружение: ключи из переменных среды, тест реальное не читает.

const quick = (flags, cfg = {}, env = {}) => quickModeOptions(parseArgs(['rec.mp3', ...flags]).flags, cfg, env);
const language = (flags, cfg) => { const { lang, autoLang } = quick(flags, cfg); return { lang, autoLang }; };

test('quickModeOptions: без флагов — опции из конфига', () => {
  const o = quick([], { speakers: false, mergeUtterances: false, numerals: false, apiKey: 'dg' });
  assert.equal(o.provider, 'deepgram');
  assert.equal(o.speakers, false);
  assert.equal(o.merge, false);
  assert.equal(o.numerals, false);
  assert.equal(o.numSpeakers, 0);
  assert.equal(o.apiKey, 'dg');
});

// Вызывающему скрипту нужен один вывод на любой машине, а склейку в конфиге каждый ставит
// под себя — поэтому флаг важнее настройки в обе стороны.
test('quickModeOptions: флаги важнее настроек — склейка, спикеры, число спикеров', () => {
  assert.equal(quick([]).merge, true);
  assert.equal(quick(['-s', '--no-merge'], { mergeUtterances: true }).merge, false);
  assert.equal(quick(['--merge'], { mergeUtterances: false }).merge, true);
  assert.equal(quick(['--no-speakers'], { speakers: true }).speakers, false);
  assert.equal(quick(['-s'], { speakers: false }).speakers, true);
  assert.equal(quick(['-n', '3']).numSpeakers, 3);
});

// Имена дают спикерам: без режима со спикерами вопрос про имена молча не появился бы.
test('quickModeOptions: --rename включает разделение спикеров, даже если оно выключено в настройках', () => {
  assert.equal(quick(['--rename'], { speakers: false }).speakers, true);
  assert.equal(quick(['-r', '-s'], { speakers: false }).speakers, true);
  assert.equal(quick([], { speakers: false }).speakers, false);
});

test('quickModeOptions: -l явный у всех; без флага AssemblyAI при авто не берёт устаревший cfg.lang', () => {
  const stale = { provider: 'assembly', autoLang: true, lang: 'en' };
  assert.deepEqual(language([], stale), { lang: 'en', autoLang: true }); // runTranscription → ru
  assert.deepEqual(language(['-l', 'de'], stale), { lang: 'de', autoLang: false });
  assert.deepEqual(language(['--lang', 'de'], stale), { lang: 'de', autoLang: false });
  assert.deepEqual(language([], { ...stale, autoLang: false }), { lang: 'en', autoLang: false });
  // Deepgram — как раньше: язык из конфига, явный.
  assert.deepEqual(language([], { autoLang: true, lang: 'en' }), { lang: 'en', autoLang: false });
  assert.deepEqual(language([], {}), { lang: 'ru', autoLang: false });
});

// Явный `-l auto` — просьба определить язык: у AssemblyAI она включает и его отдельное
// автоопределение (assemblyAutoLang), иначе запись молча ушла бы на русском.
test('quickModeOptions: -l auto включает автоопределение у обоих провайдеров', () => {
  assert.equal(quick(['-l', 'auto'], { autoLang: false, lang: 'en' }).autoLang, true);
  const aai = quick(['-l', 'auto'], { provider: 'assembly', autoLang: false, assemblyAutoLang: false });
  assert.equal(aai.autoLang, true);
  assert.equal(aai.assemblyAutoLang, true);
});

test('quickModeOptions: -p меняет провайдера на один запуск вместе с его опциями и ключом', () => {
  const o = quick(['-p', 'assembly'], { provider: 'deepgram', apiKey: 'dg', assemblyKey: 'aai', assemblyKeyterms: ['собес'] });
  assert.equal(o.provider, 'assembly');
  assert.equal(o.assemblyKey, 'aai');
  assert.deepEqual(o.keyterms, ['собес']); // опции AssemblyAI из конфига подтянулись
  assert.equal(o.autoLang, true);          // язык — по правилу AssemblyAI, а не Deepgram
  const back = quick(['-p', 'deepgram'], { provider: 'assembly', apiKey: 'dg', assemblyKey: 'aai' });
  assert.equal(back.provider, 'deepgram');
  assert.equal(back.apiKey, 'dg');
  assert.equal(back.keyterms, undefined);
});

test('quickModeOptions: ключ — флаг, затем конфиг, затем переменная среды', () => {
  const env = { DEEPGRAM_API_KEY: 'env-dg', ASSEMBLYAI_API_KEY: 'env-aai' };
  assert.equal(quick([], {}, env).apiKey, 'env-dg');
  assert.equal(quick([], { apiKey: 'cfg' }, env).apiKey, 'cfg');
  assert.equal(quick(['--api-key', 'flag'], { apiKey: 'cfg' }, env).apiKey, 'flag');
  assert.equal(quick(['-p', 'assembly'], {}, env).assemblyKey, 'env-aai');
  assert.equal(quick(['-p', 'assembly'], { assemblyKey: 'cfg' }, env).assemblyKey, 'cfg');
  assert.equal(quick(['-p', 'assembly', '--assembly-key', 'flag'], { assemblyKey: 'cfg' }, env).assemblyKey, 'flag');
  assert.equal(quick([], {}, {}).apiKey, '');
});

test('quickModeOptions: --model — модель Deepgram или список моделей AssemblyAI', () => {
  assert.equal(quick(['--model', 'nova-2']).model, 'nova-2');
  assert.equal(quick([]).model, undefined); // без флага — дефолт runTranscription
  const aai = quick(['-p', 'assembly', '--model', 'assemblyai-stt-3-7, universal-2']);
  assert.deepEqual(aai.speechModels, ['assemblyai-stt-3-7', 'universal-2']);
  assert.equal(aai.model, undefined);
});

test('quickModeOptions: --summary / --no-summary важнее настройки, без ключа Gemini саммари нет', () => {
  const on = { summaryEnabled: true, geminiKey: 'g' };
  assert.equal(typeof quick([], on).summarize, 'function');
  assert.equal(quick(['--no-summary'], on).summarize, undefined);
  assert.equal(typeof quick(['--summary'], { summaryEnabled: false, geminiKey: 'g' }).summarize, 'function');
  assert.equal(quick(['--summary'], { summaryEnabled: false, geminiKey: '' }).summarize, undefined);
});

test('quickModeOptions: неверное правило замены в конфиге — isConfigError, как в меню', () => {
  assert.throws(
    () => quick(['-p', 'assembly'], { assemblyExtraReplacements: [{ from: 'клод' }] }),
    e => e.isConfigError === true,
  );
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

// Объём речи рядом с превью спикера: лишний спикер, которого придумала диаризация, виден по
// нему сразу. Доля меньше процента не должна выглядеть как «0%» — речь у спикера есть.
test('speakerVolume: реплики, слова и доля; меньше процента — «<1%»', () => {
  assert.equal(speakerVolume({ utterances: 5, words: 18, share: 18 / 21 }), 'реплик: 5 · слов: 18 (86%)');
  assert.equal(speakerVolume({ utterances: 2, words: 3, share: 0.004 }), 'реплик: 2 · слов: 3 (<1%)');
  assert.equal(speakerVolume({ utterances: 40, words: 900, share: 1 }), 'реплик: 40 · слов: 900 (100%)');
});

// Одно имя у двух спикеров объединяет их в файле, и разделить обратно уже нельзя — только новой
// платной транскрипцией. Поэтому Enter на вопросе про имя не должен попадать в «объединить»:
// по умолчанию — сохранённое имя, которое ещё никому не дано, а если таких нет — «оставить метку».
test('speakerNameChoices: по умолчанию — свободное сохранённое имя, а не объединение', () => {
  const saved = ['Сергей', 'Вадим'];
  const first = speakerNameChoices('Speaker 1', saved, []);
  assert.equal(first.default, 'Сергей');
  assert.deepEqual(first.choices.map(c => [c.value, c.merges]), [['Сергей', false], ['Вадим', false]]);

  const second = speakerNameChoices('Speaker 2', saved, [{ id: 0, label: 'Сергей' }]);
  assert.equal(second.default, 'Вадим');
  assert.deepEqual(second.choices.map(c => [c.value, c.merges]), [['Сергей', true], ['Вадим', false]]);
  assert.match(second.choices[0].note, /уже Speaker 1: объединить/);
  assert.equal(second.choices[1].note, '');
});

test('speakerNameChoices: свободных имён нет — по умолчанию своя метка, объединение только явным выбором', () => {
  // Оба сохранённых имени заняты, третий спикер: Enter оставляет «Speaker 3».
  const taken = speakerNameChoices('Speaker 3', ['Сергей', 'Вадим'], [{ id: 0, label: 'Сергей' }, { id: 1, label: 'Вадим' }]);
  assert.equal(taken.default, 'Speaker 3');
  assert.ok(taken.choices.every(c => c.merges));

  // Первого спикера оставили без имени: его метка предлагается как «тот же человек», но не по умолчанию.
  const unnamed = speakerNameChoices('Speaker B', ['Вадим'], [{ id: 'A', label: 'Speaker A' }]);
  assert.equal(unnamed.default, 'Вадим');
  assert.deepEqual(unnamed.choices.map(c => c.value), ['Вадим', 'Speaker A']);
  assert.match(unnamed.choices[1].note, /тот же человек: объединить/);
});

test('languageLabel: авто в UI у AssemblyAI без assemblyAutoLang — русский, с подсказкой', () => {
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'assembly', assemblyAutoLang: false }), 'ru (у AssemblyAI авто выкл., см. README)');
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'assembly', assemblyAutoLang: true }), 'авто');
  assert.equal(languageLabel({ autoLang: true, lang: 'en', provider: 'deepgram' }), 'авто');
  assert.equal(languageLabel({ autoLang: false, lang: 'en', provider: 'assembly' }), 'en');
  assert.equal(languageLabel({ autoLang: false, lang: '' }), 'ru');
});
