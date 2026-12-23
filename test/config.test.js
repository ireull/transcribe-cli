import { test } from 'node:test';
import assert from 'node:assert';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// Важно: задаём XDG_CONFIG_HOME ДО импорта config.js — он вычисляет путь к
// конфигу на этапе загрузки модуля. Так тесты не трогают реальный ~/.config.
const TMP = mkdtempSync(join(tmpdir(), 'tc-cfg-'));
process.env.XDG_CONFIG_HOME = TMP;
const { loadConfig, saveConfig, CONFIG_PATH } = await import('../config.js');

const loadFrom = (saved) => {
  writeFileSync(CONFIG_PATH, JSON.stringify(saved), 'utf-8');
  return loadConfig();
};

test('loadConfig: дефолты при отсутствии файла', () => {
  rmSync(CONFIG_PATH, { force: true });
  const cfg = loadConfig();
  assert.equal(cfg.lang, 'ru');
  assert.equal(cfg.speakers, true);
  assert.equal(cfg.mergeUtterances, true);
  assert.equal(cfg.provider, 'deepgram');
  assert.deepEqual(cfg.assemblyReplacements, []);
  assert.strictEqual(cfg.deepgramKeyterms, null); // встроенный словарь Deepgram
});

test('saveConfig → loadConfig: round-trip', () => {
  const cfg = loadConfig();
  cfg.apiKey = 'dg-test';
  cfg.lang = 'auto';
  saveConfig(cfg);
  const back = loadConfig();
  assert.equal(back.apiKey, 'dg-test');
  assert.equal(back.lang, 'auto');
});

test('loadConfig: старый конфиг без новых полей получает дефолты (merge)', () => {
  // Эмулируем конфиг со старой схемой — только apiKey.
  const cfg = loadFrom({ apiKey: 'old' });
  assert.equal(cfg.apiKey, 'old');          // сохранённое осталось
  assert.equal(cfg.lang, 'ru');             // новое поле — из DEFAULTS
  // AssemblyAI: null — встроенные модели и словарь (vocabulary.js); свои замены — пустой список.
  assert.equal(cfg.assemblySpeechModels, null);
  assert.equal(cfg.assemblyKeyterms, null);
  assert.deepEqual(cfg.assemblyReplacements, []);
});

// ─── Миграция 2.0: язык — одна настройка вместо autoLang + lang + assemblyAutoLang ───────────
// Раньше «авто» у Deepgram означало автоопределение, а у AssemblyAI — русский, пока отдельно не
// включён assemblyAutoLang. Миграция сохраняет то, как запись уходила из меню у текущего
// провайдера, — иначе после обновления транскрипты молча начали бы выходить на другом языке.

test('loadConfig: старое «авто» у Deepgram становится lang: auto, устаревший lang не используется', () => {
  const cfg = loadFrom({ provider: 'deepgram', autoLang: true, lang: 'en' });
  assert.equal(cfg.lang, 'auto');
  assert.equal('autoLang' in cfg, false);
});

test('loadConfig: старое «авто» у AssemblyAI — русский, а с assemblyAutoLang — auto', () => {
  assert.equal(loadFrom({ provider: 'assembly', autoLang: true, lang: 'en', assemblyAutoLang: false }).lang, 'ru');
  const auto = loadFrom({ provider: 'assembly', autoLang: true, lang: 'en', assemblyAutoLang: true });
  assert.equal(auto.lang, 'auto');
  assert.equal('assemblyAutoLang' in auto, false);
});

test('loadConfig: явный язык при выключенном авто остаётся как был', () => {
  assert.equal(loadFrom({ provider: 'deepgram', autoLang: false, lang: 'en' }).lang, 'en');
  assert.equal(loadFrom({ provider: 'assembly', autoLang: false, lang: 'de', assemblyAutoLang: true }).lang, 'de');
  assert.equal(loadFrom({ autoLang: false }).lang, 'ru');
});

test('loadConfig: конфиг новой схемы миграция не трогает', () => {
  assert.equal(loadFrom({ provider: 'deepgram', lang: 'en' }).lang, 'en');
  assert.equal(loadFrom({ provider: 'assembly', lang: 'auto' }).lang, 'auto');
});

// ─── Миграция 2.0: замены AssemblyAI — один список своих правил вместо двух ключей ────────────
// Было: assemblyReplacements (null — встроенные, [] — без замен, список — вместо встроенных) и
// assemblyExtraReplacements (добавляются). Стало: assemblyReplacements — свои правила, добавляются
// к встроенным; false — без замен вовсе.

const rule = { from: 'вайбкодинг', to: 'вайб-кодинг' };
const other = { from: 'джипити', to: 'GPT' };

test('loadConfig: свои дополнительные замены переезжают в assemblyReplacements', () => {
  const cfg = loadFrom({ assemblyReplacements: null, assemblyExtraReplacements: [rule] });
  assert.deepEqual(cfg.assemblyReplacements, [rule]);
  assert.equal('assemblyExtraReplacements' in cfg, false);
  assert.deepEqual(loadFrom({ assemblyReplacements: null, assemblyExtraReplacements: [] }).assemblyReplacements, []);
});

test('loadConfig: «без замен» в старой схеме — false, свой список вместо встроенных — добавляется', () => {
  assert.equal(loadFrom({ assemblyReplacements: [], assemblyExtraReplacements: [] }).assemblyReplacements, false);
  assert.deepEqual(loadFrom({ assemblyReplacements: [rule], assemblyExtraReplacements: [other] }).assemblyReplacements, [rule, other]);
  assert.deepEqual(loadFrom({ assemblyReplacements: [], assemblyExtraReplacements: [other] }).assemblyReplacements, [other]);
});

test('loadConfig: список замен новой схемы миграция не трогает', () => {
  assert.deepEqual(loadFrom({ assemblyReplacements: [rule] }).assemblyReplacements, [rule]);
  assert.deepEqual(loadFrom({ assemblyReplacements: [] }).assemblyReplacements, []);
  assert.equal(loadFrom({ assemblyReplacements: false }).assemblyReplacements, false);
});

// Запуск без меню конфиг не сохраняет. Если миграцию не записать сразу, ключи старой схемы
// остаются в файле и на каждом чтении перебивают то, что человек правит руками по новой схеме.
test('loadConfig: миграция сразу записывается в файл, ручная правка после неё не теряется', () => {
  loadFrom({ provider: 'deepgram', autoLang: true, lang: 'ru', apiKey: 'dg' });
  const onDisk = JSON.parse(readFileSync(CONFIG_PATH, 'utf-8'));
  assert.equal('autoLang' in onDisk, false);
  assert.equal(onDisk.lang, 'auto');
  assert.equal(onDisk.apiKey, 'dg');
  // Человек открыл файл и выбрал русский.
  writeFileSync(CONFIG_PATH, JSON.stringify({ ...onDisk, lang: 'ru' }), 'utf-8');
  assert.equal(loadConfig().lang, 'ru');
});

test('loadConfig: файл новой схемы при чтении не переписывается', () => {
  const raw = '{"apiKey":"dg","lang":"en"}';
  writeFileSync(CONFIG_PATH, raw, 'utf-8');
  assert.equal(loadConfig().lang, 'en');
  assert.equal(readFileSync(CONFIG_PATH, 'utf-8'), raw);
});

// Человек правит файл по новому README до первого запуска 2.0: ключи старой схемы ещё на месте,
// но значение, которое бывает только в новой схеме, — его решение, миграция его не трогает.
test('loadConfig: значения новой схемы в ещё не переведённом файле не перебиваются', () => {
  assert.equal(loadFrom({ assemblyReplacements: false, assemblyExtraReplacements: [] }).assemblyReplacements, false);
  assert.equal(loadFrom({ provider: 'assembly', autoLang: true, lang: 'auto', assemblyAutoLang: false }).lang, 'auto');
});

test('loadConfig: не-объект в файле (null, массив) — дефолты, файл не трогаем', () => {
  for (const raw of ['null', '[1,2]', '42']) {
    writeFileSync(CONFIG_PATH, raw, 'utf-8');
    const cfg = loadConfig();
    assert.equal(cfg.lang, 'ru');
    assert.equal('0' in cfg, false);
    assert.equal(readFileSync(CONFIG_PATH, 'utf-8'), raw);
  }
});

// Ключи убранных настроек не остаются в файле мёртвым грузом. Ключ Gemini — секрет, который
// ввёл пользователь: его не стираем молча, хотя саммари больше нет.
test('loadConfig: ключи убранных настроек вычищаются, ключ Gemini остаётся', () => {
  const cfg = loadFrom({
    apiKey: 'dg', numerals: false, summaryEnabled: true, summaryModel: 'gemini-3.5-flash',
    geminiKey: 'AIza-secret', renameDriveSource: true, shortcutOffered: true,
  });
  for (const key of ['numerals', 'summaryEnabled', 'summaryModel', 'renameDriveSource', 'shortcutOffered']) {
    assert.equal(key in cfg, false, key);
  }
  assert.equal(cfg.geminiKey, 'AIza-secret');
  assert.equal(cfg.apiKey, 'dg');
  // Пустой ключ — не секрет: его тоже убираем.
  assert.equal('geminiKey' in loadFrom({ apiKey: 'dg', geminiKey: '' }), false);
});

test('loadConfig: битый JSON → дефолты, .bak и предупреждение', () => {
  writeFileSync(CONFIG_PATH, '{ это не json', 'utf-8');
  let warning = '';
  const orig = console.error;
  console.error = (msg) => { warning += msg; };
  try {
    const cfg = loadConfig();
    assert.equal(cfg.lang, 'ru');
  } finally {
    console.error = orig;
  }
  assert.equal(existsSync(`${CONFIG_PATH}.bak`), true);
  assert.equal(readFileSync(`${CONFIG_PATH}.bak`, 'utf-8'), '{ это не json');
  assert.match(warning, /Конфиг повреждён/);
  assert.match(warning, /\.bak/);
});

test('saveConfig: атомарная запись создаёт файл с mode 0600', () => {
  rmSync(CONFIG_PATH, { force: true });
  saveConfig({ ...loadConfig(), apiKey: 'atomic' });
  const back = loadConfig();
  assert.equal(back.apiKey, 'atomic');
  assert.equal(statSync(CONFIG_PATH).mode & 0o777, 0o600);
  const leftovers = readdirSync(join(TMP, 'transcribe-cli')).filter(name => name.endsWith('.tmp'));
  assert.deepEqual(leftovers, []);
});

test.after(() => rmSync(TMP, { recursive: true, force: true }));
