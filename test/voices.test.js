import { test } from 'node:test';
import assert from 'node:assert/strict';
import { relabelByVoice, speechUnits, utterancesFromWords } from '../voices.js';

// Искусственная запись: кто и что говорит на самом деле. Голос каждого — свой вектор; embed отдаёт
// смесь голосов, которые звучат в отрезке, как настоящая модель на стыке двух людей, и шум — такой,
// чтобы сходство отрезка со своим портретом было около 0,6, а с чужим — около нуля.
const VOICES = {
  борис: [1, 0, 0, 0], анна: [0, 1, 0, 0], виктор: [0, 0, 1, 0],
  // Тот же Борис в другой обстановке: сходство с обычным голосом 0,9, 0,75 и 0,3.
  'борис в машине': [0.9, 0, 0, 0.436],
  'борис на кухне': [0.75, 0, 0, -0.661],
  'борис на улице': [0.3, 0, 0, 0.954],
  'сестра анны': [0, 0.85, 0.527, 0],
  вера: [0, 0.58, 0.815, 0],
};
const DIM = 64;
const VOICE_SHARE = 0.6;

const norm = (v) => { const n = Math.hypot(...v); return n ? v.map((x) => x / n) : v; };
function noise(seed) {
  let x = (Math.round(seed * 1000) % 2147483646) + 1;
  return norm(Array.from({ length: DIM }, () => { x = (x * 48271) % 2147483647; return x / 2147483647 - 0.5; }));
}

// turns: [кто, метка провайдера, текст, пауза перед репликой]. Слово длится 0,4 с. Метка — строка
// или массив (по метке на слово), если провайдер ошибся посреди реплики.
function record(turns) {
  const words = [];
  const truth = [];
  let t = 0;
  for (const [who, label, text, pause = 0] of turns) {
    t += pause;
    text.split(' ').forEach((w, i) => {
      words.push({ text: w, start: t, end: t + 0.4, speaker: Array.isArray(label) ? label[i] : label });
      truth.push(who);
      t += 0.4;
    });
  }
  const calls = [];
  const embed = async (from, to) => {
    calls.push([from, to]);
    const v = Array(DIM).fill(0);
    words.forEach((w, i) => {
      const overlap = Math.min(to, w.end) - Math.max(from, w.start);
      if (overlap > 0) VOICES[truth[i]].forEach((x, d) => { v[d] += x * overlap; });
    });
    const hiss = noise(from * 31 + to * 17);
    return Float32Array.from(norm(norm(v).map((x, d) => VOICE_SHARE * x + Math.sqrt(1 - VOICE_SHARE ** 2) * hiss[d])));
  };
  return { words, truth, embed, calls };
}

// Длинный ровный разговор — по нему алгоритм узнаёт голоса и понимает, насколько верить провайдеру.
const talk = (a, b, la, lb, turns = 12) => Array.from({ length: turns }, (_, i) => (i % 2
  ? [b, lb, 'Да я тоже так думаю и всегда так делал раньше.', 0.5]
  : [a, la, 'Вот смотри что у нас получается по этому вопросу сегодня.', 0.5]));

const labelsOf = async (rec, opts = {}) => (await relabelByVoice(rec.words, { embed: rec.embed, ...opts })).labels;
const textOf = (rec, labels, label) => rec.words.filter((_, i) => labels[i] === label).map((w) => w.text).join(' ');

test('speechUnits: отрезок кончается на конце фразы, паузе, смене спикера и через 4 секунды', () => {
  const w = (text, start, speaker = 'A') => ({ text, start, end: start + 0.4, speaker });
  const units = speechUnits([w('Да.', 0), w('Ну', 0.4), w('вот', 0.8), w('и', 1.6), w('ага', 2, 'B')]);
  assert.deepEqual(units.map((u) => [u.from, u.to, u.speaker, u.closed]), [
    [0, 0, 'A', true], [1, 2, 'A', false], [3, 3, 'A', false], [4, 4, 'B', false],
  ]);
  const long = speechUnits(Array.from({ length: 25 }, (_, i) => w('слово', i * 0.4)));
  assert.equal(long.length, 3);
  assert.ok(long.every((u) => u.end - u.start <= 4 + 1e-9));
});

test('relabelByVoice: опоздавшая смена спикера встаёт туда, где меняется голос', async () => {
  // «Нет, не надо.» сказала Анна, остальное — Борис, а AssemblyAI сменила спикера на несколько
  // секунд позже, посреди фразы и без паузы.
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 20),
    ['анна', 'B', 'Нет, не надо.', 0.6],
    ['борис', ['B', 'B', 'B', 'B', 'B', 'B', 'B', 'B', 'B', 'B', 'A', 'A', 'A'], 'Тогда я закажу сам. Возьму две порции. Проверь, что выбрал, пока не отправил.', 0],
    ['анна', 'B', 'Хорошо две порции нам как раз хватит.', 1],
  ]);
  const labels = await labelsOf(rec, { speakers: 2 });
  assert.deepEqual(labels, rec.truth.map((who) => (who === 'борис' ? 'A' : 'B')));
});

test('relabelByVoice: лишние метки сводятся к числу людей по голосу, а не по порядку', async () => {
  // Без жёсткого лимита AssemblyAI отдаёт Борису в машине отдельную метку C.
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 16),
    ...talk('борис в машине', 'анна', 'C', 'B', 12),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 });
  assert.deepEqual(res.labels, rec.truth.map((who) => (who === 'анна' ? 'B' : 'A')));
  assert.equal(res.found, 3);
  assert.equal(res.speakers, 2);
  assert.equal(res.moved, 0); // слияние меток — не ошибка в словах
});

test('relabelByVoice: число людей не задано — сливаются только метки одного голоса', async () => {
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 40),
    ...talk('борис в машине', 'виктор', 'C', 'D', 40),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  assert.equal(res.speakers, 3);
  // Метки идут подряд в порядке появления: у Виктора была D, стала C.
  assert.deepEqual(res.labels, rec.truth.map((who) => ({ анна: 'B', виктор: 'C' })[who] || 'A'));
});

test('relabelByVoice: метки одного голоса узнаются и после того, как из портрета ушли чужие слова', async () => {
  // В метке C вперемешку Борис в машине и Виктор, поэтому сразу она не похожа ни на кого
  // (сходство с A — 0,66), а без слов Виктора — уже 0,79.
  const mixed = Array.from({ length: 32 }, (_, i) => (i % 16 < 9
    ? ['борис в машине', 'C', 'Вот смотри что у нас получается по этому вопросу сегодня.', 0.5]
    : ['виктор', 'C', 'Да я тоже так думаю и всегда так делал раньше.', 0.5]));
  const rec = record([...talk('борис', 'анна', 'A', 'B', 60), ...talk('виктор', 'анна', 'D', 'B', 40), ...mixed]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  assert.equal(res.speakers, 3);
  assert.deepEqual(res.labels, rec.truth.map((who) => ({ анна: 'B', виктор: 'D' })[who] || 'A'));
});

test('relabelByVoice: лишняя метка сливается со своим голосом, а не с тихим участником', async () => {
  // Борису в машине досталась метка C, а Виктор за всю запись сказал три фразы. Меток на одну больше,
  // чем людей: слиться должны A и C, хотя речи у Виктора меньше всех.
  const quiet = Array.from({ length: 3 }, () => ['виктор', 'D', 'Да я тоже так думаю и всегда так делал раньше.', 0.6]);
  const rec = record([...talk('борис', 'анна', 'A', 'B', 40), ...talk('борис в машине', 'анна', 'C', 'B', 20), ...quiet]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 3 });
  assert.equal(res.speakers, 3);
  assert.deepEqual(res.labels, rec.truth.map((who) => ({ анна: 'B', виктор: 'C' })[who] || 'A'));
});

test('relabelByVoice: число людей известно — хватает и меньшего сходства, чем без него', async () => {
  // «На кухне» голос Бориса похож на обычный на 0,75, в портретах — 0,66: ниже порога «точно один
  // голос», но лишняя метка есть наверняка, а разные люди так похожи не бывают. Виктор за всю
  // запись сказал одну фразу — по одному объёму речи лишним выглядел бы он.
  const quiet = [['виктор', 'D', 'Да я тоже так думаю и всегда так делал раньше.', 0.6]];
  const rec = record([...talk('борис', 'анна', 'A', 'B', 60), ...talk('борис на кухне', 'анна', 'C', 'B', 60), ...quiet]);
  const known = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 3 });
  assert.deepEqual(known.labels, rec.truth.map((who) => ({ анна: 'B', виктор: 'C' })[who] || 'A'));
  const unknown = await relabelByVoice(rec.words, { embed: rec.embed });
  assert.equal(unknown.speakers, 4); // без числа людей рисковать нечем: лишнюю метку объединят именем
});

test('relabelByVoice: двоих с отдалённо похожими голосами не сливает вместо лишней метки', async () => {
  // Анна и Вера похожи на 0,58 — больше, чем обрывок C на кого угодно, но говорят обе помногу.
  const street = Array.from({ length: 3 }, () => ['борис на улице', 'C', 'Пойдём туда прямо сейчас вместе.', 0.6]);
  const rec = record([...talk('борис', 'анна', 'A', 'B', 40), ...talk('вера', 'анна', 'D', 'B', 40), ...street]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 3 });
  const of = (who) => new Set(res.labels.filter((_, i) => rec.truth[i] === who));
  assert.equal(res.speakers, 3);
  assert.deepEqual([of('борис'), of('анна'), of('вера')].map((x) => x.size), [1, 1, 1]);
  assert.notDeepEqual(of('анна'), of('вера'));
});

test('relabelByVoice: крупные непохожие метки не сливаются раньше маленькой', async () => {
  // Посторонний голос на две секунды ни на кого не похож, но двое собеседников важнее.
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 40),
    ['виктор', 'C', 'Девушка вам счёт принести?', 0.6],
    ...talk('борис', 'анна', 'A', 'B', 6),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 });
  assert.equal(res.speakers, 2);
  const real = rec.truth.map((who, i) => [who, res.labels[i]]).filter(([who]) => who !== 'виктор');
  assert.ok(real.every(([who, l]) => l === (who === 'борис' ? 'A' : 'B')));
});

test('relabelByVoice: метка из одной фразы не собирает чужие слова', async () => {
  // Число людей не задано, и метка C остаётся. Её «портрет» — одна фраза, зато сказанная в той же
  // обстановке, что и конец записи: по нему всё, что Борис сказал на улице, ушло бы к C.
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 30),
    ['борис на улице', 'C', 'Пойдём туда прямо сейчас вместе.', 0.6],
    ...talk('борис на улице', 'анна', 'A', 'B', 16),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  const rest = (xs) => xs.filter((_, i) => rec.words[i].speaker !== 'C');
  assert.deepEqual(rest(res.labels.map((l) => l === res.labels[0])), rest(rec.truth.map((who) => who !== 'анна')));
});

test('relabelByVoice: метка из одного слова достаётся тому, на чей голос похожа', async () => {
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 20),
    ['борис', 'C', 'Пойдём.', 0.6],
    ...talk('анна', 'борис', 'B', 'A', 6),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed }); // число людей не задано
  assert.equal(res.speakers, 2);
  assert.deepEqual(res.labels, rec.truth.map((who) => (who === 'борис' ? 'A' : 'B')));
});

test('relabelByVoice: маленькая метка отдаёт слова, но не забирает чужие', async () => {
  // Портрет у C настоящий, но собран в одной обстановке: в ней он ближе ко всем, кто там говорит.
  const street = Array.from({ length: 6 }, () => ['борис на улице', 'C', 'Пойдём туда прямо сейчас вместе.', 0.6]);
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 100),
    ...street,
    ...talk('борис на улице', 'анна', 'A', 'B', 24),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  const wrong = rec.words.filter((w, i) => w.speaker !== 'C' && res.labels[i] !== w.speaker).length;
  assert.equal(wrong, 0);
});

test('relabelByVoice: маленькая метка не забирает чужие слова и внутри общей фразы', async () => {
  const street = Array.from({ length: 6 }, () => ['борис на улице', 'C', 'Пойдём туда прямо сейчас вместе.', 0.6]);
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 100),
    ...street,
    // Фраза одна, метки две: слова A по голосу похожи на портрет C, собранный на улице.
    ['борис на улице', 'A', 'Давай тогда встретимся у входа часов в семь', 0.6],
    ['борис на улице', 'C', 'или даже чуть раньше чтобы успеть занять места.', 0],
    ...talk('борис', 'анна', 'A', 'B', 6),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  const wrong = rec.words.filter((w, i) => w.speaker !== 'C' && res.labels[i] !== w.speaker).length;
  assert.equal(wrong, 0);
});

test('relabelByVoice: верную разметку не трогает', async () => {
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 20),
    ['борис', 'A', 'Мы тогда поедем туда завтра', 0.5],
    ['анна', 'B', 'угу', 0],
    ['борис', 'A', 'и там всё спокойно посмотрим.', 0],
  ]);
  const before = rec.words.map((w) => w.speaker);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 });
  assert.deepEqual(res.labels, before);
  assert.equal(res.moved, 0);
});

test('relabelByVoice: фраза, которую AssemblyAI слепила из слов двух людей, делится там, где меняется голос', async () => {
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 12),
    // Точки между людьми нет, и вся фраза отдана Борису.
    ['борис', 'A', 'Давай тогда встретимся у входа часов в семь вечера', 0.6],
    ['анна', 'A', 'нет давай лучше сразу внутри там же холодно стоять на улице.', 0],
    ...talk('борис', 'анна', 'A', 'B', 8),
  ]);
  const labels = await labelsOf(rec, { speakers: 2 });
  // Место смены голос показывает с точностью до слова.
  const wrong = rec.truth.filter((who, i) => labels[i] !== (who === 'борис' ? 'A' : 'B')).length;
  assert.ok(wrong <= 1, `не тому человеку отдано слов: ${wrong}`);
});

test('relabelByVoice: у кого портрета нет, тот своих слов внутри чужой фразы не теряет', async () => {
  // Виктор сказал за всю запись одно слово: сверять его не с чем, решает разметка провайдера.
  const rec = record([
    ...talk('борис', 'анна', 'A', 'B', 20),
    ['борис', 'A', 'Давай тогда встретимся у входа часов в семь', 0.6],
    ['виктор', 'C', 'ага', 0],
    ['анна', 'B', 'нет давай лучше сразу внутри там же холодно.', 0],
    ...talk('борис', 'анна', 'A', 'B', 6),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed });
  assert.deepEqual(res.labels, rec.words.map((w) => w.speaker));
});

test('relabelByVoice: одинаковые голоса не различить — разметка провайдера остаётся', async () => {
  // Половина фраз «в машине» отмечена как A: по обстановке, а не по человеку, они ушли бы к B.
  const rec = record([...talk('борис', 'борис в машине', 'A', 'B', 60), ...talk('борис в машине', 'борис в машине', 'A', 'B', 20)]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 });
  assert.deepEqual(res.labels, rec.words.map((w) => w.speaker));
  assert.equal(res.moved, 0);
  assert.equal(res.checked, false); // «слова на своих местах» было бы неправдой: их не проверяли
});

test('relabelByVoice: двоих с похожими голосами не путает, а слова третьего возвращает', async () => {
  const rec = record([
    ...talk('анна', 'сестра анны', 'A', 'B', 120),
    ...talk('борис', 'анна', 'C', 'A', 30),
    ['борис', 'A', 'Вот смотри что у нас получается по этому вопросу сегодня.', 0.6], // ошибка провайдера
    ['сестра анны', 'A', 'Да я тоже так думаю и всегда так делал раньше.', 0.6], // тоже, но сёстры неразличимы
    ...talk('борис', 'анна', 'C', 'A', 6),
  ]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 3 });
  assert.equal(res.checked, true);
  assert.deepEqual(res.labels, rec.words.map((w, i) => (rec.truth[i] === 'борис' ? 'C' : w.speaker)));
});

test('relabelByVoice: перепутанную на треть разметку исправляет, хотя портреты сначала похожи', async () => {
  // Каждая третья реплика отдана не тому: в портретах намешаны оба голоса, сходство 0,76.
  const turns = Array.from({ length: 120 }, (_, i) => {
    const wrong = (i >> 1) % 3 === 0;
    return i % 2
      ? ['анна', wrong ? 'A' : 'B', 'Да я тоже так думаю и всегда так делал раньше.', 0.5]
      : ['борис', wrong ? 'B' : 'A', 'Вот смотри что у нас получается по этому вопросу сегодня.', 0.5];
  });
  const rec = record([['борис', 'A', 'Начинаем.'], ...turns]);
  const res = await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 });
  assert.deepEqual(res.labels, rec.truth.map((who) => (who === 'борис' ? 'A' : 'B')));
});

test('relabelByVoice: один спикер или пустой ответ — сверять нечего', async () => {
  const rec = record([['борис', 'A', 'Сегодня говорю только я один.']]);
  assert.equal(await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2 }), null);
  assert.equal(await relabelByVoice([], { embed: rec.embed }), null);
  assert.equal(rec.calls.length, 0);
});

test('relabelByVoice: голос спорит с разметкой почти везде — это сбой, а не правка', async () => {
  // Например, время слов не совпадает со звуком: лучше оставить ответ провайдера.
  const rec = record(talk('борис', 'анна', 'A', 'B', 30));
  let n = 0;
  const other = async () => Float32Array.from(VOICES[['борис', 'анна'][Math.floor((n++ * 7919) / 13) % 2]]);
  await assert.rejects(relabelByVoice(rec.words, { embed: other, speakers: 2 }), /голос не совпадает с разметкой/);
});

test('relabelByVoice: нет вектора для отрезка — решают разметка и соседи', async () => {
  const rec = record(talk('борис', 'анна', 'A', 'B', 20));
  const some = async (from, to) => (from > 20 && from < 30 ? null : rec.embed(from, to));
  const res = await relabelByVoice(rec.words, { embed: some, speakers: 2 });
  assert.deepEqual(res.labels, rec.words.map((w) => w.speaker));
  // Векторов нет совсем (тишина вместо звука) — остаётся разметка провайдера.
  const none = await relabelByVoice(rec.words, { embed: async () => null, speakers: 2 });
  assert.deepEqual(none.labels, rec.words.map((w) => w.speaker));
  assert.equal(none.checked, false);
  // И меток не сливает, даже если их больше, чем людей: гадать не по чему.
  const three = record([...talk('борис', 'анна', 'A', 'B', 10), ...talk('виктор', 'анна', 'C', 'B', 10)]);
  const kept = await relabelByVoice(three.words, { embed: async () => null, speakers: 2 });
  assert.deepEqual(kept.labels, three.words.map((w) => w.speaker));
  assert.equal(kept.speakers, 3);
});

test('relabelByVoice: сообщает о ходе работы', async () => {
  const rec = record(talk('борис', 'анна', 'A', 'B', 8));
  const seen = [];
  await relabelByVoice(rec.words, { embed: rec.embed, speakers: 2, onProgress: (p) => seen.push(p) });
  assert.equal(seen.at(-1), 1);
  assert.ok(seen.every((p, i) => p >= 0 && p <= 1 && (i === 0 || p >= seen[i - 1])));
});

test('utterancesFromWords: подряд идущие слова одного спикера — одна реплика', () => {
  const words = [
    { text: 'Да,', start: 0, end: 0.4 }, { text: 'думаю.', start: 0.5, end: 0.9 }, { text: 'Ну', start: 1, end: 1.2 },
  ];
  assert.deepEqual(utterancesFromWords(words, ['B', 'B', 'A']), [
    { speaker: 'B', start: 0, end: 0.9, transcript: 'Да, думаю.' },
    { speaker: 'A', start: 1, end: 1.2, transcript: 'Ну' },
  ]);
  assert.deepEqual(utterancesFromWords([], []), []);
});
