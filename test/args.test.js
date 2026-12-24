import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseArgs, helpText } from '../args.js';

// Разбор командной строки: `transcribe <файл|ссылка>... [флаги]` запускает транскрипцию без меню.
// Чем это ломается: значение флага принимают за файл, опечатку во флаге молча пропускают, а
// вызывающий скрипт получает транскрипт не с теми настройками и не узнаёт об этом.

const run = (...argv) => parseArgs(argv);

test('parseArgs: без параметров — меню', () => {
  assert.deepEqual(run(), { command: 'menu', sources: [], flags: {}, errors: [] });
});

test('parseArgs: источник и прежние короткие флаги', () => {
  assert.deepEqual(run('rec.mp3', '-l', 'en', '-s', '-o', './out'), {
    command: 'run',
    sources: ['rec.mp3'],
    flags: { lang: 'en', speakers: true, outputDir: './out' },
    errors: [],
  });
});

test('parseArgs: значение флага не становится источником', () => {
  const r = run('-n', '2', 'rec.mp3');
  assert.deepEqual(r.sources, ['rec.mp3']);
  assert.equal(r.flags.speakersExpected, 2);
});

test('parseArgs: длинные флаги, в том числе в виде --флаг=значение', () => {
  const r = run('--lang=de', '--output-dir', '/tmp/x', '--speakers-expected=3', '--api-key', 'k', 'a.mp3');
  assert.deepEqual(r.flags, { lang: 'de', outputDir: '/tmp/x', speakersExpected: 3, apiKey: 'k' });
  assert.deepEqual(r.sources, ['a.mp3']);
  assert.deepEqual(r.errors, []);
});

test('parseArgs: пары --флаг / --no-флаг', () => {
  assert.deepEqual(run('a.mp3', '--no-merge', '--no-speakers').flags, { merge: false, speakers: false });
  assert.deepEqual(run('a.mp3', '--merge', '--speakers').flags, { merge: true, speakers: true });
});

test('parseArgs: несколько источников — по порядку', () => {
  const r = run('a.mp3', '-q', 'b.mp4', 'https://youtu.be/x');
  assert.equal(r.command, 'run');
  assert.deepEqual(r.sources, ['a.mp3', 'b.mp4', 'https://youtu.be/x']);
  assert.deepEqual(r.flags, { quiet: true });
});

test('parseArgs: после -- всё считается источником, даже с дефисом в начале', () => {
  assert.deepEqual(run('-s', '--', '-странный.mp3').sources, ['-странный.mp3']);
});

test('parseArgs: неизвестный флаг — ошибка, а не молчаливый пропуск', () => {
  const r = run('a.mp3', '--speaker');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /--speaker/);
});

test('parseArgs: флаг без значения — ошибка; следующий флаг значением не считается', () => {
  assert.match(run('a.mp3', '-l').errors[0], /-l/);
  const r = run('a.mp3', '-o', '-s');
  assert.match(r.errors[0], /-o/);
  assert.equal(r.flags.outputDir, undefined);
});

// Скрипты подставляют во флаг переменную, которая бывает пустой (`-o "$OUT"`): раньше пустое
// значение означало «не задано», и запуск шёл с настройкой по умолчанию. Так и осталось.
test('parseArgs: пустое значение флага — как будто флага нет', () => {
  const r = run('a.mp3', '-o', '', '--api-key', '', '--lang=', '-n', '');
  assert.deepEqual(r.flags, {});
  assert.deepEqual(r.sources, ['a.mp3']);
  assert.deepEqual(r.errors, []);
});

test('parseArgs: --rename вместе с --no-speakers — ошибка', () => {
  assert.match(run('a.mp3', '-r', '--no-speakers').errors[0], /--rename/);
  assert.deepEqual(run('a.mp3', '-r', '-s').errors, []);
});

test('parseArgs: булеву флагу значение не передают', () => {
  assert.match(run('a.mp3', '--quiet=1').errors[0], /--quiet/);
});

test('parseArgs: число спикеров — целое неотрицательное', () => {
  assert.equal(run('a.mp3', '-n', '0').flags.speakersExpected, 0);
  assert.match(run('a.mp3', '-n', 'двое').errors[0], /-n/);
  assert.match(run('a.mp3', '-n', '2.5').errors[0], /-n/);
});

test('parseArgs: провайдер приводится к deepgram | assembly, чужой — ошибка', () => {
  assert.equal(run('a.mp3', '-p', 'assemblyai').flags.provider, 'assembly');
  assert.equal(run('a.mp3', '--provider', 'AssemblyAI').flags.provider, 'assembly');
  assert.equal(run('a.mp3', '-p', 'deepgram').flags.provider, 'deepgram');
  assert.match(run('a.mp3', '-p', 'whisper').errors[0], /whisper/);
});

test('parseArgs: язык auto в любом регистре, код языка — как введён', () => {
  assert.equal(run('a.mp3', '-l', 'AUTO').flags.lang, 'auto');
  assert.equal(run('a.mp3', '-l', 'en-US').flags.lang, 'en-US');
});

test('parseArgs: команды без источника', () => {
  assert.equal(run('--help').command, 'help');
  assert.equal(run('-h', 'a.mp3').command, 'help'); // справка важнее запуска
  assert.equal(run('--version').command, 'version');
  assert.equal(run('-v').command, 'version');
  assert.equal(run('upgrade').command, 'upgrade');
  assert.deepEqual(run('upgrade').sources, []);
  assert.equal(run('--upgrade').command, 'upgrade');
  assert.equal(run('--install-shortcut').command, 'install-shortcut');
  assert.equal(run('--remove-shortcut').command, 'remove-shortcut');
});

// Раньше `transcribe -l en` молча открывал меню, а флаг терялся.
test('parseArgs: флаги запуска без источника — ошибка', () => {
  const r = run('-l', 'en');
  assert.equal(r.errors.length, 1);
  assert.match(r.errors[0], /файл или ссылк/);
});

test('parseArgs: --name — только для одного источника', () => {
  assert.equal(run('a.mp3', '--name', 'Созвон').flags.name, 'Созвон');
  assert.match(run('a.mp3', 'b.mp3', '--name', 'Созвон').errors[0], /--name/);
});

// Число спикеров понимают оба провайдера, но по-разному: лишние метки AssemblyAI сводятся по
// голосу, Deepgram раздаёт реплики лишних. Справка должна говорить про обоих — раньше флаг у Deepgram не работал.
test('helpText: число спикеров описано для обоих провайдеров', () => {
  const line = helpText().split('\n').find(l => l.includes('--speakers-expected'));
  assert.match(line, /AssemblyAI/);
  assert.match(line, /Deepgram/);
});
