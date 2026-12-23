import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  optionsFromConfig, quickModeOptions, assemblyOptionsFromConfig, languageLabel, speakerVolume, speakerNameChoices,
  dictionaryNote, dictionaryLabel, asksSpeakerCount,
} from '../app.js';
import { parseArgs } from '../args.js';
import { DEEPGRAM_KEYTERMS } from '../vocabulary.js';

// Опции перед запуском не спрашиваются — runTranscription получает их из конфига через
// optionsFromConfig. Семантика: отсутствие ключа = вкл (только явный false выключает),
// язык по умолчанию ru.

test('optionsFromConfig: пустой конфиг → спикеры и склейка включены, язык ru', () => {
  assert.deepEqual(optionsFromConfig({}), { speakers: true, merge: true, lang: 'ru' });
});

test('optionsFromConfig: явный false выключает опцию, язык берётся из конфига', () => {
  assert.deepEqual(
    optionsFromConfig({ speakers: false, mergeUtterances: false, lang: 'auto' }),
    { speakers: false, merge: false, lang: 'auto' },
  );
});

// Конфиг правят и руками: «Auto» вместо «auto» ушло бы провайдеру кодом языка и уронило запрос.
test('optionsFromConfig: auto в любом регистре — автоопределение', () => {
  assert.equal(optionsFromConfig({ lang: 'Auto' }).lang, 'auto');
  assert.equal(optionsFromConfig({ lang: 'AUTO' }).lang, 'auto');
  assert.equal(optionsFromConfig({ lang: 'en-US' }).lang, 'en-US');
});

test('optionsFromConfig: не-boolean мусор не выключает опции (truthy ≠ false)', () => {
  const opts = optionsFromConfig({ speakers: 1, mergeUtterances: 'yes' });
  assert.equal(opts.speakers, true);
  assert.equal(opts.merge, true);
});

// Запуск без меню (`transcribe <файл> [флаги]`): опции из конфига, флаги их перебивают.
// Третий аргумент — окружение: ключи из переменных среды, тест реальное не читает.

const quick = (flags, cfg = {}, env = {}) => quickModeOptions(parseArgs(['rec.mp3', ...flags]).flags, cfg, env);

test('quickModeOptions: без флагов — опции из конфига', () => {
  const o = quick([], { speakers: false, mergeUtterances: false, lang: 'en', apiKey: 'dg' });
  assert.equal(o.provider, 'deepgram');
  assert.equal(o.speakers, false);
  assert.equal(o.merge, false);
  assert.equal(o.lang, 'en');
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

// Язык — одна настройка: из неё он берётся и в меню, и при запуске без меню, у обоих провайдеров.
// Раньше тот же файл уходил в Deepgram с автоопределением из меню и с явным русским без меню.
test('quickModeOptions: язык из настроек у обоих провайдеров, флаг -l важнее', () => {
  assert.equal(quick([]).lang, 'ru');
  assert.equal(quick([], { lang: 'auto' }).lang, 'auto');
  assert.equal(quick([], { provider: 'assembly', lang: 'auto' }).lang, 'auto');
  assert.equal(quick([], { provider: 'assembly', lang: 'en' }).lang, 'en');
  assert.equal(quick(['-l', 'de'], { lang: 'auto' }).lang, 'de');
  assert.equal(quick(['--lang', 'auto'], { lang: 'en' }).lang, 'auto');
  assert.equal(quick(['-p', 'assembly', '-l', 'en'], { lang: 'ru' }).lang, 'en');
});

test('quickModeOptions: -p меняет провайдера на один запуск вместе с его опциями и ключом', () => {
  const o = quick(['-p', 'assembly'], { provider: 'deepgram', apiKey: 'dg', assemblyKey: 'aai', assemblyKeyterms: ['собес'] });
  assert.equal(o.provider, 'assembly');
  assert.equal(o.assemblyKey, 'aai');
  assert.deepEqual(o.keyterms, ['собес']); // опции AssemblyAI из конфига подтянулись
  const back = quick(['-p', 'deepgram'], { provider: 'assembly', apiKey: 'dg', assemblyKey: 'aai' });
  assert.equal(back.provider, 'deepgram');
  assert.equal(back.apiKey, 'dg');
  assert.equal(back.keyterms, undefined);
});

// Словарь у каждого провайдера свой: deepgramKeyterms — для Deepgram, assemblyKeyterms — для AssemblyAI.
// Не массив (null по умолчанию) — undefined, то есть встроенный: обновление пакета приносит новый.
test('quickModeOptions: словарь Deepgram из конфига — массив как есть, иначе встроенный', () => {
  assert.equal(quick([]).keyterms, undefined);
  assert.equal(quick([], { deepgramKeyterms: null }).keyterms, undefined);
  assert.equal(quick([], { deepgramKeyterms: 'мусор' }).keyterms, undefined);
  assert.deepEqual(quick([], { deepgramKeyterms: ['Свой'] }).keyterms, ['Свой']);
  assert.deepEqual(quick([], { deepgramKeyterms: [] }).keyterms, []);
  const cfg = { provider: 'assembly', assemblyKeyterms: ['собес'], deepgramKeyterms: ['Свой'] };
  assert.deepEqual(quick([], cfg).keyterms, ['собес']);
  assert.deepEqual(quick(['-p', 'deepgram'], cfg).keyterms, ['Свой']);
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

test('quickModeOptions: неверное правило замены в конфиге — isConfigError, как в меню', () => {
  assert.throws(
    () => quick(['-p', 'assembly'], { assemblyReplacements: [{ from: 'клод' }] }),
    e => e.isConfigError === true,
  );
});

// Словарь AssemblyAI из конфига. Модели и термины: не массив — встроенные (vocabulary.js), массив —
// ровно он, [] — не слать. Замены — один список: свои правила добавляются к встроенным.

test('assemblyOptionsFromConfig: пустой конфиг — встроенные модели, словарь и замены', () => {
  const builtIn = { speechModels: undefined, keyterms: undefined, replacements: undefined, extraReplacements: [] };
  assert.deepEqual(assemblyOptionsFromConfig({}), builtIn);
  // Так конфиг пишет DEFAULTS.
  assert.deepEqual(assemblyOptionsFromConfig({ assemblySpeechModels: null, assemblyKeyterms: null, assemblyReplacements: [] }), builtIn);
});

test('assemblyOptionsFromConfig: свои замены добавляются к встроенным, false — без замен вовсе', () => {
  const own = { from: 'вайбкодинг', to: 'вайб-кодинг' };
  const added = assemblyOptionsFromConfig({ assemblyReplacements: [own] });
  assert.equal(added.replacements, undefined); // встроенные остаются
  assert.deepEqual(added.extraReplacements, [own]);
  const off = assemblyOptionsFromConfig({ assemblyReplacements: false });
  assert.deepEqual(off.replacements, []);      // встроенных нет
  assert.deepEqual(off.extraReplacements, []);
});

test('assemblyOptionsFromConfig: модели и словарь из конфига идут как есть, [] — не слать, мусор — встроенные', () => {
  const o = assemblyOptionsFromConfig({ assemblySpeechModels: [], assemblyKeyterms: ['собес'] });
  assert.deepEqual(o.speechModels, []);
  assert.deepEqual(o.keyterms, ['собес']);
  const junk = assemblyOptionsFromConfig({ assemblySpeechModels: 'universal-2', assemblyKeyterms: 5, assemblyReplacements: true });
  assert.equal(junk.speechModels, undefined);
  assert.equal(junk.keyterms, undefined);
  assert.equal(junk.replacements, undefined);
  assert.deepEqual(junk.extraReplacements, []);
});

test('assemblyOptionsFromConfig: неверное правило — isConfigError с шаблоном правила', () => {
  assert.throws(
    () => assemblyOptionsFromConfig({ assemblyReplacements: [{ from: 'клод' }] }),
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

// В сводке опций перед запуском язык виден человеку: «авто», а не служебное значение.
test('languageLabel: auto — «авто», код языка — как есть', () => {
  assert.equal(languageLabel('auto'), 'авто');
  assert.equal(languageLabel('en'), 'en');
});

// Словарь Deepgram — платная добавка к минуте: в сводке перед запуском должно быть видно, что он
// уйдёт в запрос, а на экране «Окружение» — какой именно.
test('dictionaryNote: словарь Deepgram виден в сводке ровно тогда, когда он уйдёт в запрос', () => {
  const note = (opts) => dictionaryNote({ provider: 'deepgram', lang: 'ru', ...opts });
  assert.equal(note({}), ` · словарь: ${DEEPGRAM_KEYTERMS.length}`);
  assert.equal(note({ lang: 'auto' }), '');                              // при «авто» словарь не уходит
  assert.equal(note({ lang: 'auto', keyterms: ['Свой'] }), '');
  assert.equal(note({ lang: 'en' }), '');
  assert.equal(note({ lang: 'en', keyterms: ['Свой', 'Ещё', 'Свой'] }), ' · словарь: 2');
  assert.equal(note({ keyterms: [] }), '');
  assert.equal(note({ model: 'nova-2' }), ''); // словарь понимает только nova-3
  assert.equal(note({ provider: 'assembly' }), '');
});

test('dictionaryLabel: встроенный, свой, выключенный и «не для этого языка»', () => {
  assert.equal(dictionaryLabel({}), `встроенный, терминов: ${DEEPGRAM_KEYTERMS.length}`);
  assert.equal(dictionaryLabel({ lang: 'Auto' }), 'нет — при языке «авто» словарь не отправляется, задайте язык записи');
  assert.equal(dictionaryLabel({ lang: 'auto', deepgramKeyterms: ['Свой'] }), 'нет — при языке «авто» словарь не отправляется, задайте язык записи');
  assert.equal(dictionaryLabel({ lang: 'en' }), 'нет — встроенный только для русского');
  assert.equal(dictionaryLabel({ lang: 'en', deepgramKeyterms: ['Свой'] }), 'свой, терминов: 1');
  assert.equal(dictionaryLabel({ lang: 'ru', deepgramKeyterms: [] }), 'выключен — свой список пуст');
  assert.equal(dictionaryLabel({ lang: 'ru', deepgramKeyterms: [7, ''] }), 'выключен — свой список пуст');
  // Выключенный словарь выключен при любом языке: совет «задайте язык» его не вернёт.
  assert.equal(dictionaryLabel({ lang: 'auto', deepgramKeyterms: [] }), 'выключен — свой список пуст');
});

// Вопрос о числе спикеров перед запуском: AssemblyAI размечает спикеров всегда, а Deepgram число
// нужно только при включённом разделении — без него спрашивать не о чем.
test('asksSpeakerCount: AssemblyAI — всегда, Deepgram — только с разделением спикеров', () => {
  assert.equal(asksSpeakerCount({ provider: 'assembly', speakers: false }), true);
  assert.equal(asksSpeakerCount({ provider: 'assembly', speakers: true }), true);
  assert.equal(asksSpeakerCount({ provider: 'deepgram', speakers: true }), true);
  assert.equal(asksSpeakerCount({ provider: 'deepgram', speakers: false }), false);
  assert.equal(asksSpeakerCount({ speakers: true }), true);
  assert.equal(asksSpeakerCount({}), false);
});
