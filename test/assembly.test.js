import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { transcribeAssembly, uploadAssembly, isDiarizationCollapsed, attachFragments } from '../assembly.js';
import { transcribeToUtterances, transcribeFile, isRussianOnUniversal2, UNIVERSAL2_WARNING } from '../engine.js';
import { ASSEMBLY_KEYTERMS, ASSEMBLY_REPLACEMENTS } from '../vocabulary.js';

// Поллинг AssemblyAI: дедлайн, r.ok, ретраи транзиентных сбоев БЕЗ пересабмита
// job (job биллится — перезаливка = двойной счёт). Всё на фейковом fetch.

const realFetch = globalThis.fetch;
let dir, audio;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'assembly-test-'));
  audio = join(dir, 'a.opus');
  writeFileSync(audio, 'fake-audio-bytes');
});

after(() => {
  globalThis.fetch = realFetch;
  rmSync(dir, { recursive: true, force: true });
});

const res = (status, body, headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  json: async () => body,
  text: async () => JSON.stringify(body),
  headers: { get: (name) => headers[name.toLowerCase()] ?? null },
});

async function drainBody(body) {
  if (!body?.[Symbol.asyncIterator]) return;
  for await (const _ of body) {}
}

// Фейковый API: счётчики вызовов + настраиваемая последовательность ответов поллинга.
// pollScript — массив функций () => Promise<response> | throw; исчерпался → completed.
function fakeApi(script = {}) {
  const pollScript = Array.isArray(script) ? script : (script.pollScript || []);
  const uploadScript = Array.isArray(script) ? [] : (script.uploadScript || []);
  const submitScript = Array.isArray(script) ? [] : (script.submitScript || []);
  const uploadUrl = Array.isArray(script) ? 'https://u' : (script.uploadUrl || 'https://u');
  const paragraphsScript = Array.isArray(script) ? [] : (script.paragraphsScript || []);
  const calls = { upload: 0, submit: 0, poll: 0, paragraphs: 0, submitBody: null, submitBodies: [] };
  globalThis.fetch = async (url, opts = {}) => {
    if (url.endsWith('/upload')) {
      calls.upload++;
      assert.equal(opts.duplex, 'half');
      assert.equal(opts.headers['content-length'], '16');
      assert.equal(typeof opts.body?.pipe, 'function');
      await drainBody(opts.body);
      const step = uploadScript.shift();
      if (step) return step(opts);
      return res(200, { upload_url: uploadUrl });
    }
    if (url.endsWith('/transcript') && opts.method === 'POST') {
      calls.submit++;
      calls.submitBody = JSON.parse(opts.body);
      calls.submitBodies.push(calls.submitBody);
      const step = submitScript.shift();
      if (step) return step(opts);
      return res(200, { id: `job${calls.submit}` });
    }
    if (url.endsWith('/paragraphs')) {
      calls.paragraphs++;
      const step = paragraphsScript.shift();
      if (step) return step();
      return res(200, { paragraphs: [] });
    }
    calls.poll++;
    const step = pollScript.shift();
    if (step) return step();
    return res(200, {
      status: 'completed',
      audio_duration: 10,
      // Текст как у настоящего ответа (format_text по умолчанию): с заглавной и со знаком на
      // конце. Иначе «привет» перед «здравствуйте» — обрывок, и engine влил бы его в чужую фразу.
      utterances: [
        { speaker: 'A', start: 0, end: 2000, text: 'Привет.' },
        { speaker: 'B', start: 2000, end: 4000, text: 'Здравствуйте.' },
      ],
    });
  };
  return calls;
}

const OPTS = { apiKey: 'k', pollIntervalMs: 1, pollTimeoutMs: 5000 };

test('happy path: буквы A/B сохраняются, мс → сек, ровно 1 upload + 1 submit', async () => {
  const calls = fakeApi([() => res(200, { status: 'processing' })]);
  const r = await transcribeAssembly(audio, OPTS);
  assert.deepEqual(r.utterances.map(u => u.speaker), ['A', 'B']);
  assert.equal(r.utterances[0].end, 2); // 2000 мс → 2 сек
  assert.equal(r.speakers, 2);
  assert.equal(calls.upload, 1);
  assert.equal(calls.submit, 1);
});

test('detectLanguage=true отправляет language_detection без language_code', async () => {
  const calls = fakeApi();
  await transcribeAssembly(audio, { ...OPTS, detectLanguage: true, lang: 'ru' });
  assert.equal(calls.submitBody.language_detection, true);
  assert.ok(!('language_code' in calls.submitBody));
  assert.equal(calls.submitBody.speaker_labels, true);
});

test('detectLanguage=false отправляет явный language_code без language_detection', async () => {
  const calls = fakeApi();
  await transcribeAssembly(audio, { ...OPTS, detectLanguage: false, lang: 'en' });
  assert.equal(calls.submitBody.language_code, 'en');
  assert.ok(!('language_detection' in calls.submitBody));
});

test('speechModels и keyterms уходят в запрос как speech_models и keyterms_prompt', async () => {
  const calls = fakeApi();
  await transcribeAssembly(audio, {
    ...OPTS,
    speechModels: ['assemblyai-stt-3-7', 'universal-2'],
    keyterms: ['собес', 'product-market fit'],
  });
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ['собес', 'product-market fit']);
});

test('без speechModels и keyterms модель и словарь в запрос не попадают', async () => {
  const calls = fakeApi();
  await transcribeAssembly(audio, { ...OPTS, speechModels: [], keyterms: [] });
  assert.ok(!('speech_models' in calls.submitBody));
  assert.ok(!('keyterms_prompt' in calls.submitBody));
  await transcribeAssembly(audio, OPTS);
  assert.ok(!('speech_models' in calls.submitBody));
  assert.ok(!('keyterms_prompt' in calls.submitBody));
  // null вместо списка — не повод упасть уже после загрузки аудио.
  await transcribeAssembly(audio, { ...OPTS, speechModels: null, keyterms: null });
  assert.ok(!('speech_models' in calls.submitBody));
  assert.ok(!('keyterms_prompt' in calls.submitBody));
});

test('speechModels и keyterms независимы: один параметр не тянет в запрос другой', async () => {
  const calls = fakeApi();
  await transcribeAssembly(audio, { ...OPTS, speechModels: ['assemblyai-stt-3-7'] });
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7']);
  assert.ok(!('keyterms_prompt' in calls.submitBody));
  await transcribeAssembly(audio, { ...OPTS, keyterms: ['собес'] });
  assert.deepEqual(calls.submitBody.keyterms_prompt, ['собес']);
  assert.ok(!('speech_models' in calls.submitBody));
});

test('speechModel — модель, которой запись распознана на самом деле', async () => {
  fakeApi([() => res(200, {
    status: 'completed',
    audio_duration: 4,
    speech_model_used: 'universal-2',
    utterances: [{ speaker: 'A', start: 0, end: 2000, text: 'привет' }],
  })]);
  const used = await transcribeAssembly(audio, { ...OPTS, speechModels: ['assemblyai-stt-3-7', 'universal-2'] });
  assert.equal(used.speechModel, 'universal-2');

  fakeApi(); // ответ без speech_model_used
  const unknown = await transcribeAssembly(audio, OPTS);
  assert.equal(unknown.speechModel, '');
});

test('транзиентные 5xx/сетевые сбои поллинга переживаются БЕЗ пересабмита job', async () => {
  const calls = fakeApi([
    () => res(503, {}),
    () => { throw new Error('socket hang up'); },
    () => res(429, {}),
    () => res(200, { status: 'processing' }),
  ]);
  const r = await transcribeAssembly(audio, OPTS);
  assert.equal(r.speakers, 2);
  assert.equal(calls.upload, 1, 'аудио НЕ перезаливалось');
  assert.equal(calls.submit, 1, 'job НЕ пересабмитился');
});

test('upload retry: 503 → 200 без падения', async () => {
  const calls = fakeApi({ uploadScript: [() => res(503, { error: 'busy' })] });
  const r = await transcribeAssembly(audio, { ...OPTS, retryBaseMs: 0 });
  assert.equal(r.speakers, 2);
  assert.equal(calls.upload, 2);
  assert.equal(calls.submit, 1);
});

test('submit 429/503 не ретраится, чтобы не создать второй billable job', async () => {
  for (const status of [429, 503]) {
    const calls = fakeApi({ submitScript: [() => res(status, { error: 'busy' }, { 'retry-after': '0' })] });
    await assert.rejects(
      () => transcribeAssembly(audio, { ...OPTS, retryBaseMs: 0 }),
      new RegExp(`AssemblyAI submit \\(${status}\\)`)
    );
    assert.equal(calls.upload, 1);
    assert.equal(calls.submit, 1);
  }
});

test('upload 401 помечается isAuthError + provider=assembly', async () => {
  fakeApi({ uploadScript: [() => res(401, { error: 'bad key' })] });
  await assert.rejects(
    () => uploadAssembly(audio, { apiKey: 'bad', retryBaseMs: 0 }),
    e => e?.isAuthError === true && e?.provider === 'assembly'
  );
});

test('submit 401 помечается isAuthError + provider=assembly', async () => {
  const calls = fakeApi({ submitScript: [() => res(401, { error: 'bad key' })] });
  await assert.rejects(
    () => transcribeAssembly(audio, { ...OPTS, retryBaseMs: 0 }),
    e => e?.isAuthError === true && e?.provider === 'assembly'
  );
  assert.equal(calls.upload, 1);
  assert.equal(calls.submit, 1);
});

test('K1: uploadUrl переиспользуется — upload один, submit два', async () => {
  const calls = fakeApi({ uploadUrl: 'https://cached-upload' });
  const uploadUrl = await uploadAssembly(audio, { apiKey: 'k', retryBaseMs: 0 });
  await transcribeAssembly(audio, { ...OPTS, uploadUrl, retryBaseMs: 0 });
  await transcribeAssembly(audio, { ...OPTS, uploadUrl, speakersExpected: 2, retryBaseMs: 0 });
  assert.equal(uploadUrl, 'https://cached-upload');
  assert.equal(calls.upload, 1);
  assert.equal(calls.submit, 2);
  assert.deepEqual(calls.submitBodies.map(b => b.audio_url), ['https://cached-upload', 'https://cached-upload']);
  assert.equal(calls.submitBodies[0].speakers_expected, undefined);
  assert.equal(calls.submitBodies[1].speakers_expected, 2);
});

test('engine transcribeToUtterances: uploadUrl пропускает upload и input', async () => {
  const calls = fakeApi();
  const r = await transcribeToUtterances({
    uploadUrl: 'https://cached-engine',
    apiKey: 'k',
    pollIntervalMs: 1,
    pollTimeoutMs: 5000,
    retryBaseMs: 0,
  });
  assert.equal(r.speakers, 2);
  assert.equal(calls.upload, 0);
  assert.equal(calls.submit, 1);
  assert.equal(calls.submitBody.audio_url, 'https://cached-engine');
});

test('upload AbortError мапится в понятный timeout', async () => {
  globalThis.fetch = async () => {
    throw Object.assign(new Error('aborted'), { name: 'AbortError' });
  };
  await assert.rejects(
    () => transcribeAssembly(audio, { ...OPTS, retryBaseMs: 0 }),
    /таймаут запроса к AssemblyAI upload/
  );
});

test('поллинг сдаётся после серии сбоев подряд (не вечный ретрай)', async () => {
  const calls = fakeApi(Array.from({ length: 20 }, () => () => { throw new Error('ECONNRESET'); }));
  await assert.rejects(() => transcribeAssembly(audio, OPTS), /не восстановился после \d+ сбоев/);
  assert.equal(calls.submit, 1);
  assert.ok(calls.poll <= 7, `поллов было ${calls.poll} — ретраи ограничены`);
});

test('вечный processing обрывается дедлайном (не бесконечный цикл)', async () => {
  fakeApi(Array.from({ length: 10000 }, () => () => res(200, { status: 'processing' })));
  await assert.rejects(
    () => transcribeAssembly(audio, { ...OPTS, pollTimeoutMs: 40 }),
    /не завершился за \d+ мин/
  );
});

test('невосстановимый 4xx на поллинге падает сразу, без ретраев', async () => {
  const calls = fakeApi(Array.from({ length: 10 }, () => () => res(401, { error: 'bad key' })));
  await assert.rejects(
    () => transcribeAssembly(audio, OPTS),
    e => e?.isAuthError === true && e?.provider === 'assembly' && /AssemblyAI poll/.test(e.message)
  );
  assert.equal(calls.poll, 1, 'ровно один полл — 401 не ретраится');
});

test('status=error от AssemblyAI пробрасывается с текстом', async () => {
  fakeApi([() => res(200, { status: 'error', error: 'audio too short' })]);
  await assert.rejects(() => transcribeAssembly(audio, OPTS), /audio too short/);
});

// ─── Схлопнувшаяся диаризация → абзацы ──────────────────────────────────────
// AssemblyAI на длинных записях иногда отдаёт одного спикера и одну utterance
// на весь файл: транскрипт становится стеной текста с единственным таймстампом.
// Абзацы того же job'а повторно не биллятся, поэтому берём их.

const collapsed = (duration, utterances) => () => res(200, {
  status: 'completed', audio_duration: duration, utterances,
});
const ONE_UTTERANCE = [{ speaker: 'A', start: 20011, end: 5399842, text: 'вся запись одним куском' }];

test('isDiarizationCollapsed: один спикер + редкие реплики на длинной записи', () => {
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, 5401), true);
});

test('isDiarizationCollapsed: короткая запись и пустой список не считаются схлопнувшимися', () => {
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, 60), false);
  assert.equal(isDiarizationCollapsed([], 5401), false);
});

test('isDiarizationCollapsed: диалог и плотный монолог не трогаем', () => {
  const dialogue = [{ speaker: 'A' }, { speaker: 'B' }];
  assert.equal(isDiarizationCollapsed(dialogue, 5401), false);
  const dense = Array.from({ length: 250 }, () => ({ speaker: 'A' }));
  assert.equal(isDiarizationCollapsed(dense, 5401), false);
});

test('схлопнувшаяся диаризация: реплики берутся из абзацев, метка спикера сохраняется', async () => {
  const calls = fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    paragraphsScript: [() => res(200, { paragraphs: [
      { start: 20011, end: 37000, text: 'первый абзац' },
      { start: 37000, end: 56000, text: 'второй абзац' },
      { start: 56000, end: 81000, text: '  ' },
    ] })],
  });
  const r = await transcribeAssembly(audio, OPTS);
  assert.equal(calls.paragraphs, 1);
  assert.equal(calls.submit, 1);            // повторной (платной) транскрипции нет
  assert.equal(r.diarizationFallback, true);
  assert.equal(r.utterances.length, 2);     // пустой абзац отброшен
  assert.equal(r.utterances[0].start, 20.011);
  assert.equal(r.utterances[1].transcript, 'второй абзац');
  assert.deepEqual([...new Set(r.utterances.map(u => u.speaker))], ['A']);
  assert.equal(r.duration, 5401);
});

test('абзацы недоступны → транскрипт не теряем, падения нет', async () => {
  const calls = fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    paragraphsScript: [
      () => res(500, { error: 'boom' }),
      () => res(500, { error: 'boom' }),
      () => res(500, { error: 'boom' }),
    ],
  });
  const r = await transcribeAssembly(audio, { ...OPTS, retryBaseMs: 1 });
  assert.equal(calls.paragraphs, 3);
  assert.equal(r.diarizationFallback, false);
  assert.equal(r.utterances.length, 1);
  assert.equal(r.utterances[0].transcript, 'вся запись одним куском');
});

test('абзацев не больше, чем реплик → остаёмся на репликах', async () => {
  fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    paragraphsScript: [() => res(200, { paragraphs: [{ start: 0, end: 10, text: 'один' }] })],
  });
  const r = await transcribeAssembly(audio, OPTS);
  assert.equal(r.diarizationFallback, false);
  assert.equal(r.utterances[0].transcript, 'вся запись одним куском');
});

test('нормальный диалог: за абзацами не ходим', async () => {
  const calls = fakeApi([() => res(200, { status: 'processing' })]);
  const r = await transcribeAssembly(audio, OPTS);
  assert.equal(calls.paragraphs, 0);
  assert.equal(r.diarizationFallback, false);
  assert.equal(r.speakers, 2);
});

test('isDiarizationCollapsed: оба порога binding — 119 с нет, 120 с да', () => {
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, 119), false); // короче минимума
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, 120), true);
  // плотность: 3 реплики на 180 с — это ровно одна в минуту, уже не схлопнулось
  const three = [{ speaker: 'A' }, { speaker: 'A' }, { speaker: 'A' }];
  assert.equal(isDiarizationCollapsed(three, 180), false);
  assert.equal(isDiarizationCollapsed(three.slice(0, 2), 180), true);
});

test('isDiarizationCollapsed: без длительности не гадаем', () => {
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, undefined), false);
  assert.equal(isDiarizationCollapsed(ONE_UTTERANCE, 0), false);
});

test('усечённые абзацы не подменяют оплаченный транскрипт', async () => {
  fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    // Формально абзацев больше (2 > 1), но текста в них почти нет — это обрезок.
    paragraphsScript: [() => res(200, { paragraphs: [
      { start: 0, end: 1000, text: 'вся' },
      { start: 1000, end: 2000, text: 'запись' },
    ] })],
  });
  const r = await transcribeAssembly(audio, OPTS);
  assert.equal(r.diarizationFallback, false);
  assert.equal(r.utterances.length, 1);
  assert.equal(r.utterances[0].transcript, 'вся запись одним куском');
});

test('404 на абзацах не ретраится', async () => {
  const calls = fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    paragraphsScript: [() => res(404, { error: 'not found' })],
  });
  const r = await transcribeAssembly(audio, { ...OPTS, retryBaseMs: 1 });
  assert.equal(calls.paragraphs, 1);
  assert.equal(r.diarizationFallback, false);
});

test('diarizationFallback доходит до transcribeToUtterances', async () => {
  fakeApi({
    pollScript: [collapsed(5401, ONE_UTTERANCE)],
    paragraphsScript: [() => res(200, { paragraphs: [
      { start: 20011, end: 37000, text: 'первый абзац подлиннее' },
      { start: 37000, end: 56000, text: 'второй абзац подлиннее' },
    ] })],
  });
  const r = await transcribeToUtterances({ uploadUrl: 'https://u', apiKey: 'k', pollIntervalMs: 1 });
  assert.equal(r.diarizationFallback, true);
  assert.equal(r.utterances.length, 2);
});

test('нормальный диалог: diarizationFallback=false доходит до transcribeToUtterances', async () => {
  fakeApi();
  const r = await transcribeToUtterances({ uploadUrl: 'https://u', apiKey: 'k', pollIntervalMs: 1 });
  assert.equal(r.diarizationFallback, false);
  assert.equal(r.speakers, 2);
});

// ─── Обрывки, замены, модели и словарь по умолчанию ─────────────────────

const U = (speaker, start, transcript) => ({ speaker, start, end: start + 1, transcript });

test('attachFragments: обрывок без знака перед чужой фразой со строчной уходит в неё', () => {
  const out = attachFragments([U('A', 0, 'Да, ну.'), U('B', 5, 'Если'), U('A', 6, 'всё будет cool, то да.')]);
  assert.deepEqual(out, [U('A', 0, 'Да, ну.'), { speaker: 'A', start: 5, end: 7, transcript: 'Если всё будет cool, то да.' }]);
});

test('attachFragments: обрывок перед обрывком («Мы нашли» / «себе» / «новую Катю, которую…»)', () => {
  const out = attachFragments([U('B', 17, 'Мы нашли'), U('A', 18, 'себе'), U('B', 18.5, 'новую Катю, которую давно искали.')]);
  // «себе» ушло к B; «Мы нашли» — тот же спикер B, склеит assembleMarkdown.
  assert.deepEqual(out.map(u => [u.speaker, u.transcript]), [['B', 'Мы нашли'], ['B', 'себе новую Катю, которую давно искали.']]);
});

test('attachFragments: без каскада — короткая реплика обрывок не принимает', () => {
  const chain = [U('A', 0, 'Ну'), U('B', 1, 'да'), U('A', 2, 'нет'), U('B', 3, 'конечно.')];
  assert.deepEqual(attachFragments(chain), chain);
  const short = [U('A', 0, 'Если'), U('B', 1, 'всё будет cool.')]; // три слова — не больше порога
  assert.deepEqual(attachFragments(short), short);
});

test('attachFragments: знак на конце (и перед кавычкой/скобкой), свой спикер, не строчная — не трогаем', () => {
  const long = 'вот так мы и живём';
  const cases = [
    [U('A', 0, 'Да.'), U('B', 1, long)],
    [U('A', 0, '«Да.»'), U('B', 1, long)],
    [U('A', 0, 'Правда?"'), U('B', 1, long)],
    [U('A', 0, '(ну да…)'), U('B', 1, long)],
    [U('A', 0, 'ну'), U('A', 1, long)],
    [U('A', 0, 'ну'), U('B', 1, 'Вот так мы и живём')],
    [U('A', 0, 'ну'), U('B', 1, '5 минут и всё готово')],
    [U('A', 0, 'ну'), U('B', 1, '«вот» так мы и живём')],
    [U('A', 0, 'раз два три четыре'), U('B', 1, long)],
    [U('A', 0, ''), U('B', 1, long)],
  ];
  for (const utts of cases) assert.deepEqual(attachFragments(utts), utts, utts[0].transcript + ' / ' + utts[1].transcript);
  assert.deepEqual(attachFragments([]), []);
});

const FRAGMENTED = {
  status: 'completed', audio_duration: 9, language_code: 'ru',
  utterances: [
    { speaker: 'A', start: 0, end: 900, text: 'Если' },
    { speaker: 'B', start: 900, end: 3000, text: 'хармози прав во всём, как обычно.' },
  ],
};

test('transcribeAssembly: без mergeFragments/replacements текст как раньше (обратная совместимость)', async () => {
  fakeApi([() => res(200, FRAGMENTED)]);
  const r = await transcribeAssembly(audio, OPTS);
  assert.deepEqual(r.utterances.map(u => u.transcript), ['Если', 'хармози прав во всём, как обычно.']);
  assert.equal(r.replacements, 0);
  assert.equal(r.language, 'ru');
});

test('transcribeAssembly: mergeFragments и replacements применяются к репликам', async () => {
  fakeApi([() => res(200, { ...FRAGMENTED, language_code: undefined })]);
  const r = await transcribeAssembly(audio, { ...OPTS, mergeFragments: true, replacements: ASSEMBLY_REPLACEMENTS });
  assert.deepEqual(r.utterances, [{ speaker: 'B', start: 0, end: 3, transcript: 'Если Хормози прав во всём, как обычно.' }]);
  assert.equal(r.speakers, 1);
  assert.equal(r.replacements, 1);
  assert.equal(r.language, '');
});

// Замер 23.12.2026 судьёй по голосу (20 записей, stt-3-7): из 33 обрывков, которые правило перенесло
// следующему спикеру, в 25 слова на самом деле говорил тот, у кого их забрали, в 7 — новый спикер.
// У stt-3-7 границы реплик точные, перенос их только портит. У запасной universal-2 правило помогало
// (замер 06.12.2026), поэтому для неё оно остаётся.
test('transcribeAssembly: mergeFragments не трогает реплики stt-3-7, а у запасной модели обрывки переносит', async () => {
  fakeApi([() => res(200, { ...FRAGMENTED, speech_model_used: 'assemblyai-stt-3-7' })]);
  const main = await transcribeAssembly(audio, { ...OPTS, mergeFragments: true, replacements: ASSEMBLY_REPLACEMENTS });
  assert.deepEqual(main.utterances.map(u => [u.speaker, u.transcript]), [['A', 'Если'], ['B', 'Хормози прав во всём, как обычно.']]);
  assert.equal(main.replacements, 1); // замены работают как раньше

  fakeApi([() => res(200, { ...FRAGMENTED, speech_model_used: 'universal-2' })]);
  const fallback = await transcribeAssembly(audio, { ...OPTS, mergeFragments: true });
  assert.deepEqual(fallback.utterances.map(u => [u.speaker, u.transcript]), [['B', 'Если хармози прав во всём, как обычно.']]);
});

// relabel — сверка спикеров по голосу (voices.js), её передаёт CLI. Слова ответа — с меткой и временем.
const WORDED = {
  status: 'completed', audio_duration: 9, speech_model_used: 'assemblyai-stt-3-7', language_code: 'ru',
  utterances: [
    { speaker: 'B', start: 0, end: 2000, text: 'Да. Смотри, хармози' },
    { speaker: 'A', start: 2000, end: 3000, text: 'прав.' },
  ],
  words: [
    { text: 'Да.', start: 0, end: 500, speaker: 'B', confidence: 0.9 },
    { text: 'Смотри,', start: 900, end: 1500, speaker: 'B', confidence: 0.9 },
    { text: 'хармози', start: 1500, end: 2000, speaker: 'B', confidence: 0.9 },
    { text: 'прав.', start: 2000, end: 3000, speaker: 'A', confidence: 0.9 },
  ],
};

test('transcribeAssembly: relabel получает слова в секундах, его реплики идут в результат', async () => {
  fakeApi([() => res(200, WORDED)]);
  const seen = [];
  const relabel = async (words, opts) => {
    seen.push([words, opts]);
    return {
      utterances: [
        { speaker: 'B', start: 0, end: 0.5, transcript: 'Да.' },
        { speaker: 'A', start: 0.9, end: 3, transcript: 'Смотри, хармози прав.' },
      ],
      found: 2, speakers: 2, moved: 2,
    };
  };
  const r = await transcribeAssembly(audio, { ...OPTS, speakersExpected: 2, relabel, mergeFragments: true, replacements: ASSEMBLY_REPLACEMENTS });
  assert.deepEqual(seen[0][0][1], { text: 'Смотри,', speaker: 'B', start: 0.9, end: 1.5 });
  assert.deepEqual(seen[0][1], { speakers: 2 });
  // Замены по словарю применяются уже к новым репликам.
  assert.deepEqual(r.utterances.map(u => [u.speaker, u.transcript]), [['B', 'Да.'], ['A', 'Смотри, Хормози прав.']]);
  assert.equal(r.replacements, 1);
  assert.deepEqual(r.voiceCheck, { found: 2, speakers: 2, moved: 2, words: 4 });
});

test('transcribeAssembly: с relabel число людей — нижняя граница, без него — точное число, как раньше', async () => {
  const relabel = async () => null;
  let calls = fakeApi([() => res(200, WORDED)]);
  await transcribeAssembly(audio, { ...OPTS, speakersExpected: 2, relabel });
  assert.deepEqual(calls.submitBody.speaker_options, { min_speakers_expected: 2 });
  assert.ok(!('speakers_expected' in calls.submitBody)); // вместе AssemblyAI их не принимает

  calls = fakeApi([() => res(200, WORDED)]);
  await transcribeAssembly(audio, { ...OPTS, speakersExpected: 2 });
  assert.equal(calls.submitBody.speakers_expected, 2);
  assert.ok(!('speaker_options' in calls.submitBody));

  // Число не задано или говорит один — сводить нечего.
  calls = fakeApi([() => res(200, WORDED), () => res(200, WORDED)]);
  await transcribeAssembly(audio, { ...OPTS, relabel });
  await transcribeAssembly(audio, { ...OPTS, speakersExpected: 1, relabel });
  assert.ok(!('speaker_options' in calls.submitBodies[0]) && !('speakers_expected' in calls.submitBodies[0]));
  assert.equal(calls.submitBodies[1].speakers_expected, 1);
});

test('transcribeAssembly: сбой relabel не стоит транскрипта — реплики AssemblyAI и причина в результате', async () => {
  fakeApi([() => res(200, WORDED)]);
  const r = await transcribeAssembly(audio, { ...OPTS, relabel: async () => { throw new Error('модель не загрузилась'); } });
  assert.deepEqual(r.utterances.map(u => u.transcript), ['Да. Смотри, хармози', 'прав.']);
  assert.deepEqual(r.voiceCheck, { error: 'модель не загрузилась' });
});

test('transcribeAssembly: слова не складываются в текст реплик — сверка не берётся, текст не меняется', async () => {
  let called = 0;
  const relabel = async () => { called++; return null; };
  const broken = [
    { ...WORDED, words: WORDED.words.slice(1) },                                             // слово потерялось
    { ...WORDED, words: WORDED.words.map((w, i) => (i === 1 ? { ...w, speaker: null } : w)) }, // слово без спикера
    { ...WORDED, words: undefined },
  ];
  for (const answer of broken) {
    fakeApi([() => res(200, answer)]);
    const r = await transcribeAssembly(audio, { ...OPTS, speakersExpected: 2, relabel });
    assert.deepEqual(r.utterances.map(u => u.transcript), ['Да. Смотри, хармози', 'прав.']);
    assert.match(r.voiceCheck.error, /не складываются/);
  }
  assert.equal(called, 0);
});

test('transcribeAssembly: сверять нечего или relabel не передан — реплики как есть, voiceCheck пуст', async () => {
  fakeApi([() => res(200, WORDED)]);
  const nothing = await transcribeAssembly(audio, { ...OPTS, relabel: async () => null });
  assert.equal(nothing.utterances.length, 2);
  assert.equal(nothing.voiceCheck, null);

  fakeApi([() => res(200, WORDED)]);
  assert.equal((await transcribeAssembly(audio, OPTS)).voiceCheck, null);

  // Диаризация схлопнулась, реплики взяты из абзацев: спикер один, сверять нечего.
  let called = 0;
  fakeApi({
    pollScript: [() => res(200, { status: 'completed', audio_duration: 600, utterances: [{ speaker: 'A', start: 0, end: 600000, text: 'Первый абзац записи. Второй абзац записи.' }], words: WORDED.words })],
    paragraphsScript: [() => res(200, { paragraphs: [{ start: 0, end: 1000, text: 'Первый абзац записи.' }, { start: 1000, end: 2000, text: 'Второй абзац записи.' }] })],
  });
  const flat = await transcribeAssembly(audio, { ...OPTS, relabel: async () => { called++; return null; } });
  assert.equal(flat.diarizationFallback, true);
  assert.equal(called, 0);
});

test('engine transcribeToUtterances: relabel доходит до AssemblyAI', async () => {
  const calls = fakeApi([() => res(200, WORDED)]);
  const r = await transcribeToUtterances({ uploadUrl: 'https://u', apiKey: 'k', pollIntervalMs: 1, speakersExpected: 3, relabel: async () => null });
  assert.deepEqual(calls.submitBody.speaker_options, { min_speakers_expected: 3 });
  assert.equal(r.voiceCheck, null);
});

test('transcribeAssembly: неверное правило замены падает до загрузки аудио', async () => {
  const calls = fakeApi();
  await assert.rejects(transcribeAssembly(audio, { ...OPTS, replacements: [{ from: '(', to: 'x' }] }), /неверное регулярное выражение/);
  assert.equal(calls.upload, 0);
  assert.equal(calls.submit, 0);
});

const IN_LINKEDIN = {
  status: 'completed', audio_duration: 9, speech_model_used: 'assemblyai-stt-3-7', language_code: 'ru',
  utterances: [
    { speaker: 'A', start: 0, end: 900, text: 'Мы в' },
    { speaker: 'B', start: 900, end: 3000, text: 'линкедыне сидим целыми днями.' },
  ],
};
const ENGINE = { uploadUrl: 'https://u', apiKey: 'k', pollIntervalMs: 1 };

test('engine transcribeToUtterances: по умолчанию stt-3-7 + словарь, явный ru, замены; реплики stt-3-7 — как есть', async () => {
  const calls = fakeApi([() => res(200, IN_LINKEDIN)]);
  const r = await transcribeToUtterances(ENGINE);
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ASSEMBLY_KEYTERMS);
  assert.equal(calls.submitBody.language_code, 'ru');
  assert.ok(!('language_detection' in calls.submitBody));
  // Обрывок «Мы в» остаётся у своего спикера: границы реплик stt-3-7 точнее правила переноса.
  assert.deepEqual(r.utterances.map(u => [u.speaker, u.transcript]), [['A', 'Мы в'], ['B', 'LinkedIn сидим целыми днями.']]);
  assert.equal(r.speechModel, 'assemblyai-stt-3-7');
  assert.equal(r.language, 'ru');
  assert.equal(r.replacements, 1);
});

test('engine transcribeToUtterances: null — тоже встроенный словарь, а не модели аккаунта', async () => {
  const calls = fakeApi([() => res(200, IN_LINKEDIN)]);
  const r = await transcribeToUtterances({ ...ENGINE, speechModels: null, keyterms: null, replacements: null });
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ASSEMBLY_KEYTERMS);
  assert.equal(r.replacements, 1);
});

test('engine transcribeToUtterances: явный другой язык — без встроенного словаря; у запасной модели обрывки переносятся', async () => {
  const calls = fakeApi([() => res(200, { ...IN_LINKEDIN, language_code: 'en', speech_model_used: 'universal-2' })]);
  const r = await transcribeToUtterances({ ...ENGINE, lang: 'en' });
  assert.equal(calls.submitBody.language_code, 'en');
  assert.ok(!('speech_models' in calls.submitBody));
  assert.ok(!('keyterms_prompt' in calls.submitBody));
  assert.deepEqual(r.utterances.map(u => u.transcript), ['Мы в линкедыне сидим целыми днями.']);
  assert.equal(r.replacements, 0);
});

test('engine transcribeToUtterances: автоопределение — встроенный словарь (нужна stt-3-7)', async () => {
  const calls = fakeApi([() => res(200, IN_LINKEDIN)]);
  await transcribeToUtterances({ ...ENGINE, lang: 'en', detectLanguage: true });
  assert.equal(calls.submitBody.language_detection, true);
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7', 'universal-2']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ASSEMBLY_KEYTERMS);
});

test('engine transcribeToUtterances: заданное явно уходит при любом языке, extra — поверх', async () => {
  const calls = fakeApi([() => res(200, IN_LINKEDIN)]);
  const r = await transcribeToUtterances({
    ...ENGINE, lang: 'en', speechModels: ['assemblyai-stt-3-7'], keyterms: ['GitHub'],
    replacements: [{ from: 'сидим', to: 'торчим' }], extraReplacements: [{ from: 'днями', to: 'сутками' }],
  });
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7']);
  assert.deepEqual(calls.submitBody.keyterms_prompt, ['GitHub']);
  // Свой список заменил встроенный («линкедыне» не тронут), extra добавились.
  assert.deepEqual(r.utterances.map(u => u.transcript), ['Мы в', 'линкедыне торчим целыми сутками.']);
  assert.equal(r.replacements, 2);
});

test('engine transcribeToUtterances: [] — модели и словарь не слать, обрывки и замены выключаются', async () => {
  const calls = fakeApi([() => res(200, IN_LINKEDIN)]);
  const r = await transcribeToUtterances({
    ...ENGINE, speechModels: [], keyterms: [], mergeFragments: false, replacements: [],
  });
  assert.ok(!('speech_models' in calls.submitBody));
  assert.ok(!('keyterms_prompt' in calls.submitBody));
  assert.deepEqual(r.utterances.map(u => u.transcript), ['Мы в', 'линкедыне сидим целыми днями.']);
});

test('engine transcribeToUtterances: свой словарь режется по лимитам AssemblyAI', async () => {
  const calls = fakeApi();
  const own = [...Array.from({ length: 205 }, (_, i) => `t${i}`), 'раз два три четыре пять шесть семь'];
  await transcribeToUtterances({ ...ENGINE, keyterms: own, speechModels: ['assemblyai-stt-3-7'] });
  assert.equal(calls.submitBody.keyterms_prompt.length, 200);
  assert.deepEqual(calls.submitBody.speech_models, ['assemblyai-stt-3-7']);
});

test('engine transcribeToUtterances: неверное правило — ошибка до загрузки, по файлу тоже', async () => {
  const calls = fakeApi();
  await assert.rejects(
    transcribeToUtterances({ input: audio, apiKey: 'k', pollIntervalMs: 1, extraReplacements: [{ from: 'клод' }] }),
    /Замена «клод»: нужна строка to/,
  );
  assert.equal(calls.upload, 0);
  assert.equal(calls.submit, 0);
});

test('engine: русская запись на universal-2 — предупреждение в журнал', async () => {
  fakeApi([() => res(200, {
    status: 'completed', audio_duration: 4, speech_model_used: 'universal-2', language_code: 'ru',
    utterances: [{ speaker: 'A', start: 0, end: 2000, text: 'Привет.' }],
  })]);
  const logs = [];
  const r = await transcribeToUtterances({ uploadUrl: 'https://u', apiKey: 'k', pollIntervalMs: 1, log: m => logs.push(m) });
  assert.equal(r.speechModel, 'universal-2');
  assert.ok(logs.includes(`внимание: ${UNIVERSAL2_WARNING}`));
});

test('isRussianOnUniversal2: только русский на universal-2', () => {
  assert.equal(isRussianOnUniversal2('universal-2', 'ru'), true);
  assert.equal(isRussianOnUniversal2('universal-2', 'ru_RU'), true);
  assert.equal(isRussianOnUniversal2('assemblyai-stt-3-7', 'ru'), false);
  assert.equal(isRussianOnUniversal2('universal-2', 'en'), false);
  assert.equal(isRussianOnUniversal2('', 'ru'), false);
  assert.equal(isRussianOnUniversal2(undefined, undefined), false);
});

test('engine transcribeFile: модель в шапке после длительности, поля результата', async () => {
  fakeApi([() => res(200, {
    status: 'completed', audio_duration: 65, speech_model_used: 'assemblyai-stt-3-7', language_code: 'ru',
    utterances: [{ speaker: 'A', start: 0, end: 2000, text: 'Привет.' }, { speaker: 'B', start: 2000, end: 4000, text: 'Здравствуйте.' }],
  })]);
  const r = await transcribeFile({ input: audio, apiKey: 'k', title: 'Созвон', pollIntervalMs: 1 });
  assert.ok(r.markdown.startsWith('# Созвон\n\n> Длительность: 1:05\n\n> Модель: assemblyai-stt-3-7\n\n**Speaker A** [00:00]\nПривет.\n'));
  assert.equal(r.speechModel, 'assemblyai-stt-3-7');
  assert.equal(r.speakers, 2);
});
