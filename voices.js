// ─────────────────────────────────────────────────────────────────────────
// voices.js — сверка спикеров по голосу.
//
// Провайдер иногда отдаёт слова не тому человеку: ставит смену спикера посреди фразы или, когда в
// записи меняется обстановка (машина, улица, кухня), принимает одного человека за нескольких, а
// лишние метки приклеивает к чужим. Здесь метки проверяются голосом из самой записи: портрет
// каждого спикера собирается по его длинным отрезкам, и каждый отрезок сравнивается с портретами.
//
// Чистый алгоритм: ни файлов, ни модели, ни вывода. Векторы голоса даёт вызывающий — embed(from, to)
// возвращает единичный вектор для куска записи в секундах или null (настоящий — voiceprint.js).
//
// Числа подобраны и проверены 24.12.2026 — см. CLAUDE.md, «Сверка спикеров по голосу».
// ─────────────────────────────────────────────────────────────────────────

// Конец фразы: знак, в том числе перед закрывающей кавычкой или скобкой.
const ENDS_PHRASE = /[.!?…][»"'”’)\]]*$/;

// Отрезок — фраза или её часть между паузами: достаточно длинный, чтобы узнать голос, и почти
// всегда с одним говорящим.
const PAUSE_S = 0.3;
const UNIT_MAX_S = 4;
const UNIT_MIN_WINDOW_S = 0.6;    // короче голос не узнать — берём соседний звук

// Сходство портретов. Разные люди — до 0,62 (108 пар меток), один человек в разной обстановке —
// обычно 0,64–0,94. Число людей не задано — порог с запасом: лишнюю метку можно объединить именем,
// а двоих, слитых в одного, уже не разделить. Меток больше, чем людей, — лишняя есть наверняка, и
// хватает меньшего сходства: иначе вместо неё к чужому человеку уходил тихий участник.
const SAME_VOICE = 0.7;
const SAME_VOICE_EXTRA = 0.63;

const PORTRAIT_MIN_S = 1.5;       // отрезки короче в портрет не идут
const PORTRAIT_TRIM = 0.2;        // доля самых непохожих отрезков, которую портрет отбрасывает
const PORTRAIT_ROUNDS = 8;

// Метка с меньшей долей речи отдаёт слова, но чужих не забирает: её портрет собран в одной
// обстановке и притягивал бы всех, кто в ней говорит (замер: ошибка 8 → 17 % слов).
const JOINABLE_SHARE = 0.05;

// Во сколько обходится смена спикера между отрезками: посреди фразы без паузы — дорого, кроме
// границы самого провайдера («угу» посреди чужого рассказа он чаще всего отдаёт верно).
const TURN_COST = { inside: 3, soft: 1, clear: 0.5 };

// Доверие к метке провайдера измеряется в самой записи: как часто с ней согласен уверенный голос
// (отрезок от 2 с, заметно ближе к одному из портретов). На созвоне Meet это почти всегда, и метки
// не меняются; там, где провайдер путается, решает голос.
const TRUST_MIN_S = 2;
const TRUST_MARGIN = 0.12;
const TRUST_FLOOR = 0.002;

// Второй проход — фразы, внутри которых меняется спикер: скользящее окно с мелким шагом.
const STEP_WINDOW_S = 1.2;
const STEP_S = 0.25;
const STEP_WEIGHT = 4.7;
const CUT_COST = 6;               // цена разрыва фразы; ниже — скидки за приметы границы
const CUT_MIN = 1;
const CUT_DISCOUNT = { pause: 2.5, comma: 1, capital: 1.5, provider: 4.5 };
const PHRASE_PAUSE_S = 1.5;       // такая пауза кончает фразу и без знака

// Голос спорит с большей частью записи — значит, время слов не совпадает со звуком или модель не
// слышит разницы. Самая плохая настоящая запись — 12 % слов.
const MAX_MOVED = 1 / 3;

const dot = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += a[i] * b[i]; return s; };
const length = (u) => u.end - u.start;
const argmax = (xs) => { let b = 0; for (let i = 1; i < xs.length; i++) if (xs[i] > xs[b]) b = i; return b; };

/** Отрезки речи: [{speaker, start, end, from, to, closed}]; from/to — номера слов, closed — фраза закончена. */
export function speechUnits(words) {
  const units = [];
  let cur = null;
  words.forEach((w, i) => {
    if (cur && (cur.closed || w.speaker !== cur.speaker || w.start - cur.end >= PAUSE_S || w.end - cur.start > UNIT_MAX_S)) {
      cur = null;
    }
    if (!cur) units.push(cur = { speaker: w.speaker, start: w.start, end: w.end, from: i, to: i, closed: false });
    cur.end = w.end;
    cur.to = i;
    cur.closed = ENDS_PHRASE.test(w.text);
  });
  return units;
}

/** Реплики из слов: подряд идущие слова одного спикера. Так же собирает utterances AssemblyAI. */
export function utterancesFromWords(words, labels) {
  const out = [];
  words.forEach((w, i) => {
    const last = out.at(-1);
    if (last && last.speaker === labels[i]) {
      last.end = w.end;
      last.transcript += ` ${w.text}`;
    } else {
      out.push({ speaker: labels[i], start: w.start, end: w.end, transcript: w.text });
    }
  });
  return out;
}

// Портрет — средний вектор отрезков.
function portrait(prints, idx) {
  const c = new Float64Array(prints[idx[0]].length);
  for (const k of idx) prints[k].forEach((x, i) => { c[i] += x; });
  const n = Math.sqrt(dot(c, c)) || 1;
  return c.map((x) => x / n);
}

// Лишние метки — к своему голосу. max > 0 — столько людей в записи; 0 — неизвестно, тогда сливаются
// только метки, похожие от same. Без векторов гадать не по чему — метки остаются.
// Возвращает людей: [{labels}].
function mergeLabels(units, prints, max, same) {
  const byLabel = new Map();
  units.forEach((u, k) => {
    if (!byLabel.has(u.speaker)) byLabel.set(u.speaker, []);
    byLabel.get(u.speaker).push(k);
  });
  let groups = [...byLabel].map(([label, ks]) => {
    const heard = ks.filter((k) => prints[k]);
    const long = heard.filter((k) => length(units[k]) >= PORTRAIT_MIN_S);
    const idx = long.length ? long : heard;
    return { labels: [label], idx, talk: ks.reduce((s, k) => s + length(units[k]), 0), voice: idx.length ? portrait(prints, idx) : null };
  });

  while (groups.length > Math.max(max, 1)) {
    let best = null;
    for (const [i, a] of groups.entries()) for (const b of groups.slice(i + 1)) {
      if (!a.voice || !b.voice) continue;
      const like = dot(a.voice, b.voice);
      // Сначала пары одного голоса. Из остальных — та, чьё слияние меньше всего размоет портреты:
      // две большие непохожие метки не сольются раньше, чем маленькая с большой.
      const spread = ((a.idx.length * b.idx.length) / (a.idx.length + b.idx.length)) * (1 - like);
      const rank = like >= same ? [0, -like] : [1, spread];
      if (!best || rank[0] < best.rank[0] || (rank[0] === best.rank[0] && rank[1] < best.rank[1])) best = { rank, a, b, like };
    }
    if (!best || (!max && best.like < same)) break;
    const [big, small] = best.a.talk >= best.b.talk ? [best.a, best.b] : [best.b, best.a];
    const idx = [...big.idx, ...small.idx];
    groups = groups.filter((g) => g !== big && g !== small);
    groups.push({ labels: [...big.labels, ...small.labels], idx, talk: big.talk + small.talk, voice: portrait(prints, idx) });
  }
  return groups;
}

// Портреты спикеров и сходство каждого отрезка с каждым портретом (−∞ — отрезок этому спикеру
// достаться не может: open(k, s) = false). Портрет уточняется по кругу: длинные отрезки переходят к
// самому похожему голосу, и чужие слова из портрета уходят.
function hearVoices(units, prints, given, count, open) {
  const heard = (labels, s) => units.flatMap((u, k) => (labels[k] === s && prints[k] && length(u) >= PORTRAIT_MIN_S ? [k] : []));
  let current = [...given];
  let voices;
  let like;
  for (let round = 0; round < PORTRAIT_ROUNDS; round++) {
    voices = Array.from({ length: count }, (_, s) => {
      const idx = [heard(current, s), heard(given, s)].find((x) => x.length);
      if (!idx) return null; // одни обрывки: портрета нет, их заберёт похожий голос
      const rough = portrait(prints, idx);
      const near = idx.map((k) => dot(prints[k], rough));
      const least = [...near].sort((a, b) => a - b)[Math.floor(idx.length * PORTRAIT_TRIM)];
      return portrait(prints, idx.filter((_, i) => near[i] >= least));
    });
    like = units.map((_, k) => voices.map((v, s) => (open(k, s) ? (v && prints[k] ? dot(prints[k], v) : 0) : -Infinity)));
    const next = current.map((now, k) => (prints[k] && length(units[k]) >= PORTRAIT_MIN_S ? argmax(like[k]) : now));
    if (next.every((s, k) => s === current[k])) break;
    current = next;
  }
  return { voices, like };
}

// Пары спикеров с портретами, для которых верно check(сходство, a, b).
function pairs(voices, check) {
  return voices.flatMap((a, i) => voices.flatMap((b, j) => (i < j && a && b && check(dot(a, b), i, j) ? [[i, j]] : [])));
}

// Сколько весит метка провайдера у отрезка: логарифм вероятности, что он назвал бы её, если говорит s.
function trustLabels(units, like, given, count) {
  // [кто говорит][как назвал провайдер]; пока улик нет, верим провайдеру
  const seen = Array.from({ length: count }, (_, s) => Array.from({ length: count }, (__, l) => (s === l ? 1 : 0.05)));
  units.forEach((u, k) => {
    const [best, next] = [...like[k]].sort((a, b) => b - a);
    if (length(u) >= TRUST_MIN_S && best - next >= TRUST_MARGIN) seen[argmax(like[k])][given[k]]++;
  });
  const weight = seen.map((row) => {
    const n = row.reduce((a, b) => a + b, 0);
    return row.map((x) => Math.log(Math.max(TRUST_FLOOR, x / n)));
  });
  return units.map((_, k) => weight.map((row) => row[given[k]]));
}

// Лучший путь по шагам: score[k][s] — довод за спикера s на шаге k, cost(k) — цена смены перед шагом k.
function bestPath(score, cost) {
  let total = [...score[0]];
  const back = [];
  for (let k = 1; k < score.length; k++) {
    const lead = argmax(total);
    const change = total[lead] - cost(k);
    back.push(total.map((stay) => change > stay));
    const leads = back.at(-1).map((moved, s) => (moved ? lead : s));
    total = total.map((stay, s) => Math.max(stay, change) + score[k][s]);
    back[back.length - 1] = leads;
  }
  const path = [argmax(total)];
  for (let k = back.length - 1; k >= 0; k--) path.unshift(back[k][path[0]]);
  return path;
}

// Кому принадлежит отрезок: голос (чем длиннее, тем увереннее), метка провайдера и соседи.
function assignUnits(units, like, trust) {
  const score = units.map((u, k) => like[k].map((x, s) => (17 + 5 * Math.min(3.2, length(u))) * x + trust[k][s]));
  return bestPath(score, (k) => {
    const paused = units[k].start - units[k - 1].end >= PAUSE_S;
    if (units[k - 1].closed) return paused ? TURN_COST.clear : TURN_COST.soft;
    return paused || units[k].speaker !== units[k - 1].speaker ? TURN_COST.soft : TURN_COST.inside;
  });
}

// Фразы, внутри которых меняется спикер: точное место смены — между словами, там, где меняется
// голос. Разрыв фразы стоит дорого, и без явной смены голоса она остаётся у одного человека.
async function settlePhrases(words, units, speakers, { voices, like, trust, embed, onPhrase }) {
  const out = Array(words.length);
  const unitOf = Array(words.length);
  units.forEach((u, k) => { for (let i = u.from; i <= u.to; i++) { out[i] = speakers[k]; unitOf[i] = k; } });
  const between = (i) => (words[i - 1].end + words[i].start) / 2;

  for (let first = 0, last; first < words.length; first = last + 1) {
    last = first;
    while (last + 1 < words.length && !ENDS_PHRASE.test(words[last].text) && words[last + 1].start - words[last].end < PHRASE_PAUSE_S) last++;
    const who = [...new Set(out.slice(first, last + 1))];
    if (who.length < 2 || who.some((s) => !voices[s])) continue; // без портрета сверять не с чем

    const score = Array.from({ length: last - first + 1 }, (_, n) => {
      const k = unitOf[first + n];
      const u = units[k];
      return who.map((s) => (like[k][s] === -Infinity ? -Infinity : trust[k][s] / (u.to - u.from + 1)));
    });
    const start = words[first].start + Math.min(0.3, (words[last].end - words[first].start) / 2);
    let i = first;
    for (let t = start; t <= Math.max(start, words[last].end - 0.2); t += STEP_S) {
      while (i < last && t >= between(i + 1)) i++;
      // Окно не шире самого отрезка: иначе вместо короткого «угу» слышно того, кого им перебили.
      const half = Math.min(STEP_WINDOW_S, Math.max(UNIT_MIN_WINDOW_S, length(units[unitOf[i]]))) / 2;
      const print = await embed(t - half, t + half);
      if (print) who.forEach((s, j) => { score[i - first][j] += STEP_WEIGHT * dot(print, voices[s]); });
    }
    // Фраза чаще продолжает того, кто говорил до неё или заговорит после.
    who.forEach((s, j) => {
      if (first > 0 && out[first - 1] !== s) score[0][j] -= TURN_COST.soft;
      if (last + 1 < words.length && out[last + 1] !== s) score.at(-1)[j] -= TURN_COST.soft;
    });
    const path = bestPath(score, (k) => {
      const a = words[first + k - 1];
      const b = words[first + k];
      return Math.max(CUT_MIN, CUT_COST
        - (b.start - a.end >= PAUSE_S ? CUT_DISCOUNT.pause : 0)
        - (/[,:;–—-]$/.test(a.text) ? CUT_DISCOUNT.comma : 0)
        - (/^\p{Lu}/u.test(b.text) ? CUT_DISCOUNT.capital : 0)
        - (a.speaker !== b.speaker ? CUT_DISCOUNT.provider : 0));
    });
    path.forEach((j, n) => { out[first + n] = who[j]; });
    onPhrase?.(last / words.length);
  }
  return out;
}

/**
 * Сверяет метки спикеров с голосом.
 *
 * @param {Array<{text:string,start:number,end:number,speaker:string}>} words слова провайдера, время в секундах
 * @param {{embed:(from:number,to:number)=>Promise<Float32Array|null>, speakers?:number,
 *          onProgress?:(share:number)=>void}} opts speakers — сколько людей в записи (0 — неизвестно)
 * @returns {Promise<{labels:string[], found:number, speakers:number, moved:number, checked:boolean}|null>}
 *   labels — метка каждого слова; found — сколько меток дал провайдер, speakers — сколько осталось;
 *   moved — слов, сменивших человека (слияние меток сюда не входит); checked — false, если голоса
 *   не различить и слова остались как у провайдера. null — сверять нечего.
 */
export async function relabelByVoice(words, { embed, speakers = 0, onProgress = () => {} }) {
  const pool = [...new Set(words.map((w) => w.speaker))];
  if (pool.length < 2) return null;

  const units = speechUnits(words);
  const prints = [];
  for (const u of units) {
    const pad = Math.max(0, (UNIT_MIN_WINDOW_S - length(u)) / 2);
    prints.push(await embed(u.start - pad, u.end + pad));
    onProgress(0.6 * (prints.length / units.length)); // остальное — второй проход
  }

  const same = speakers ? SAME_VOICE_EXTRA : SAME_VOICE;
  let people = mergeLabels(units, prints, speakers, same);
  const alike = []; // двое, которых голос не различает: словами между собой не обмениваются
  const mixed = (a, b) => alike.some((pair) => pair.includes(a) && pair.includes(b));
  const personOf = (label) => people.findIndex((p) => p.labels.includes(label));
  let given;
  let heard;
  for (;;) {
    given = units.map((u) => personOf(u.speaker));
    const talk = people.map((_, s) => units.reduce((sum, u, k) => sum + (given[k] === s ? length(u) : 0), 0));
    const total = talk.reduce((a, b) => a + b, 0);
    heard = hearVoices(units, prints, given, people.length,
      (k, s) => given[k] === s || (talk[s] >= JOINABLE_SHARE * total && !mixed(given[k], s)));
    // Сходство людей видно только по уточнённым портретам: пока в них чужие слова, похожи и разные
    // голоса. Число людей известно — двое остаются двумя, неизвестно — это две метки одного голоса.
    const [twins] = pairs(heard.voices, (like, a, b) => like >= same && !mixed(a, b));
    if (!twins) break;
    if (speakers) alike.push(twins);
    else {
      const [stay, gone] = twins.map((i) => people[i]);
      people = people.filter((x) => x !== gone).map((x) => (x === stay ? { labels: [...stay.labels, ...gone.labels] } : x));
    }
  }

  let final = words.map((w) => personOf(w.speaker));
  let moved = 0;
  const checked = pairs(heard.voices, (_, a, b) => !mixed(a, b)).length > 0;
  if (checked) {
    const trust = trustLabels(units, heard.like, given, people.length);
    const settled = await settlePhrases(words, units, assignUnits(units, heard.like, trust), {
      ...heard, trust, embed, onPhrase: (share) => onProgress(0.6 + 0.4 * share),
    });
    moved = settled.filter((s, i) => s !== final[i]).length;
    if (moved > MAX_MOVED * words.length) throw new Error('голос не совпадает с разметкой провайдера');
    final = settled;
  }
  onProgress(1);

  // Метки — подряд в порядке появления, как у провайдера: после слияний осталось бы «A, C, F».
  const order = [...new Set(final)];
  return { labels: final.map((s) => pool[order.indexOf(s)]), found: pool.length, speakers: order.length, moved, checked };
}
