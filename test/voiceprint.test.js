import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { ensureModel } from '../voiceprint.js';

// Скачивание модели — на фейковом fetch; сама модель и расчёт векторов проверяются руками.
const BYTES = Buffer.from('как будто модель');
const MODEL = {
  file: 'voice.onnx',
  size: BYTES.length,
  sha256: createHash('sha256').update(BYTES).digest('hex'),
  urls: ['https://one.test/voice.onnx', 'https://two.test/voice.onnx'],
};
const ok = (body) => ({ ok: true, status: 200, arrayBuffer: async () => new Uint8Array(body).buffer });

const realFetch = globalThis.fetch;
let dir;
let asked;
function serve(answers) {
  asked = [];
  globalThis.fetch = async (url) => {
    asked.push(url);
    return answers[url]();
  };
}

beforeEach(() => { dir = join(mkdtempSync(join(tmpdir(), 'voice-')), 'models'); });
afterEach(() => {
  globalThis.fetch = realFetch;
  rmSync(join(dir, '..'), { recursive: true, force: true });
});

test('ensureModel: скачивает один раз, дальше берёт с диска', async () => {
  serve({ [MODEL.urls[0]]: () => ok(BYTES) });
  const said = [];
  const path = await ensureModel({ dir, model: MODEL, status: (m) => said.push(m) });
  assert.deepEqual(readFileSync(path), BYTES);
  assert.match(said[0], /Скачиваю модель голоса/);
  assert.equal(await ensureModel({ dir, model: MODEL, status: (m) => said.push(m) }), path);
  assert.equal(asked.length, 1);
  assert.equal(said.length, 1);
});

test('ensureModel: первый адрес недоступен или отдал не то — берёт со второго', async () => {
  for (const first of [
    () => { throw new Error('getaddrinfo ENOTFOUND'); },
    () => ({ ok: false, status: 503, arrayBuffer: async () => new ArrayBuffer(0) }),
    () => ok(Buffer.from('чужой файл')), // не та контрольная сумма
  ]) {
    rmSync(dir, { recursive: true, force: true });
    serve({ [MODEL.urls[0]]: first, [MODEL.urls[1]]: () => ok(BYTES) });
    assert.deepEqual(readFileSync(await ensureModel({ dir, model: MODEL })), BYTES);
    assert.deepEqual(asked, MODEL.urls);
  }
});

test('ensureModel: ни один адрес не подошёл — ошибка с причиной, недокачанного файла не остаётся', async () => {
  serve({ [MODEL.urls[0]]: () => ({ ok: false, status: 503 }), [MODEL.urls[1]]: () => ok(Buffer.from('чужой файл')) });
  await assert.rejects(ensureModel({ dir, model: MODEL }), /не скачалась модель голоса.*503.*контрольная сумма/s);
  assert.deepEqual(existsSync(dir) ? readdirSync(dir) : [], []);
});

test('ensureModel: файл на диске не того размера скачивается заново', async () => {
  serve({ [MODEL.urls[0]]: () => ok(BYTES) });
  const path = await ensureModel({ dir, model: MODEL });
  writeFileSync(path, 'обрезан');
  assert.deepEqual(readFileSync(await ensureModel({ dir, model: MODEL })), BYTES);
  assert.equal(asked.length, 2);
});
