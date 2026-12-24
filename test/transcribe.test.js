import { test } from 'node:test';
import assert from 'node:assert';
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import {
  formatTs, sanitizeFilename, isUrl, getSpeakerPreviews, splitBySpeaker, limitSpeakers, speakerLabel,
  formatMarkdown, buildDeepgramParams, opusEncodeArgs,
  runTranscription, callDeepgram, detectedLanguage, findWordGaps, suspiciousGaps,
  describeVoiceCheck,
} from '../transcribe.js';
import { assembleMarkdown } from '../engine.js';
import { ASSEMBLY_KEYTERMS, DEEPGRAM_KEYTERMS } from '../vocabulary.js';

test('formatTs: mm:ss и h:mm:ss', () => {
  assert.equal(formatTs(0), '00:00');
  assert.equal(formatTs(65), '01:05');
  assert.equal(formatTs(3661), '1:01:01');
});

test('isUrl', () => {
  assert.equal(isUrl('https://youtu.be/x'), true);
  assert.equal(isUrl('http://a.b'), true);
  assert.equal(isUrl('/local/file.mp4'), false);
  assert.equal(isUrl('ftp://x'), false);
});

test('sanitizeFilename: режет спецсимволы и длину', () => {
  assert.equal(sanitizeFilename('a/b:c*?"<>|d'), 'a_b_c______d');
  assert.equal(sanitizeFilename('  hi  '), 'hi');
  assert.equal(sanitizeFilename(''), 'transcript');
  assert.ok(sanitizeFilename('x'.repeat(300)).length <= 120);
});

const utterData = {
  metadata: { duration: 65 },
  results: {
    utterances: [
      { speaker: 0, start: 0, transcript: 'Привет.' },
      { speaker: 0, start: 3, transcript: 'Как дела?' },
      { speaker: 1, start: 5, transcript: 'Нормально.' },
      { speaker: 0, start: 8, transcript: 'Отлично.' },
    ],
  },
};

test('formatMarkdown: склейка подряд идущих реплик одного спикера', () => {
  const md = formatMarkdown(utterData, true, 'T', { 0: 'Иван', 1: 'Мария' }, true);
  assert.match(md, /# T/);
  assert.match(md, /\*\*Иван\*\* \[00:00\]\nПривет\. Как дела\?/);
  assert.match(md, /\*\*Мария\*\* \[00:05\]\nНормально\./);
  // после Марии снова Иван — отдельный блок
  assert.match(md, /\*\*Иван\*\* \[00:08\]\nОтлично\./);
  // три блока спикеров
  assert.equal((md.match(/\*\*/g) || []).length / 2, 3);
});

test('formatMarkdown: merge=false — каждая реплика отдельным блоком', () => {
  const md = formatMarkdown(utterData, true, '', {}, false);
  assert.equal((md.match(/\*\*Speaker/g) || []).length, 4);
  assert.match(md, /\*\*Speaker 1\*\* \[00:00\]\nПривет\./);
  assert.match(md, /\*\*Speaker 1\*\* \[00:03\]\nКак дела\?/);
});

test('speakerLabel: номера Deepgram с единицы, буквы AssemblyAI как есть', () => {
  assert.equal(speakerLabel(0), 'Speaker 1');
  assert.equal(speakerLabel(3), 'Speaker 4');
  assert.equal(speakerLabel('A'), 'Speaker A');
  assert.equal(speakerLabel(undefined), 'Speaker ?');
});

test('formatMarkdown: имя ключуется исходным id, метка без имени — с единицы', () => {
  const md = formatMarkdown(utterData, true, '', { 1: 'Мария' }, false);
  assert.match(md, /\*\*Speaker 1\*\* \[00:00\]/);
  assert.match(md, /\*\*Мария\*\* \[00:05\]/);
  assert.doesNotMatch(md, /Speaker 2/);
});

test('formatMarkdown: без спикеров — параграфы', () => {
  const data = {
    results: { channels: [{ alternatives: [{ paragraphs: { paragraphs: [
      { sentences: [{ text: 'Раз.' }, { text: 'Два.' }] },
    ] } }] }] },
  };
  const md = formatMarkdown(data, false);
  assert.match(md, /Раз\. Два\./);
});

// ─── Превью спикеров ────────────────────────────────────────────────────────
// Первые реплики лишнего спикера — обрывки, по ним не понять, кто это. Поэтому у каждого
// спикера две первые реплики и самая длинная из остальных: по ней человек узнаётся по смыслу.

const previewData = { results: { utterances: [
  { speaker: 0, start: 0, transcript: 'Привет.' },
  { speaker: 1, start: 2, transcript: 'Угу.' },
  { speaker: 0, start: 3, transcript: 'Слышно меня?' },
  { speaker: 0, start: 5, transcript: 'Тогда начнём.' },
  { speaker: 0, start: 9, transcript: 'Смотри, в мастер-резюме мы собираем все проекты подряд.' },
  { speaker: 0, start: 20, transcript: 'А потом под вакансию режем.' },
  { speaker: 1, start: 30, transcript: 'да да' },
] } };

test('getSpeakerPreviews: две первые реплики и самая длинная из остальных', () => {
  const p = getSpeakerPreviews(previewData);
  assert.deepEqual(p.map(s => s.id), [0, 1]); // в порядке появления
  assert.deepEqual(p[0].lines, [
    { text: 'Привет.', start: 0 },
    { text: 'Слышно меня?', start: 3 },
    { text: 'Смотри, в мастер-резюме мы собираем все проекты подряд.', start: 9, longest: true },
  ]);
  // Реплик всего две — третьей строки нет.
  assert.deepEqual(p[1].lines, [{ text: 'Угу.', start: 2 }, { text: 'да да', start: 30 }]);
});

test('getSpeakerPreviews: из одинаково длинных берётся более ранняя, пустые реплики пропускаются', () => {
  const p = getSpeakerPreviews({ results: { utterances: [
    { speaker: 'A', start: 0, transcript: 'раз' }, { speaker: 'A', start: 1, transcript: '   ' },
    { speaker: 'A', start: 2, transcript: 'два' }, { speaker: 'A', start: 3, transcript: 'пять5' },
    { speaker: 'A', start: 4, transcript: 'шесть' },
  ] } });
  assert.deepEqual(p[0].lines.map(l => l.text), ['раз', 'два', 'пять5']);
  assert.equal(p[0].lines[2].start, 3);
});

// По объёму речи лишний спикер виден сразу: у него единицы слов на фоне сотен.
test('getSpeakerPreviews: объём речи спикера — реплики, слова и доля слов записи', () => {
  const p = getSpeakerPreviews(previewData);
  assert.equal(p[0].utterances, 5);
  assert.equal(p[0].words, 18); // 1 + 2 + 2 + 8 + 5
  assert.equal(p[1].utterances, 2);
  assert.equal(p[1].words, 3);
  assert.equal(p[0].share, 18 / 21);
  assert.equal(p[1].share, 3 / 21);
});

// Реплика AssemblyAI бывает на несколько минут: без обрезки одна строка занимает весь экран,
// а в карточке Telegram (оркестратор) вытесняет остальных спикеров.
test('getSpeakerPreviews: длинная реплика обрезается по границе слова', () => {
  const long = 'слово '.repeat(100).trim();
  const [a] = getSpeakerPreviews({ results: { utterances: [{ speaker: 'A', start: 0, transcript: long }] } });
  assert.equal(a.lines[0].text, `${'слово '.repeat(46).trim()}…`); // 46 слов = 275 символов, 47-е не влезает в 280
  const [b] = getSpeakerPreviews({ results: { utterances: [{ speaker: 'A', start: 0, transcript: 'один два три' }] } }, { maxChars: 8 });
  assert.equal(b.lines[0].text, 'один два…');
  assert.equal(b.words, 3); // объём считается по полному тексту
});

// ─── Смена спикера внутри реплики ───────────────────────────────────────────
// Deepgram режет utterances не по смене спикера: слова двух людей лежат в одной
// реплике, а `speaker` у неё один — вторая фраза уходила первому спикеру.

const word = (text, speaker, start) => ({ word: text.toLowerCase(), punctuated_word: text, speaker, start, end: start + 1 });

const mixedUtterance = {
  speaker: 0, start: 15, end: 20, transcript: 'Когда будет отчёт? Завтра пришлю.',
  words: [
    word('Когда', 0, 15), word('будет', 0, 16), word('отчёт?', 0, 17),
    word('Завтра', 1, 18), word('пришлю.', 1, 19),
  ],
};

test('splitBySpeaker: реплика двух спикеров режется по меткам слов', () => {
  const r = splitBySpeaker([mixedUtterance, { speaker: 1, start: 20, end: 21, transcript: 'Да.', words: [word('Да.', 1, 20)] }]);
  assert.deepEqual(r.map(u => u.speaker), [0, 1, 1]);
  assert.equal(r[0].transcript, 'Когда будет отчёт?');
  assert.equal(r[1].transcript, 'Завтра пришлю.');
  assert.deepEqual([r[1].start, r[1].end], [18, 20]);   // таймстамп — от своего первого слова
  assert.deepEqual(r[1].words.map(w => w.word), ['завтра', 'пришлю.']);
});

test('splitBySpeaker: реплика одного спикера не меняется', () => {
  const u = { speaker: 0, start: 1, end: 3, transcript: 'Текст  как есть.', words: [word('Текст', 0, 1), word('как', 0, 2), word('есть.', 0, 3)] };
  assert.strictEqual(splitBySpeaker([u])[0], u);
});

// Метки слов богаче меток реплик: на них всплывают «спикеры» из одного слова.
// Это лишние имена в переименовании — ровно то, на что и так жалуются.
test('splitBySpeaker: метка только на словах не создаёт нового спикера', () => {
  const u = { speaker: 0, start: 1, end: 4, transcript: 'раз два три', words: [word('раз', 0, 1), word('два', 7, 2), word('три', 0, 3)] };
  assert.strictEqual(splitBySpeaker([u])[0], u);
});

const reply = { speaker: 1, start: 30, end: 31, transcript: 'Да.', words: [word('Да.', 1, 30)] };

// На реальных записях метки слов откалывали от фразы куски в одно-два слова:
// «релиз будет / через / неделю» с чужим спикером на «через».
test('splitBySpeaker: короткий кусок посреди фразы остаётся с её продолжением', () => {
  const u = {
    speaker: 0, start: 1, end: 4, transcript: 'будет через неделю',
    words: [word('будет', 0, 1), word('через', 1, 2), word('неделю', 0, 3)],
  };
  assert.deepEqual(splitBySpeaker([u, reply]), [u, reply]);
});

test('splitBySpeaker: короткий кусок перед чужой фразой уходит к её спикеру', () => {
  const r = splitBySpeaker([{
    speaker: 0, start: 1, end: 5, transcript: 'А что нового по проекту?',
    words: [word('А', 0, 1), word('что', 0, 2), word('нового', 1, 3), word('по', 1, 4), word('проекту?', 1, 5)],
  }, reply]);
  assert.deepEqual(r.map(u => [u.speaker, u.transcript]), [[1, 'А что нового по проекту?'], [1, 'Да.']]);
});

// Длинный кусок — уже не шум: реплика вполне могла прерваться на полуслове.
test('splitBySpeaker: длинный кусок без знака на конце отделяется', () => {
  const r = splitBySpeaker([{
    speaker: 0, start: 1, end: 7, transcript: 'Окей, мы вроде решили не срочно',
    words: [word('Окей,', 1, 1), word('мы', 1, 2), word('вроде', 1, 3), word('решили', 1, 4), word('не', 0, 5), word('срочно', 0, 6)],
  }, reply]);
  assert.deepEqual(r.map(u => u.speaker), [1, 0, 1]);
});

// speaker_confidence намеренно не используется: её шкала разная от записи к записи,
// и порог, подходящий одной записи, на другой отбрасывал верные смены спикера.
test('splitBySpeaker: законченная короткая реплика отделяется при любой уверенности', () => {
  const u = {
    speaker: 0, start: 1, end: 4, transcript: 'Договоримся заранее. Согласен.',
    words: [word('Договоримся', 0, 1), word('заранее.', 0, 2), { ...word('Согласен.', 1, 3), speaker_confidence: 0.4 }],
  };
  const r = splitBySpeaker([u, reply]);
  assert.deepEqual(r.map(x => x.transcript), ['Договоримся заранее.', 'Согласен.', 'Да.']);
});

test('splitBySpeaker: без меток на словах реплика не меняется', () => {
  const bare = { speaker: 0, start: 0, end: 1, transcript: 'нет слов' };
  const unlabeled = { speaker: 0, start: 1, end: 2, transcript: 'без меток', words: [{ word: 'без' }, { word: 'меток' }] };
  assert.deepEqual(splitBySpeaker([bare, unlabeled]), [bare, unlabeled]);
});

// ─── Число спикеров у Deepgram ──────────────────────────────────────────────
// Подсказать число спикеров Deepgram нельзя, а лишних он находит часто: на записи двоих — трое,
// и у третьего обрывки чужих фраз. limitSpeakers оставляет самых говорящих и раздаёт реплики
// остальных. Правила выбраны замером 23.12.2026 на 20 настоящих записях (234 серии лишних реплик,
// сверка с принятыми расшифровками): «отдать предыдущему» верно в 52 % серий, эти правила — в 76 %.

const u = (speaker, start, transcript) => ({ speaker, start, end: start + 1, transcript });
const speakersOf = r => r.utterances.map(x => x.speaker);

test('limitSpeakers: спикеров не больше нужного — реплики не меняются', () => {
  const list = [u(0, 0, 'Привет, как дела?'), u(1, 2, 'Хорошо.')];
  for (const max of [0, 2, 5]) {
    const r = limitSpeakers(list, max);
    assert.strictEqual(r.utterances, list);
    assert.equal(r.found, 2);
    assert.deepEqual(r.folded, []);
  }
});

test('limitSpeakers: остаются самые говорящие — по словам, а не по числу реплик', () => {
  const r = limitSpeakers([
    u(0, 0, 'Расскажу подробно, как мы готовим резюме под каждую вакансию.'),
    u(2, 5, 'Угу.'), u(2, 6, 'Да.'), u(2, 7, 'Так.'),
    u(1, 8, 'Понял, а сколько времени уходит на одну вакансию?'),
  ], 2);
  assert.equal(r.found, 3);
  assert.equal(r.folded.length, 1);
  assert.equal(r.folded[0].id, 2);
  assert.equal(r.folded[0].words, 3);
  assert.ok(Math.abs(r.folded[0].share - 3 / 20) < 1e-9);
  // Серия «Угу. / Да. / Так.» стоит на стыке двух спикеров и начинается с отклика слушателя.
  assert.deepEqual(speakersOf(r), [0, 1, 1, 1, 1]);
});

// Реплика стоит между двумя репликами одного человека, но она не чужая: это хвост его же фразы.
test('limitSpeakers: обрывок, который заканчивает фразу предыдущего, остаётся у него', () => {
  const r = limitSpeakers([
    u(1, 0, 'А что случилось? Расскажи подробнее, пожалуйста.'),
    u(0, 1, 'Меня сегодня Катя прям'), u(2, 2, 'удивила.'), u(0, 3, 'Вот такая история, слушай дальше.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 1, 1]);
});

// Deepgram часто не ставит точку в конце реплики, поэтому одной «незаконченной» фразы мало:
// продолжение начинается со строчной буквы, новая реплика — с заглавной.
test('limitSpeakers: реплика с заглавной буквы — не продолжение, даже если предыдущая без точки', () => {
  const r = limitSpeakers([
    u(1, 0, 'Понял тебя, рассказывай дальше, мне интересно.'),
    u(0, 1, 'Короче, вербовали людей прямо через знакомых'), u(2, 2, 'А как?'),
    u(0, 3, 'Вот так вот, прикинь, просто звонили.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 0, 1]);
});

test('limitSpeakers: начало фразы следующего спикера уходит к нему — запятая фразу не заканчивает', () => {
  const r = limitSpeakers([
    u(0, 0, 'Давай так и сделаем, я согласен полностью.'), u(2, 1, 'Но с другой стороны,'),
    u(1, 2, 'мы это ещё не тестировали на настоящих данных.'), u(0, 3, 'Тоже верно, давай проверим.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 1, 0]);
});

// «Тогда... Так, тогда я ставлю» — человек начал, запнулся и начал заново: это он же.
test('limitSpeakers: оборванное начало с многоточием уходит следующему спикеру', () => {
  const r = limitSpeakers([
    u(0, 0, 'Я всё проверил, работает нормально.'), u(2, 1, 'Тогда...'),
    u(1, 2, 'Так, тогда я ставлю это на завтра и пишу всем.'), u(0, 3, 'Договорились, жду.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 1, 0]);
});

// Вопрос или «угу» посреди чужого рассказа — реплика слушателя, а не рассказчика.
test('limitSpeakers: законченная реплика между двумя репликами одного человека — это собеседник', () => {
  const r = limitSpeakers([
    u(1, 0, 'Понял тебя, рассказывай дальше, мне интересно.'),
    u(0, 1, 'Короче, вербовали людей прямо через знакомых.'), u(2, 2, 'А как?'),
    u(0, 3, 'Вот так вот, прикинь, просто звонили.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 0, 1]); // после перенумерации: первым заговорил бывший №1
  assert.equal(r.utterances[2].transcript, 'А как?');
  assert.equal(r.utterances[2].speaker, r.utterances[0].speaker);
});

test('limitSpeakers: законченная реплика на стыке двух спикеров остаётся у того, кто говорил перед ней', () => {
  const r = limitSpeakers([
    u(0, 0, 'Вот так это и работает у нас в команде.'), u(2, 1, 'Вот.'),
    u(1, 2, 'Понятно, а что с остальными задачами по плану?'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 0, 1]);
});

// «Угу», «Понятно», «Да, …» на стыке — отклик слушателя: он дослушал и заговорил сам. Замер
// 23.12.2026: 9 таких серий из 11 принадлежали следующему спикеру.
test('limitSpeakers: отклик слушателя на стыке двух спикеров уходит тому, кто заговорил следом', () => {
  for (const reply of ['Угу.', 'Понятно.', 'Да, конечно.', 'Окей', 'Серьёзно?', '— Ага.', 'Да-да.', 'Угу-угу, понял.', 'OK.']) {
    const r = limitSpeakers([
      u(0, 0, 'Вот так это и работает у нас в команде.'), u(2, 1, reply),
      u(1, 2, 'А что с остальными задачами по плану на эту неделю?'),
    ], 2);
    assert.deepEqual(speakersOf(r), [0, 1, 1], reply);
  }
});

test('limitSpeakers: отклик слушателя — только первое слово серии, а не любое слово в ней', () => {
  const r = limitSpeakers([
    u(0, 0, 'Вот так это и работает у нас в команде.'), u(2, 1, 'Это понятно.'),
    u(1, 2, 'А что с остальными задачами по плану на эту неделю?'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 0, 1]);
});

test('limitSpeakers: отклик слушателя ищется в первой реплике серии, а не в следующих', () => {
  const r = limitSpeakers([
    u(0, 0, 'Вот так это и работает у нас в команде.'), u(2, 1, 'Вот так.'), u(2, 2, 'Угу.'),
    u(1, 3, 'А что с остальными задачами по плану на эту неделю?'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 0, 0, 1]);
});

// Продолжение чужой фразы важнее: «да» со строчной после незаконченной реплики — её хвост.
test('limitSpeakers: слово слушателя, которое продолжает фразу предыдущего, остаётся у него', () => {
  const r = limitSpeakers([
    u(0, 0, 'Мы это обсуждали и решили, что'), u(2, 1, 'да, так и сделаем.'),
    u(1, 2, 'А что с остальными задачами по плану на эту неделю?'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 0, 1]);
});

// Троих и больше: собеседник — тот из оставленных, кто говорил перед этим (замер 23.12.2026:
// верно в 57 % таких серий, «отдать предыдущему» — в 35 %).
test('limitSpeakers: оставлено больше двух — реплика посреди чужой речи уходит недавнему собеседнику', () => {
  const r = limitSpeakers([
    u(1, 0, 'У меня вопрос по второму пункту отчёта.'),
    u(0, 1, 'Начнём с отчёта за неделю, он довольно длинный.'), u(3, 2, 'Ага.'),
    u(0, 3, 'Продолжаю, слушайте внимательно дальше.'),
    u(2, 4, 'И у меня тоже есть один вопрос, даже два вопроса сразу, если можно.'),
  ], 3);
  // «Ага.» — тому, кто говорил перед этим, а не третьему, хотя третий говорит больше.
  assert.deepEqual(speakersOf(r), [0, 1, 0, 1, 2]);
});

test('limitSpeakers: оставлено больше двух, а до реплики говорил только один — она уходит первому, кто заговорит после', () => {
  const r = limitSpeakers([
    u(0, 0, 'Начнём с отчёта за неделю, он довольно длинный.'), u(3, 1, 'Ага.'),
    u(0, 2, 'Продолжаю, слушайте внимательно дальше.'),
    u(1, 3, 'У меня вопрос по второму пункту отчёта.'),
    u(2, 4, 'И у меня тоже есть один вопрос, даже два вопроса сразу, если можно.'),
  ], 3);
  assert.deepEqual(speakersOf(r), [0, 1, 0, 1, 2]);
});

test('limitSpeakers: лишняя реплика в самом начале уходит следующему, в самом конце — предыдущему', () => {
  const r = limitSpeakers([
    u(2, 0, 'Так.'), u(1, 1, 'Здравствуйте, я готов.'),
    u(0, 2, 'Добрый день, начинаем нашу встречу прямо сейчас.'), u(2, 3, 'Угу.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 0, 1, 1]); // «Так.» — следующему, хотя говорит он меньше
  const tail = limitSpeakers([
    u(0, 0, 'Добрый день, начинаем нашу встречу прямо сейчас.'), u(1, 1, 'Здравствуйте, я готов.'), u(2, 2, 'Угу.'),
  ], 2);
  assert.deepEqual(speakersOf(tail), [0, 1, 1]); // «Угу.» — предыдущему, хотя говорит он меньше
});

test('limitSpeakers: серия подряд идущих лишних реплик уходит целиком', () => {
  const r = limitSpeakers([
    u(0, 0, 'Три миллиона рублей за одного человека, представляешь?'),
    u(2, 1, 'То он пойдёт просто.'), u(3, 2, 'А?'), u(2, 3, 'Да, пойдёт такая рефералка.'),
    u(0, 4, 'Вот, именно так всё и устроено.'),
    u(1, 5, 'Ничего себе, вот это цены у них там, я даже не знал об этом.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [0, 1, 1, 1, 0, 1]);
  assert.deepEqual(r.folded.map(f => f.id).sort(), [2, 3]);
});

test('limitSpeakers: оставшиеся спикеры нумеруются подряд по появлению, исходные реплики не меняются', () => {
  const first = { ...u(2, 0, 'Добрый день, начинаем встречу прямо сейчас.'), words: [word('Добрый', 2, 0)] };
  const extra = { ...u(1, 1, 'Угу.'), words: [word('Угу.', 1, 1)] };
  const list = [first, extra, u(0, 2, 'Здравствуйте, я готов, давайте начнём.')];
  const r = limitSpeakers(list, 2);
  assert.deepEqual(speakersOf(r), [0, 1, 1]); // были 2, 1, 0
  assert.deepEqual(r.utterances[0].words.map(w => w.speaker), [0]);
  assert.deepEqual(r.utterances[1].words.map(w => w.speaker), [1]);
  assert.equal(first.speaker, 2); // вход не тронут
  assert.equal(extra.words[0].speaker, 1);
  assert.equal(list.length, 3);
});

test('limitSpeakers: буквенные метки не перенумеровываются', () => {
  const r = limitSpeakers([
    u('C', 0, 'Добрый день, начинаем встречу прямо сейчас.'), u('B', 1, 'Угу.'),
    u('A', 2, 'Здравствуйте, я готов, давайте начнём.'),
  ], 2);
  assert.deepEqual(speakersOf(r), ['C', 'A', 'A']);
});

// Функция экспортируется, и сюда может прийти не только целое из -n. Падать ей нельзя: в пайплайне
// она работает с уже полученным и оплаченным транскриптом.
test('limitSpeakers: дробное число — как целое, меньше одного и не число — не ограничивать', () => {
  const list = [
    u(0, 0, 'Расскажу подробно, как мы готовим резюме под каждую вакансию.'), u(2, 5, 'Угу.'),
    u(1, 8, 'Понял, а сколько времени уходит на одну вакансию?'),
  ];
  assert.deepEqual(speakersOf(limitSpeakers(list, 2.9)), [0, 1, 1]);
  assert.deepEqual(speakersOf(limitSpeakers(list, '2')), [0, 1, 1]);
  for (const bad of [0.5, -1, NaN, null, undefined, '2x', Infinity]) {
    assert.strictEqual(limitSpeakers(list, bad).utterances, list, String(bad));
  }
});

test('limitSpeakers: реплика без метки спикера и нестроковый текст не роняют и не искажают отбор', () => {
  // Без метки — тоже «спикер» со своим объёмом: говорит больше всех, значит, остаётся.
  const r = limitSpeakers([
    { start: 0, end: 5, transcript: 'Расскажу подробно, как мы готовим резюме под вакансию.' },
    u(0, 5, 'Понял, а сколько времени уходит?'), u(1, 8, 'Угу.'),
  ], 2);
  assert.deepEqual(speakersOf(r), [undefined, 0, 0]);
  assert.deepEqual(r.folded.map(f => [f.id, f.words]), [[1, 1]]);
  // Текст не строкой и без текста вовсе — без исключения.
  const odd = limitSpeakers([{ speaker: 0, transcript: 42 }, { speaker: 1 }, u(2, 1, 'Привет, это я.'), u(3, 2, 'Да.')], 2);
  assert.equal(odd.found, 4);
  assert.equal(new Set(speakersOf(odd)).size, 2);
});

// Реплика без метки спикера — тоже спикер (см. тест выше). Собеседником он должен находиться и
// тогда, когда впервые заговорит уже после лишней реплики.
test('limitSpeakers: собеседник без метки спикера, который заговорит только после реплики, находится', () => {
  const r = limitSpeakers([
    u(0, 0, 'Расскажу подробно, как мы готовим резюме под каждую вакансию.'), u(2, 1, 'Ага.'),
    u(0, 2, 'Продолжаю, слушайте внимательно дальше, это важно.'),
    { start: 3, end: 4, transcript: 'Понял, а сколько времени уходит на одну вакансию обычно?' },
  ], 2);
  assert.deepEqual(speakersOf(r), [0, undefined, 0, undefined]);
});

test('limitSpeakers: один спикер — вся запись его', () => {
  const r = limitSpeakers([u(1, 0, 'Сегодня лекция о резюме, начнём с главного.'), u(0, 1, 'Угу.'), u(1, 2, 'Итак, первое правило.')], 1);
  assert.deepEqual(speakersOf(r), [0, 0, 0]);
  assert.equal(r.found, 2);
});

test('runTranscription: Deepgram — смена спикера внутри реплики видна в файле и в превью', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-split-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  globalThis.fetch = async (_url, opts = {}) => {
    await drainBody(opts.body);
    return httpResp(200, { metadata: { duration: 21 }, results: { utterances: [
      mixedUtterance,
      { speaker: 1, start: 20, end: 21, transcript: 'Да.', words: [word('Да.', 1, 20)] },
    ] } });
  };
  let previews;
  try {
    const out = await runTranscription(audio, {
      speakers: true,
      lang: 'ru',
      apiKey: 'k',
      merge: false,
      outputDir: dir,
      quiet: true,
      onSpeakers: async p => { previews = p; return {}; },
    });
    const md = readFileSync(out, 'utf-8');
    assert.match(md, /\*\*Speaker 1\*\* \[00:15\]\nКогда будет отчёт\?\n/);
    assert.match(md, /\*\*Speaker 2\*\* \[00:18\]\nЗавтра пришлю\.\n/);
    assert.equal(previews.find(p => p.id === 1).lines[0].text, 'Завтра пришлю.');
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// При автоопределении Deepgram выбирает один язык на всю запись. Если он ошибся, текст выходит
// мусором, и без этой строки непонятно почему: видно, какой язык выбран и насколько уверенно.
test('detectedLanguage: язык и уверенность из ответа Deepgram; без них — пусто', () => {
  const data = { results: { channels: [{ detected_language: 'ru', language_confidence: 0.9712 }] } };
  assert.equal(detectedLanguage(data), 'ru, уверенность 0.97');
  assert.equal(detectedLanguage({ results: { channels: [{ detected_language: 'en' }] } }), 'en');
  assert.equal(detectedLanguage({ results: { channels: [{ alternatives: [] }] } }), '');
  assert.equal(detectedLanguage({}), '');
});

test('buildDeepgramParams: авто-язык + спикеры + числа', () => {
  const p = buildDeepgramParams({ autoLang: true, speakers: true, numerals: true });
  assert.equal(p.get('detect_language'), 'true');
  assert.equal(p.get('language'), null);          // не слать вместе с detect_language
  assert.equal(p.get('diarize_model'), 'latest'); // v2
  assert.equal(p.get('diarize'), null);           // legacy не слать
  assert.equal(p.get('numerals'), 'true');
  assert.equal(p.get('model'), 'nova-3');
});

test('buildDeepgramParams: явный язык, без спикеров/чисел', () => {
  const p = buildDeepgramParams({ lang: 'ru', autoLang: false, speakers: false, numerals: false });
  assert.equal(p.get('language'), 'ru');
  assert.equal(p.get('detect_language'), null);
  assert.equal(p.get('diarize_model'), null);
  assert.equal(p.get('numerals'), null);
});

// Словарь терминов: по параметру keyterm на термин. Его понимает только nova-3 — остальные модели
// отвечают на него 400 («keyterm is only supported for Nova-3 and Flux», проверено 23.12.2026).
test('buildDeepgramParams: словарь уходит повторами keyterm и только для nova-3', () => {
  const base = { lang: 'ru', autoLang: false, speakers: true, numerals: true };
  assert.deepEqual(buildDeepgramParams({ ...base, keyterms: ['Claude Code', 'Q&A'] }).getAll('keyterm'), ['Claude Code', 'Q&A']);
  assert.match(String(buildDeepgramParams({ ...base, keyterms: ['Claude Code', 'Q&A'] })), /keyterm=Claude\+Code&keyterm=Q%26A/);
  assert.deepEqual(buildDeepgramParams(base).getAll('keyterm'), []);
  assert.deepEqual(buildDeepgramParams({ ...base, model: 'nova-3-general', keyterms: ['Claude'] }).getAll('keyterm'), ['Claude']);
  assert.deepEqual(buildDeepgramParams({ ...base, model: 'nova-2', keyterms: ['Claude'] }).getAll('keyterm'), []);
  assert.deepEqual(buildDeepgramParams({ ...base, model: 'whisper-large', keyterms: ['Claude'] }).getAll('keyterm'), []);
  // Внешний вызывающий может передать null или не массив — это «без словаря», а не падение.
  assert.deepEqual(buildDeepgramParams({ ...base, keyterms: null }).getAll('keyterm'), []);
  assert.deepEqual(buildDeepgramParams({ ...base, keyterms: 'Claude' }).getAll('keyterm'), []);
  // Словарь вместе с автоопределением языка не уходит никогда, кто бы ни вызывал: с ним Deepgram
  // молча теряет минуты записи (см. тест deepgramKeyterms про автоопределение).
  assert.deepEqual(buildDeepgramParams({ ...base, autoLang: true, keyterms: ['Claude'] }).getAll('keyterm'), []);
});

test('opusEncodeArgs: hq (диаризация) — 128k, без принудительного mono', () => {
  const hq = opusEncodeArgs(true);
  assert.match(hq, /-b:a 128k/);
  assert.doesNotMatch(hq, /-ac 1/);   // каналы сохраняем
});

test('opusEncodeArgs: обычный — 32k mono', () => {
  const lo = opusEncodeArgs(false);
  assert.match(lo, /-b:a 32k/);
  assert.match(lo, /-ac 1/);
});

const httpResp = (status, body = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  statusText: String(status),
  json: async () => body,
  text: async () => JSON.stringify(body),
  headers: { get: () => null },
});

async function drainBody(body) {
  if (!body?.[Symbol.asyncIterator]) return;
  for await (const _ of body) {}
}

test('runTranscription: isAuthError пробрасывается наружу', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-auth-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  globalThis.fetch = async (_url, opts = {}) => {
    await drainBody(opts.body);
    return httpResp(401, { message: 'bad key' });
  };
  try {
    await assert.rejects(
      () => runTranscription(audio, {
        speakers: false,
        lang: 'ru',
        apiKey: 'bad',
        outputDir: dir,
        quiet: true,
      }),
      e => e?.isAuthError === true && /Deepgram/.test(e.message)
    );
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runTranscription: прочие ошибки возвращают null', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-null-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  globalThis.fetch = async (_url, opts = {}) => {
    await drainBody(opts.body);
    return httpResp(402, { message: 'no balance' });
  };
  try {
    const out = await runTranscription(audio, {
      speakers: false,
      lang: 'ru',
      apiKey: 'k',
      outputDir: dir,
      quiet: true,
    });
    assert.equal(out, null);
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Язык — одна опция lang: код уходит в Deepgram как language, 'auto' — как detect_language
// (оба сразу слать нельзя).
test('runTranscription: Deepgram — lang auto уходит как detect_language, код языка — как language', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-lang-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  const urls = [];
  globalThis.fetch = async (url, opts = {}) => {
    urls.push(new URL(url));
    await drainBody(opts.body);
    return httpResp(200, { metadata: { duration: 4 }, results: { channels: [{ alternatives: [{ transcript: 'Привет.' }] }] } });
  };
  try {
    const base = { speakers: false, apiKey: 'k', outputDir: dir, quiet: true };
    assert.ok(await runTranscription(audio, { ...base, lang: 'auto' }));
    assert.ok(await runTranscription(audio, { ...base, lang: 'en' }));
    assert.equal(urls[0].searchParams.get('detect_language'), 'true');
    assert.equal(urls[0].searchParams.get('language'), null);
    assert.equal(urls[1].searchParams.get('language'), 'en');
    assert.equal(urls[1].searchParams.get('detect_language'), null);
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// Транскрипт уже получен и оплачен: Ctrl+C на вопросе про имена спикеров (или сбой в самом
// вопросе) раньше выбрасывал его целиком — приходилось транскрибировать заново.
test('runTranscription: отмена или сбой переименования спикеров не теряет транскрипт', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-rename-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  globalThis.fetch = async (_url, opts = {}) => {
    await drainBody(opts.body);
    return httpResp(200, { metadata: { duration: 9 }, results: { utterances: [
      { speaker: 0, start: 0, end: 4, transcript: 'Привет, как дела?' },
      { speaker: 1, start: 5, end: 9, transcript: 'Нормально.' },
    ] } });
  };
  try {
    const out = await runTranscription(audio, {
      speakers: true, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true,
      onSpeakers: async () => { throw Object.assign(new Error('User force closed the prompt'), { name: 'ExitPromptError' }); },
    });
    assert.ok(out, 'файл сохранён');
    const md = readFileSync(out, 'utf-8');
    assert.match(md, /\*\*Speaker 1\*\* \[00:00\]\nПривет, как дела\?\n/);
    assert.match(md, /\*\*Speaker 2\*\* \[00:05\]\nНормально\.\n/);
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// В тихом режиме (`-q`) спиннера нет, и текст ошибки иначе не увидел бы никто.
test('runTranscription: onError получает ошибку, из-за которой транскрипта нет', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-onerror-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  globalThis.fetch = async (_url, opts = {}) => {
    await drainBody(opts.body);
    return httpResp(402, { message: 'no balance' });
  };
  const seen = [];
  try {
    const out = await runTranscription(audio, {
      speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true,
      onError: e => seen.push(e.message),
    });
    assert.equal(out, null);
    assert.equal(seen.length, 1);
    assert.match(seen[0], /закончился баланс/);
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('callDeepgram: retry 503 → 200 и stream upload с Content-Length', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-dg-retry-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio-bytes');
  let calls = 0;
  const bodies = [];
  globalThis.fetch = async (_url, opts = {}) => {
    calls++;
    bodies.push(opts.body);
    assert.equal(opts.headers['Content-Length'], '11');
    assert.equal(opts.duplex, 'half');
    assert.equal(typeof opts.body?.pipe, 'function');
    await drainBody(opts.body);
    if (calls === 1) return httpResp(503, { message: 'busy' });
    return httpResp(200, { results: { channels: [] } });
  };
  try {
    const r = await callDeepgram(audio, {
      model: 'nova-3',
      lang: 'ru',
      autoLang: false,
      speakers: false,
      numerals: true,
      apiKey: 'k',
      retryAttempts: 2,
      retryBaseMs: 0,
    });
    assert.deepEqual(r, { results: { channels: [] } });
    assert.equal(calls, 2);
    assert.notEqual(bodies[0], bodies[1], 'на retry нужен новый stream');
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

test('callDeepgram: 401 → isAuthError без retry', async () => {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-dg-auth-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  let calls = 0;
  globalThis.fetch = async (_url, opts = {}) => {
    calls++;
    await drainBody(opts.body);
    return httpResp(401, { message: 'bad key' });
  };
  try {
    await assert.rejects(
      () => callDeepgram(audio, {
        model: 'nova-3',
        lang: 'ru',
        autoLang: false,
        speakers: false,
        numerals: true,
        apiKey: 'bad',
        retryAttempts: 3,
        retryBaseMs: 0,
      }),
      e => e?.isAuthError === true && e?.provider === 'deepgram'
    );
    assert.equal(calls, 1);
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
});

// ─── Deepgram: словарь терминов и число спикеров в пайплайне ───────────────

const KEYTERM_LIMIT_BODY = { err_code: 'Bad Request', err_msg: 'Bad Request: Keyterm limit exceeded. The maximum number of tokens across all keyterms is 500.' };

async function withDeepgramStub(respond, body) {
  const orig = globalThis.fetch;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-dg-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  const urls = [];
  globalThis.fetch = async (url, opts = {}) => {
    urls.push(new URL(url));
    await drainBody(opts.body);
    return respond(urls.length);
  };
  try {
    await body({ dir, audio, urls });
  } finally {
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
}

const plainOk = () => httpResp(200, { metadata: { duration: 4 }, results: { channels: [{ alternatives: [{ transcript: 'Привет.' }] }] } });

// Встроенный словарь собран по русским созвонам, поэтому уходит только для явно заданного русского;
// свой список из конфига — при любом заданном языке, пустой — не слать. При автоопределении языка
// словарь не уходит вовсе: с ним Deepgram молча терял минуты записи.
test('runTranscription: Deepgram — встроенный словарь для русского, свой список — как есть, при авто — никакого', async () => {
  await withDeepgramStub(plainOk, async ({ dir, audio, urls }) => {
    const base = { speakers: false, apiKey: 'k', outputDir: dir, quiet: true };
    const sent = async (opts) => { await runTranscription(audio, { ...base, ...opts }); return urls.at(-1).searchParams.getAll('keyterm'); };
    assert.deepEqual(await sent({ lang: 'ru' }), DEEPGRAM_KEYTERMS);
    assert.deepEqual(await sent({ lang: 'ru-RU' }), DEEPGRAM_KEYTERMS);
    assert.deepEqual(await sent({ lang: 'auto' }), []);
    assert.deepEqual(await sent({ lang: 'auto', keyterms: ['Свой термин'] }), []);
    assert.deepEqual(await sent({ lang: 'en' }), []);
    assert.deepEqual(await sent({ lang: 'en', keyterms: [' Свой термин ', 'Свой термин', '', 7] }), ['Свой термин']);
    assert.deepEqual(await sent({ lang: 'ru', keyterms: [] }), []);
    assert.deepEqual(await sent({ lang: 'ru', model: 'nova-2' }), []);
  });
});

// Лимит словаря Deepgram считает в токенах языка записи: список, который проходит для русской
// записи, может не пройти для записи на другом языке. Запрос отклонён до распознавания —
// повторяем без словаря, а не теряем транскрипт.
test('runTranscription: Deepgram отклонил словарь по лимиту — повтор без словаря и предупреждение', async () => {
  const warnings = [];
  await withDeepgramStub(n => (n === 1 ? httpResp(400, KEYTERM_LIMIT_BODY) : plainOk()), async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, {
      speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w),
    });
    assert.ok(out);
    assert.match(readFileSync(out, 'utf-8'), /Привет\./);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].searchParams.getAll('keyterm').length > 0);
    assert.deepEqual(urls[1].searchParams.getAll('keyterm'), []);
    assert.equal(urls[1].searchParams.get('language'), 'ru'); // остальные параметры те же
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Словарь терминов не поместился/);
    assert.doesNotMatch(warnings[0], /deepgramKeyterms/); // встроенный список — править нечего
  });
});

test('runTranscription: свой словарь не поместился — предупреждение называет ключ конфига', async () => {
  const warnings = [];
  await withDeepgramStub(n => (n === 1 ? httpResp(400, KEYTERM_LIMIT_BODY) : plainOk()), async ({ dir, audio }) => {
    const out = await runTranscription(audio, {
      speakers: false, lang: 'ru', keyterms: ['Слишком', 'Много'], apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w),
    });
    assert.ok(out);
    assert.match(warnings[0], /deepgramKeyterms/);
  });
});

test('callDeepgram: отказ из-за словаря — ошибка с isKeytermError (и isKeytermLimit для лимита), без повторов', async () => {
  await withDeepgramStub(() => httpResp(400, KEYTERM_LIMIT_BODY), async ({ audio, urls }) => {
    await assert.rejects(
      () => callDeepgram(audio, { model: 'nova-3', lang: 'ru', autoLang: false, speakers: false, numerals: true, keyterms: ['Claude'], apiKey: 'k', retryAttempts: 3, retryBaseMs: 0 }),
      e => e?.isKeytermError === true && e?.isKeytermLimit === true && /словар/i.test(e.message),
    );
    assert.equal(urls.length, 1);
    assert.deepEqual(urls[0].searchParams.getAll('keyterm'), ['Claude']);
  });
  const refuse = { err_msg: 'Bad Request: `keyterm` is not available for this language.' };
  await withDeepgramStub(() => httpResp(400, refuse), async ({ audio }) => {
    await assert.rejects(
      () => callDeepgram(audio, { model: 'nova-3', lang: 'ru', autoLang: false, speakers: false, numerals: true, keyterms: ['Claude'], apiKey: 'k', retryAttempts: 1, retryBaseMs: 0 }),
      e => e?.isKeytermError === true && !e?.isKeytermLimit && /is not available for this language/.test(e.message),
    );
  });
});

test('callDeepgram: другой 400 — обычная ошибка, не лимит словаря', async () => {
  await withDeepgramStub(() => httpResp(400, { err_msg: 'Bad Request: unknown language' }), async ({ audio }) => {
    await assert.rejects(
      () => callDeepgram(audio, { model: 'nova-3', lang: 'xx', autoLang: false, speakers: false, numerals: true, apiKey: 'k', retryAttempts: 1, retryBaseMs: 0 }),
      e => !e?.isKeytermError && !e?.isKeytermLimit && /Deepgram \(400\)/.test(e.message),
    );
  });
});

const threeSpeakers = () => httpResp(200, { metadata: { duration: 30 }, results: { utterances: [
  { speaker: 0, start: 0, end: 5, transcript: 'Расскажу подробно, как мы готовим резюме под каждую вакансию.' },
  { speaker: 2, start: 5, end: 6, transcript: 'А как?' },
  { speaker: 0, start: 6, end: 12, transcript: 'Берём мастер-резюме и вырезаем лишнее под требования.' },
  { speaker: 1, start: 12, end: 20, transcript: 'Понял, а сколько времени уходит на одну вакансию?' },
] } });

test('runTranscription: Deepgram с числом спикеров — лишний спикер не попадает ни в файл, ни в переименование', async () => {
  let previews;
  await withDeepgramStub(threeSpeakers, async ({ dir, audio }) => {
    const out = await runTranscription(audio, {
      speakers: true, lang: 'en', merge: false, numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true,
      onSpeakers: async p => { previews = p; return {}; },
    });
    const md = readFileSync(out, 'utf-8');
    assert.doesNotMatch(md, /Speaker 3/);
    assert.match(md, /\*\*Speaker 2\*\* \[00:05\]\nА как\?\n/); // вопрос слушателя — его реплика
    assert.deepEqual(previews.map(p => p.id), [0, 1]);
    assert.equal(previews.find(p => p.id === 1).utterances, 2);
  });
});

test('runTranscription: Deepgram без числа спикеров — все найденные остаются', async () => {
  await withDeepgramStub(threeSpeakers, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: true, lang: 'en', merge: false, apiKey: 'k', outputDir: dir, quiet: true });
    assert.match(readFileSync(out, 'utf-8'), /\*\*Speaker 3\*\* \[00:05\]\nА как\?\n/);
  });
});

// Ограничение только убирает лишних: разделить слившихся спикеров Deepgram не может, и об этом
// надо сказать — иначе непонятно, почему просили двоих, а в файле один.
test('runTranscription: Deepgram нашёл меньше спикеров, чем просили, — предупреждение', async () => {
  const warnings = [];
  const one = () => httpResp(200, { metadata: { duration: 9 }, results: { utterances: [
    { speaker: 0, start: 0, end: 5, transcript: 'Добрый день.' }, { speaker: 0, start: 5, end: 9, transcript: 'Здравствуйте.' },
  ] } });
  await withDeepgramStub(one, async ({ dir, audio }) => {
    const out = await runTranscription(audio, {
      speakers: true, lang: 'en', numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w),
    });
    assert.ok(out);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /различил 1 .* из 2/);
  });
});

// Спикер с заметной долей речи среди лишних — скорее ошибка в числе, чем выдумка диаризации.
test('runTranscription: среди лишних крупный спикер — предупреждение, что говорящих, возможно, больше', async () => {
  const warnings = [];
  const big = () => httpResp(200, { metadata: { duration: 30 }, results: { utterances: [
    { speaker: 0, start: 0, end: 5, transcript: 'Расскажу подробно, как мы готовим резюме под каждую вакансию.' },
    { speaker: 1, start: 5, end: 10, transcript: 'Понял, а сколько времени уходит на одну вакансию?' },
    { speaker: 2, start: 10, end: 15, transcript: 'А я хотел спросить про сопроводительные письма.' },
  ] } });
  await withDeepgramStub(big, async ({ dir, audio }) => {
    await runTranscription(audio, { speakers: true, lang: 'en', numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /возможно, говорящих больше 2/);
  });
  warnings.length = 0;
  await withDeepgramStub(threeSpeakers, async ({ dir, audio }) => {
    await runTranscription(audio, { speakers: true, lang: 'en', numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.deepEqual(warnings, []); // 2 слова из 26 — обычный лишний спикер, молчим
  });
});

// Свой словарь в конфиге и язык «авто»: словарь не уходит, и об этом надо сказать — иначе человек
// считает, что его список работает. Встроенный список молчит: его никто не настраивал.
test('runTranscription: свой словарь при автоопределении языка не уходит — с предупреждением', async () => {
  const warnings = [];
  await withDeepgramStub(plainOk, async ({ dir, audio, urls }) => {
    const base = { speakers: false, lang: 'auto', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) };
    assert.ok(await runTranscription(audio, { ...base, keyterms: ['Свой термин'] }));
    assert.deepEqual(urls[0].searchParams.getAll('keyterm'), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Словарь терминов не отправлен/);
    assert.match(warnings[0], /язык/);
    warnings.length = 0;
    assert.ok(await runTranscription(audio, base));                       // встроенный — без предупреждения
    assert.ok(await runTranscription(audio, { ...base, keyterms: [] }));  // выключенный — тоже
    // Другая модель словарь не принимает при любом языке — совет «задайте язык» был бы неправдой.
    assert.ok(await runTranscription(audio, { ...base, keyterms: ['Свой термин'], model: 'nova-2' }));
    assert.deepEqual(warnings, []);
  });
});

// Повтор без словаря — только для отказа из-за словаря. Любая другая ошибка Deepgram (баланс,
// сервер, сеть) идёт обычным путём: без второго аплоада и без слов про словарь.
test('runTranscription: ошибка Deepgram не про словарь — без повтора и без предупреждения о словаре', async () => {
  const warnings = [];
  const errors = [];
  await withDeepgramStub(() => httpResp(402, { err_msg: 'Insufficient funds' }), async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, {
      speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true,
      onWarning: w => warnings.push(w), onError: e => errors.push(e),
    });
    assert.equal(out, null);
    assert.equal(urls.length, 1);
    assert.ok(urls[0].searchParams.getAll('keyterm').length > 0); // словарь в запросе был
    assert.deepEqual(warnings, []);
    assert.equal(errors.length, 1);
    assert.match(errors[0].message, /баланс/);
  });
});

// Отказ из-за словаря бывает не только по лимиту. Какой бы ни была причина, транскрипт важнее
// словаря: повторяем без него и показываем, что ответил Deepgram.
test('runTranscription: Deepgram отклонил словарь по другой причине — повтор без словаря, причина в предупреждении', async () => {
  const warnings = [];
  const refuse = { err_code: 'Bad Request', err_msg: 'Bad Request: `keyterm` is not available for this language.' };
  await withDeepgramStub(n => (n === 1 ? httpResp(400, refuse) : plainOk()), async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, {
      speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w),
    });
    assert.ok(out);
    assert.equal(urls.length, 2);
    assert.deepEqual(urls[1].searchParams.getAll('keyterm'), []);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /не принял словарь терминов/);
    assert.match(warnings[0], /is not available for this language/);
  });
});

// Без словаря в запросе отказ со словом keyterm — не наш случай: повторять нечего.
test('runTranscription: запрос без словаря не повторяется, даже если в ошибке упомянут keyterm', async () => {
  await withDeepgramStub(() => httpResp(400, KEYTERM_LIMIT_BODY), async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'en', apiKey: 'k', outputDir: dir, quiet: true });
    assert.equal(out, null);
    assert.equal(urls.length, 1);
  });
});

// ─── Провалы в ответе Deepgram со словарём ──────────────────────────────────
// Замер 23.12.2026: со словарём Deepgram молча вернул пустыми 9 минут обычной речи из 45, а со
// списком покороче те же минуты пришли прореженными — паузы без слов 99, 58, 58 и 31 с. В ответе
// об этом ничего не говорит. Обычные паузы короче: в 20 записях без словаря (617 минут) самая
// длинная — 45 с, а пауз от 20 с набиралось не больше 50 с на запись.

// Слова через каждые две секунды на отрезках [от, до).
const spoken = (...ranges) => ranges.flatMap(([from, to]) => {
  const words = [];
  for (let t = from; t < to; t += 2) words.push({ word: 'слово', start: t, end: t + 1 });
  return words;
});

test('findWordGaps: паузы без слов от 20 секунд — между словами, до первого и после последнего', () => {
  assert.deepEqual(findWordGaps(spoken([0, 600]), 600), []);
  assert.deepEqual(findWordGaps(spoken([0, 100], [130, 200]), 200), [{ start: 99, end: 130 }]);
  assert.deepEqual(findWordGaps(spoken([0, 100], [118, 200]), 200), []);              // 19 секунд — не пауза
  assert.deepEqual(findWordGaps(spoken([0, 100], [119, 200]), 200), [{ start: 99, end: 119 }]); // ровно 20
  assert.deepEqual(findWordGaps(spoken([40, 100]), 160), [{ start: 0, end: 40 }, { start: 99, end: 160 }]);
  assert.deepEqual(findWordGaps([], 90), [{ start: 0, end: 90 }]);                    // слов нет вовсе
  assert.deepEqual(findWordGaps([], 0), []);
  assert.deepEqual(findWordGaps(undefined, undefined), []);
});

test('findWordGaps: слово без времени пропускается, без конца — считается мгновенным, перекрытия не дают ложной паузы', () => {
  assert.deepEqual(findWordGaps([{ start: 0, end: 5 }, { start: 'x' }, null, { start: 30 }], 31), [{ start: 5, end: 30 }]);
  assert.deepEqual(findWordGaps([{ start: 0 }, { start: 25 }], 26), [{ start: 0, end: 25 }]);
  // Длинное слово перекрывает следующее: конец речи — самый поздний из концов, а не конец последнего слова.
  assert.deepEqual(findWordGaps([{ start: 0, end: 50 }, { start: 10, end: 12 }, { start: 60, end: 61 }], 61), []);
});

test('suspiciousGaps: одна пауза от минуты или пауз на две минуты в сумме — иначе это обычная речь', () => {
  const total = gaps => gaps.reduce((sum, g) => sum + g.end - g.start, 0);
  assert.deepEqual(suspiciousGaps(spoken([0, 100], [146, 400]), 400), []);            // 47 с — так молчат и люди
  assert.equal(total(suspiciousGaps(spoken([0, 100], [160, 400]), 400)), 61);         // минута подряд
  assert.deepEqual(suspiciousGaps(spoken([0, 100], [128, 200], [224, 400]), 400), []); // 29 + 25 — мало
  // Прореженный ответ: 59 + 59 + 31 = 149 секунд, хотя ни одна пауза не дотянула до минуты.
  const thinned = suspiciousGaps(spoken([0, 100], [158, 200], [258, 300], [330, 400]), 400);
  assert.equal(thinned.length, 3);
  assert.equal(total(thinned), 149);
  assert.equal(total(suspiciousGaps([], 90)), 90);                                    // пустой ответ на полторы минуты
  assert.deepEqual(suspiciousGaps([], 30), []);
});

test('suspiciousGaps: пороги — ровно минута подряд и ровно две минуты в сумме', () => {
  const total = gaps => gaps.reduce((sum, g) => sum + g.end - g.start, 0);
  assert.equal(total(suspiciousGaps(spoken([0, 100], [159, 400]), 400)), 60);
  assert.deepEqual(suspiciousGaps(spoken([0, 100], [158, 400]), 400), []);            // 59 секунд
  assert.equal(total(suspiciousGaps(spoken([0, 100], [139, 200], [240, 300], [339, 400]), 400)), 120);
  assert.deepEqual(suspiciousGaps(spoken([0, 100], [139, 200], [240, 300], [338, 400]), 400), []); // 119 в сумме
});

const spokenResp = (duration, text, ...ranges) => httpResp(200, {
  metadata: { duration },
  results: { channels: [{ alternatives: [{ transcript: text, words: spoken(...ranges) }] }] },
});

test('runTranscription: в ответе со словарём провал — запись распознаётся ещё раз без словаря, в файл идёт полный ответ', async () => {
  const warnings = [];
  const respond = n => (n === 1
    ? spokenResp(1800, 'Ответ со словарём и провалом.', [0, 600], [1200, 1800])
    : spokenResp(1800, 'Полный ответ без словаря.', [0, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Полный ответ без словаря\./);
    assert.equal(urls.length, 2);
    assert.ok(urls[0].searchParams.getAll('keyterm').length > 0);
    assert.deepEqual(urls[1].searchParams.getAll('keyterm'), []);
    assert.equal(urls[1].searchParams.get('language'), 'ru'); // остальные параметры те же
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Словарь терминов для этой записи отключён/);
    assert.match(warnings[0], /09:59/);   // где провал
    assert.match(warnings[0], /20:00/);
  });
});

// Долгая тишина бывает и настоящей (ждали участника, перерыв). Тогда и без словаря слов там нет —
// остаётся первый ответ: в нём термины исправлены.
test('runTranscription: пауза настоящая — после проверки остаётся ответ со словарём, без предупреждения', async () => {
  const warnings = [];
  const respond = n => (n === 1
    ? spokenResp(1800, 'Ответ со словарём.', [0, 600], [1200, 1800])
    : spokenResp(1800, 'Ответ без словаря.', [0, 600], [1200, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Ответ со словарём\./);
    assert.equal(urls.length, 2);
    assert.deepEqual(warnings, []);
  });
});

test('runTranscription: пара слов в паузе без словаря — ещё не речь, остаётся ответ со словарём', async () => {
  const respond = n => (n === 1
    ? spokenResp(1800, 'Ответ со словарём.', [0, 600], [1200, 1800])
    : spokenResp(1800, 'Ответ без словаря.', [0, 600], [900, 920], [1200, 1800]));  // 10 слов за 10 минут
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true });
    assert.match(readFileSync(out, 'utf-8'), /Ответ со словарём\./);
  });
});

test('runTranscription: порог речи на месте паузы — 20 слов в ответе без словаря', async () => {
  const run = async (to) => {
    let text;
    const respond = n => (n === 1
      ? spokenResp(1800, 'Ответ со словарём.', [0, 600], [1200, 1800])
      : spokenResp(1800, 'Ответ без словаря.', [0, 600], [900, to], [1200, 1800]));
    await withDeepgramStub(respond, async ({ dir, audio }) => {
      text = readFileSync(await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true }), 'utf-8');
    });
    return text;
  };
  assert.match(await run(940), /Ответ без словаря\./);  // 20 слов
  assert.match(await run(938), /Ответ со словарём\./);  // 19 слов
});

test('runTranscription: без словаря в запросе паузы не перепроверяются', async () => {
  const hole = () => spokenResp(1800, 'Ответ с долгой паузой.', [0, 600], [1200, 1800]);
  await withDeepgramStub(hole, async ({ dir, audio, urls }) => {
    const base = { speakers: false, apiKey: 'k', outputDir: dir, quiet: true };
    assert.ok(await runTranscription(audio, { ...base, lang: 'auto' }));
    assert.ok(await runTranscription(audio, { ...base, lang: 'ru', keyterms: [] }));
    assert.ok(await runTranscription(audio, { ...base, lang: 'en' }));
    assert.equal(urls.length, 3); // по одному запросу на запуск
  });
});

test('runTranscription: обычные паузы в ответе со словарём второго запроса не стоят', async () => {
  await withDeepgramStub(() => spokenResp(1800, 'Обычная запись.', [0, 600], [646, 1800]), async ({ dir, audio, urls }) => {
    assert.ok(await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true }));
    assert.equal(urls.length, 1);
  });
});

// Проверка не должна стоить транскрипта: он уже получен и оплачен.
test('runTranscription: проверка без словаря не удалась — остаётся первый ответ и предупреждение', async () => {
  const warnings = [];
  const respond = n => (n === 1 ? spokenResp(1800, 'Ответ со словарём и паузой.', [0, 600], [1200, 1800]) : httpResp(402, { err_msg: 'Insufficient funds' }));
  await withDeepgramStub(respond, async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Ответ со словарём и паузой\./);
    assert.equal(urls.length, 2);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /нет слов/);
    assert.match(warnings[0], /09:59/);
    assert.match(warnings[0], /проверить без словаря не удалось/);
  });
});

test('runTranscription: сбой в самой проверке пауз не теряет транскрипт', async () => {
  const warnings = [];
  const broken = () => httpResp(200, { metadata: { duration: 1800 }, results: { channels: [{ alternatives: [{ transcript: 'Ответ со странными словами.', words: 5 }] }] } });
  await withDeepgramStub(broken, async ({ dir, audio, urls }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Ответ со странными словами\./);
    assert.equal(urls.length, 1);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /Проверка расшифровки на пропуски не сработала/);
  });
});

// Второй ответ берём, только если он не хуже первого в целом: ответ без словаря, в котором слов
// меньше, чем в ответе с провалом, сам неполный.
test('runTranscription: ответ без словаря сам неполный — остаётся первый, с предупреждением', async () => {
  const warnings = [];
  const respond = n => (n === 1
    ? spokenResp(1800, 'Ответ со словарём и паузой.', [0, 600], [1200, 1800])
    : spokenResp(1800, 'Обрывок без словаря.', [900, 960]));  // 30 слов на месте паузы и больше ничего
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Ответ со словарём и паузой\./);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /нет слов с 09:59 по 20:00/);
    assert.match(warnings[0], /без словаря ответ ещё короче/);
  });
});

test('runTranscription: в ответе без словаря своя долгая пауза — он берётся, но о паузе сказано', async () => {
  const warnings = [];
  const respond = n => (n === 1
    ? spokenResp(1800, 'Ответ со словарём и провалом.', [0, 600], [1200, 1800])
    : spokenResp(1800, 'Ответ без словаря с другой паузой.', [0, 300], [600, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Ответ без словаря с другой паузой\./);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /Словарь терминов для этой записи отключён/);
    assert.match(warnings[1], /без словаря тоже есть отрезки без слов: с 04:59 по 10:00 \(5 мин\)/);
  });
});

// Прореженный ответ: пауз несколько, в сообщении — первые две и сколько ещё, плюс общая длина.
test('runTranscription: несколько пауз — в предупреждении первые две, число остальных и общая длина', async () => {
  const warnings = [];
  const respond = n => (n === 1
    ? spokenResp(400, 'Прореженный ответ.', [0, 100], [158, 200], [258, 300], [330, 400])
    : spokenResp(400, 'Полный ответ.', [0, 400]));
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
    assert.match(readFileSync(out, 'utf-8'), /Полный ответ\./);
    assert.ok(warnings[0].includes('с 01:39 по 02:38, с 03:19 по 04:18 и ещё в 1 месте (2,5 мин)'), warnings[0]);
  });
});

// После отказа из-за словаря запись уже распознана без него: проверять такой ответ на паузы
// незачем — третьего платного запроса быть не должно.
test('runTranscription: ответ после отказа из-за словаря на паузы не перепроверяется', async () => {
  const respond = n => (n === 1 ? httpResp(400, KEYTERM_LIMIT_BODY) : spokenResp(1800, 'Ответ с долгой паузой.', [0, 600], [1200, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio, urls }) => {
    assert.ok(await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true }));
    assert.equal(urls.length, 2);
  });
});

test('runTranscription: перепроверка пауз со спикерами — реплики берутся из выбранного ответа', async () => {
  const withUtterances = (text, ...ranges) => httpResp(200, {
    metadata: { duration: 1800 },
    results: { channels: [{ alternatives: [{ transcript: text, words: spoken(...ranges) }] }], utterances: [{ speaker: 0, start: 0, end: 5, transcript: text }] },
  });
  const respond = n => (n === 1 ? withUtterances('Ответ со словарём и провалом.', [0, 600], [1200, 1800]) : withUtterances('Полный ответ без словаря.', [0, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: true, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: () => {} });
    const md = readFileSync(out, 'utf-8');
    assert.match(md, /Полный ответ без словаря\./);
    assert.doesNotMatch(md, /провалом/);
  });
});

// Тихий режим: ядро само в консоль не пишет. В обычном — про настоящую паузу есть строка.
test('runTranscription: о перепроверке настоящей паузы сказано только в обычном режиме', async () => {
  const run = async (quiet) => {
    const origLog = console.log;
    const printed = [];
    console.log = (...a) => printed.push(a.join(' '));
    try {
      const same = () => spokenResp(1800, 'Ответ с настоящей паузой.', [0, 600], [1200, 1800]);
      await withDeepgramStub(same, async ({ dir, audio }) => {
        await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet });
      });
    } finally {
      console.log = origLog;
    }
    return printed;
  };
  assert.deepEqual(await run(true), []);
  const loud = await run(false);
  assert.ok(loud.some(l => l.includes('с 09:59 по 20:00 (10 мин)') && l.includes('без словаря там тоже тихо')), loud.join('\n'));
});

// Обработчик предупреждений — чужой код. Его сбой не должен стоить уже оплаченного транскрипта.
test('runTranscription: сбой в onWarning не теряет транскрипт', async () => {
  const boom = () => { throw new Error('обработчик упал'); };
  await withDeepgramStub(plainOk, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'auto', keyterms: ['Свой термин'], apiKey: 'k', outputDir: dir, quiet: true, onWarning: boom });
    assert.match(readFileSync(out, 'utf-8'), /Привет\./);
  });
  const respond = n => (n === 1 ? spokenResp(1800, 'Ответ со словарём и провалом.', [0, 600], [1200, 1800]) : spokenResp(1800, 'Полный ответ без словаря.', [0, 1800]));
  await withDeepgramStub(respond, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: false, lang: 'ru', apiKey: 'k', outputDir: dir, quiet: true, onWarning: boom });
    assert.match(readFileSync(out, 'utf-8'), /Полный ответ без словаря\./);
  });
});

// Порядок важен: сначала реплики режутся по меткам слов (splitBySpeaker), потом убираются лишние
// спикеры. Наоборот — перенумерация спикеров стёрла бы метки слов, и вопрос слушателя посреди
// реплики рассказчика остался бы в его блоке.
test('runTranscription: Deepgram с числом спикеров — смена спикера внутри реплики не теряется', async () => {
  const w = (text, speaker, start) => ({ word: text.toLowerCase(), punctuated_word: text, speaker, start, end: start + 1 });
  const mixed = () => httpResp(200, { metadata: { duration: 30 }, results: { utterances: [
    { speaker: 0, start: 0, end: 1, transcript: 'Так.', words: [w('Так.', 0, 0)] },
    { speaker: 1, start: 1, end: 13, transcript: 'Мы вчера отправили отчёт. И как, получилось отправить? Да, отправили всё вовремя.', words: [
      w('Мы', 1, 1), w('вчера', 1, 2), w('отправили', 1, 3), w('отчёт.', 1, 4),
      w('И', 2, 5), w('как,', 2, 6), w('получилось', 2, 7), w('отправить?', 2, 8),
      w('Да,', 1, 9), w('отправили', 1, 10), w('всё', 1, 11), w('вовремя.', 1, 12),
    ] },
    { speaker: 2, start: 13, end: 20, transcript: 'Отлично, тогда жду итоговый файл завтра утром.', words: [
      w('Отлично,', 2, 13), w('тогда', 2, 14), w('жду', 2, 15), w('итоговый', 2, 16), w('файл', 2, 17), w('завтра', 2, 18), w('утром.', 2, 19),
    ] },
  ] } });
  await withDeepgramStub(mixed, async ({ dir, audio }) => {
    const out = await runTranscription(audio, { speakers: true, lang: 'en', merge: false, numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true });
    const md = readFileSync(out, 'utf-8');
    assert.match(md, /\*\*Speaker 1\*\* \[00:01\]\nМы вчера отправили отчёт\.\n/);
    assert.match(md, /\*\*Speaker 2\*\* \[00:05\]\nИ как, получилось отправить\?\n/);
    assert.match(md, /\*\*Speaker 1\*\* \[00:09\]\nДа, отправили всё вовремя\.\n/);
    assert.doesNotMatch(md, /Speaker 3/);
  });
});

// `transcribe … -n 2 -q > файлы.txt`: в stdout только пути. Сводка об ограничении — не предупреждение,
// в тихом режиме её нет вовсе; в обычном она есть.
test('runTranscription: сводка об ограничении спикеров печатается только в обычном режиме', async () => {
  const run = async (quiet) => {
    const origLog = console.log;
    const printed = [];
    console.log = (...a) => printed.push(a.join(' '));
    try {
      await withDeepgramStub(threeSpeakers, async ({ dir, audio }) => {
        await runTranscription(audio, { speakers: true, lang: 'en', numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet });
      });
    } finally {
      console.log = origLog;
    }
    return printed;
  };
  assert.deepEqual(await run(true), []);
  const loud = await run(false);
  assert.ok(loud.some(l => l.includes('Спикеров: 3 → 2. Реплики лишних (2 слова, 8% записи) отданы оставшимся.')), loud.join('\n'));
});

// Порог «крупного» лишнего спикера — ровно 10 % слов записи: с него предупреждение есть.
test('runTranscription: лишний спикер ровно с десятой частью слов — уже предупреждение', async () => {
  const warnings = [];
  const tenth = () => httpResp(200, { metadata: { duration: 30 }, results: { utterances: [
    { speaker: 0, start: 0, end: 5, transcript: 'Раз два три четыре пять.' },
    { speaker: 1, start: 5, end: 10, transcript: 'Шесть семь восемь девять.' },
    { speaker: 2, start: 10, end: 15, transcript: 'Десять.' },
  ] } });
  await withDeepgramStub(tenth, async ({ dir, audio }) => {
    await runTranscription(audio, { speakers: true, lang: 'en', numSpeakers: 2, apiKey: 'k', outputDir: dir, quiet: true, onWarning: w => warnings.push(w) });
  });
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /спикер с 10% слов/);
});

// ─── Один спикер ────────────────────────────────────────────────────────────
// Склейка подряд идущих реплик одного спикера у монолога «подряд идущие» — это
// вся запись: без потолка блок разрастался на часы и от транскрипта оставался
// один таймстамп. Потолок — MERGE_MAX_SPAN_S.

const soloData = {
  metadata: { duration: 5401 },
  results: { utterances: [
    { speaker: 'A', start: 20, end: 37, transcript: 'Первый абзац.' },
    { speaker: 'A', start: 37, end: 56, transcript: 'Второй абзац.' },
    { speaker: 'A', start: 3700, end: 3720, transcript: 'Через час.' },
  ] },
};

test('formatMarkdown: монолог — склейка не переходит границу MERGE_MAX_SPAN_S', () => {
  const md = formatMarkdown(soloData, true, '', {}, true);
  // 20 и 37 — в одном окне, 3700 — уже в другом
  assert.match(md, /\*\*\[00:20\]\*\*\nПервый абзац\. Второй абзац\./);
  assert.match(md, /\*\*\[1:01:40\]\*\*\nЧерез час\./);
  assert.equal((md.match(/^\*\*\[/gm) || []).length, 2);
});

test('formatMarkdown: монолог — метка «Speaker A» не печатается', () => {
  const md = formatMarkdown(soloData, true, '', {}, true);
  assert.ok(!md.includes('Speaker'));
});

test('formatMarkdown: монолог с именем — имя показываем в каждом блоке', () => {
  const md = formatMarkdown(soloData, true, '', { A: 'Вадим' }, true);
  assert.equal((md.match(/\*\*Вадим\*\*/g) || []).length, 2);
});

test('formatMarkdown: часовой монолог из пофразовых реплик (как у Deepgram) не даёт ни стены, ни блока на фразу', () => {
  // Deepgram отдаёт реплики уровня предложения: раз в ~3 секунды.
  const utterances = Array.from({ length: 1200 }, (_, i) => ({
    speaker: 0, start: i * 3, end: i * 3 + 3, transcript: `Фраза ${i}.`,
  }));
  const md = formatMarkdown({ metadata: { duration: 3600 }, results: { utterances } }, true, '', {}, true);
  const blocks = (md.match(/^\*\*\[/gm) || []).length;
  assert.ok(blocks > 1, 'не одна стена текста');
  assert.ok(blocks < 100, `не блок на фразу, а ${blocks} блоков`);
  assert.match(md, /\*\*\[00:00\]\*\*\nФраза 0\. Фраза 1\./);
});

test('formatMarkdown: диалог — склейка по спикеру работает как раньше', () => {
  const md = formatMarkdown(utterData, true, '', {}, true);
  assert.match(md, /\*\*Speaker 1\*\* \[00:00\]\nПривет\. Как дела\?/);
  assert.equal((md.match(/^\*\*Speaker/gm) || []).length, 3);
});

// ─── Одно имя у двух спикеров ───────────────────────────────────────────────
// Лишнего спикера, которого придумала диаризация, называют именем настоящего. Его реплики
// должны влиться в блоки этого человека, а не остаться отдельными блоками с тем же именем.

const phantomUtterances = [
  { speaker: 0, start: 0, transcript: 'Смотри, в резюме' },
  { speaker: 2, start: 2, transcript: 'мы собираем проекты.' },
  { speaker: 1, start: 5, transcript: 'Понял.' },
  { speaker: 2, start: 7, transcript: 'Вот.' },
];

test('assembleMarkdown: спикеры с одинаковым именем склеиваются в один блок', () => {
  const md = assembleMarkdown({ utterances: phantomUtterances, speakerNames: { 0: 'Сергей', 2: 'Сергей', 1: 'Вадим' } });
  assert.equal(md, '**Сергей** [00:00]\nСмотри, в резюме мы собираем проекты.\n\n**Вадим** [00:05]\nПонял.\n\n**Сергей** [00:07]\nВот.\n');
});

test('assembleMarkdown: без общего имени разные спикеры не склеиваются', () => {
  const md = assembleMarkdown({ utterances: phantomUtterances, speakerNames: { 0: 'Сергей', 1: 'Вадим' } });
  assert.match(md, /\*\*Сергей\*\* \[00:00\]\nСмотри, в резюме\n\n\*\*Speaker 3\*\* \[00:02\]\nмы собираем проекты\.\n/);
});

// ─── AssemblyAI: модель в шапке, словарь, язык ──────────────────────────

test('assembleMarkdown: шапка без model байт в байт прежняя, model — строкой после длительности', () => {
  assert.equal(assembleMarkdown({ title: 'Созвон', duration: 65 }), '# Созвон\n\n> Длительность: 1:05\n');
  assert.equal(assembleMarkdown({ title: 'Созвон', duration: 65, model: '' }), '# Созвон\n\n> Длительность: 1:05\n');
  assert.equal(
    assembleMarkdown({ title: 'Созвон', duration: 65, model: 'assemblyai-stt-3-7' }),
    '# Созвон\n\n> Длительность: 1:05\n\n> Модель: assemblyai-stt-3-7\n',
  );
});

// Фейковый AssemblyAI для runTranscription: upload → submit → один опрос с готовым ответом.
function fakeAssembly(done) {
  const calls = { submitBody: null, fetches: 0 };
  globalThis.fetch = async (url, opts = {}) => {
    calls.fetches++;
    await drainBody(opts.body);
    if (url.endsWith('/upload')) return httpResp(200, { upload_url: 'https://u' });
    if (url.endsWith('/transcript') && opts.method === 'POST') {
      calls.submitBody = JSON.parse(opts.body);
      return httpResp(200, { id: 'job1' });
    }
    return httpResp(200, { status: 'completed', ...done });
  };
  return calls;
}

async function runAssembly(done, opts = {}) {
  const orig = globalThis.fetch;
  const origLog = console.log;
  const dir = mkdtempSync(join(tmpdir(), 'tx-run-aai-'));
  const audio = join(dir, 'a.opus');
  writeFileSync(audio, 'audio');
  const printed = [];
  try {
    const calls = fakeAssembly(done);
    if (opts.quiet === false) console.log = (...a) => printed.push(a.join(' '));
    const out = await runTranscription(audio, {
      provider: 'assembly', assemblyKey: 'k', lang: 'ru', outputDir: dir, quiet: true,
      pollIntervalMs: 1, ...opts,
    });
    return { calls, out, md: out ? readFileSync(out, 'utf-8') : '', printed };
  } finally {
    console.log = origLog;
    globalThis.fetch = orig;
    rmSync(dir, { recursive: true, force: true });
  }
}

const DIALOG = {
  audio_duration: 65, speech_model_used: 'assemblyai-stt-3-7', language_code: 'ru',
  utterances: [
    { speaker: 'A', start: 0, end: 2000, text: 'Ну что, как там клод?' },
    { speaker: 'B', start: 2000, end: 2500, text: 'Да в' },
    { speaker: 'A', start: 2500, end: 5000, text: 'офер-студио всё есть, проверь.' },
  ],
};

test('runTranscription: AssemblyAI — для русского stt-3-7 и словарь по умолчанию', async () => {
  const { calls, md } = await runAssembly(DIALOG);
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ASSEMBLY_KEYTERMS);
  assert.equal(calls.submitBody.language_code, 'ru');
  assert.ok(!('language_detection' in calls.submitBody));
  // Модель в шапке; реплики stt-3-7 остаются как есть — «Да в» у своего спикера; замены применены.
  assert.match(md, /^# a\n\n> Длительность: 1:05\n\n> Модель: assemblyai-stt-3-7\n\n/);
  assert.match(md, /\*\*Speaker A\*\* \[00:00\]\nНу что, как там Claude\?\n/);
  assert.match(md, /\*\*Speaker B\*\* \[00:02\]\nДа в\n/);
  assert.match(md, /\*\*Speaker A\*\* \[00:02\]\nOffer Studio всё есть, проверь\.\n/);
});

// Разговор двоих, где AssemblyAI опоздала со сменой спикера: «Возьму две порции.» — слова A, а
// достались B. voices — подставная сверка: вектор куска — чьих слов в нём больше.
function lateChange({ late = 'B' } = {}) {
  const turns = [];
  for (let i = 0; i < 10; i++) turns.push(i % 2 ? ['B', 'B', 'Да я тоже так думаю и всегда так делал раньше.'] : ['A', 'A', 'Вот смотри что у нас получается по этому вопросу сегодня.']);
  turns.push(['B', 'B', 'Нет, не надо.'], ['A', late, 'Возьму две порции.'], ['A', 'A', 'Проверь, что я выбрал, пока не отправил.']);
  const words = [];
  const truth = [];
  for (const [who, speaker, text] of turns) for (const t of text.split(' ')) {
    const start = words.length ? words.at(-1).end + (/[.]$/.test(words.at(-1).text) ? 500 : 0) : 0;
    words.push({ text: t, start, end: start + 400, speaker });
    truth.push(who);
  }
  const utterances = [];
  for (const w of words) {
    const last = utterances.at(-1);
    if (last?.speaker === w.speaker) Object.assign(last, { end: w.end, text: `${last.text} ${w.text}` });
    else utterances.push({ speaker: w.speaker, start: w.start, end: w.end, text: w.text });
  }
  const embed = async (from, to) => {
    const v = [0, 0];
    words.forEach((w, i) => { v[truth[i] === 'A' ? 0 : 1] += Math.max(0, Math.min(to, w.end / 1000) - Math.max(from, w.start / 1000)); });
    const n = Math.hypot(...v);
    return n ? Float32Array.from(v, (x) => x / n) : null;
  };
  return { done: { ...DIALOG, audio_duration: 60, words, utterances }, embed };
}

test('runTranscription: AssemblyAI — спикеры сверяются по голосу, слова возвращаются тому, кто их сказал', async () => {
  const { done, embed } = lateChange();
  const asked = [];
  const voices = async (arg) => { asked.push(arg); return { embed }; };
  const { calls, md, printed } = await runAssembly(done, { voices, numSpeakers: 2, quiet: false });
  assert.equal(asked.length, 1);
  assert.match(asked[0].audioPath, /a\.opus$/);
  assert.ok(asked[0].tmp);
  // Число людей — нижняя граница: лишние метки CLI сведёт сам.
  assert.deepEqual(calls.submitBody.speaker_options, { min_speakers_expected: 2 });
  assert.match(md, /раньше\. Нет, не надо\.\n\n\*\*Speaker A\*\* \[[\d:]+\]\nВозьму две порции\. Проверь, что я выбрал, пока не отправил\.\n/);
  assert.match(printed.join('\n'), /Спикеры сверены по голосу: другому человеку передано 3 % слов/);
});

test('runTranscription: сверка по голосу не готова — распознавание идёт как раньше, с предупреждением', async () => {
  const { done } = lateChange();
  const warned = [];
  const voices = async () => { throw new Error('не скачалась модель голоса'); };
  const { calls, md } = await runAssembly(done, { voices, numSpeakers: 2, onWarning: (m) => warned.push(m) });
  assert.equal(calls.submitBody.speakers_expected, 2);
  assert.ok(!('speaker_options' in calls.submitBody));
  assert.match(md, /Нет, не надо\. Возьму две порции\.\n/);
  assert.match(warned.join('\n'), /не будут сверены по голосу: не скачалась модель голоса/);
});

test('runTranscription: сверка сорвалась на готовом ответе — транскрипт сохраняется с разметкой AssemblyAI', async () => {
  const { done } = lateChange();
  const warned = [];
  const voices = async () => ({ embed: async () => { throw new Error('сбой расчёта'); } });
  const { out, md } = await runAssembly(done, { voices, numSpeakers: 2, onWarning: (m) => warned.push(m) });
  assert.ok(out);
  assert.match(md, /Нет, не надо\. Возьму две порции\.\n/);
  assert.match(warned.join('\n'), /Спикеры не сверены по голосу: сбой расчёта\. Разметка — как у AssemblyAI\.$/);
});

test('runTranscription: один спикер и Deepgram — сверка по голосу не готовится', async () => {
  let asked = 0;
  const voices = async () => { asked++; return { embed: async () => null }; };
  const { calls } = await runAssembly(DIALOG, { voices, numSpeakers: 1 });
  assert.equal(calls.submitBody.speakers_expected, 1);
  await runAssembly({}, { voices, provider: 'deepgram', apiKey: 'k' });
  assert.equal(asked, 0);
});

test('runTranscription: сверка подтвердила разметку — в тихом режиме ни строки, предупреждений нет', async () => {
  const { done, embed } = lateChange({ late: 'A' }); // разметка верная
  let asked = 0;
  const warned = [];
  const said = [];
  const orig = console.log;
  console.log = (...a) => said.push(a.join(' '));
  try {
    const voices = async () => ({ embed: (...a) => { asked++; return embed(...a); } });
    await runAssembly(done, { voices, numSpeakers: 2, onWarning: (m) => warned.push(m) });
  } finally { console.log = orig; }
  assert.ok(asked > 0);
  assert.deepEqual(warned, []);
  assert.deepEqual(said, []);
});

test('runTranscription: сверка сорвалась, а меток больше, чем людей, — подсказка, что с ними делать', async () => {
  const { done } = lateChange();
  const third = done.words.map((w, i) => (i > 80 ? { ...w, speaker: 'C' } : w)); // лимита в запросе уже нет
  const utterances = [
    { speaker: 'A', start: 0, end: 1, text: third.slice(0, 40).map((w) => w.text).join(' ') },
    { speaker: 'B', start: 1, end: 2, text: third.slice(40, 81).map((w) => w.text).join(' ') },
    { speaker: 'C', start: 2, end: 3, text: third.slice(81).map((w) => w.text).join(' ') },
  ];
  const warned = [];
  const voices = async () => ({ embed: async () => { throw new Error('сбой расчёта'); } });
  await runAssembly({ ...done, words: third, utterances }, { voices, numSpeakers: 2, onWarning: (m) => warned.push(m) });
  assert.match(warned.join('\n'), /Разметка — как у AssemblyAI, спикеров в ней 3: лишних можно объединить, дав им одно имя\./);
});

test('runTranscription: Ctrl+C во время сверки прерывает только её — оплаченная расшифровка сохраняется', async () => {
  const { done, embed } = lateChange();
  const warned = [];
  let calls = 0;
  const voices = async () => ({
    embed: async (...a) => {
      if (++calls === 5) process.emit('SIGINT'); // обработчик ставит makeTmp; без отмены он бы завершил процесс
      return embed(...a);
    },
  });
  const { out, md } = await runAssembly(done, { voices, numSpeakers: 2, onWarning: (m) => warned.push(m) });
  assert.ok(out);
  assert.equal(calls, 5);
  assert.match(md, /Нет, не надо\. Возьму две порции\.\n/); // разметка AssemblyAI
  assert.match(warned.join('\n'), /Спикеры не сверены по голосу: прервано\./);
});

test('describeVoiceCheck: говорит, что именно проверено', () => {
  const say = (x) => describeVoiceCheck({ found: 2, speakers: 2, moved: 0, words: 1000, checked: true, ...x });
  assert.equal(say({}), 'слова на своих местах');
  assert.equal(say({ moved: 41 }), 'другому человеку передано 4 % слов');
  assert.equal(say({ moved: 3 }), 'другому человеку передано меньше 1 % слов');
  assert.equal(say({ found: 7, moved: 41 }), 'меток было 7, людей 2, другому человеку передано 4 % слов');
  assert.equal(say({ checked: false }), 'голоса не различить, слова — как у AssemblyAI');
  assert.equal(say({ found: 3, checked: false }), 'меток было 3, людей 2, голоса не различить, слова — как у AssemblyAI');
});

// lang: 'auto' — язык определяет AssemblyAI. Определению тоже нужна stt-3-7 (иначе русский уйдёт
// на universal-2), поэтому встроенные модели и словарь уходят и в этом случае.
test('runTranscription: AssemblyAI — lang auto включает language_detection и оставляет встроенный словарь', async () => {
  const { calls } = await runAssembly(DIALOG, { lang: 'auto' });
  assert.equal(calls.submitBody.language_detection, true);
  assert.ok(!('language_code' in calls.submitBody));
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ASSEMBLY_KEYTERMS);
});

test('runTranscription: AssemblyAI — переопределения из конфига; с явным другим языком встроенного словаря нет', async () => {
  const { calls } = await runAssembly(DIALOG, { speechModels: [], keyterms: ['собес'], replacements: [] });
  assert.equal(calls.submitBody.language_code, 'ru');
  assert.ok(!('speech_models' in calls.submitBody));
  assert.deepEqual(calls.submitBody.keyterms_prompt, ['собес']);
  const explicit = await runAssembly(DIALOG, { lang: 'en' });
  assert.equal(explicit.calls.submitBody.language_code, 'en');
  assert.ok(!('language_detection' in explicit.calls.submitBody));
  assert.ok(!('speech_models' in explicit.calls.submitBody));
  assert.ok(!('keyterms_prompt' in explicit.calls.submitBody));
});

test('runTranscription: неверное правило замены — ошибка до конвертации и загрузки', async () => {
  const { calls, out } = await runAssembly(DIALOG, { extraReplacements: [{ from: 'клод' }] });
  assert.equal(out, null);
  assert.equal(calls.fetches, 0);
});

// В тихом режиме (`-q`) консоль молчит: без onWarning о том, что запись ушла на запасную модель
// с вдвое большим числом ошибок, не узнал бы никто — файл сохранён, код выхода 0.
test('runTranscription: в тихом режиме предупреждение приходит через onWarning', async () => {
  const warnings = [];
  const { out } = await runAssembly({ ...DIALOG, speech_model_used: 'universal-2' }, { onWarning: m => warnings.push(m) });
  assert.ok(out, 'файл сохранён');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /запасная модель universal-2/);
  // Без повода предупреждений нет.
  const quietOk = [];
  await runAssembly(DIALOG, { onWarning: m => quietOk.push(m) });
  assert.deepEqual(quietOk, []);
});

test('runTranscription: русская запись на universal-2 — предупреждение в консоли', async () => {
  const { md, printed } = await runAssembly({ ...DIALOG, speech_model_used: 'universal-2' }, { quiet: false });
  assert.match(md, /> Модель: universal-2\n/);
  assert.ok(printed.some(l => l.includes('запасная модель universal-2')), printed.join('\n'));
  const ok = await runAssembly(DIALOG, { quiet: false });
  assert.ok(!ok.printed.some(l => l.includes('universal-2')));
});
