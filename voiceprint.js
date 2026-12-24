// ─────────────────────────────────────────────────────────────────────────
// voiceprint.js — «отпечаток голоса»: вектор для куска записи, по которому voices.js узнаёт людей.
//
// Считается локально, запись никуда не уходит. Модель — WeSpeaker ResNet34-LM (VoxCeleb, CC BY 4.0),
// запускает её sherpa-onnx (Apache 2.0) — необязательная зависимость с готовыми сборками под
// macOS, Windows и Linux. Модель скачивается один раз в папку конфига: в npm-пакет 27 МБ не кладём.
//
// Чего-то не хватает (сборки под платформу, сети, ffmpeg) — Error с понятной причиной: вызывающий
// предупреждает и оставляет разметку провайдера.
// ─────────────────────────────────────────────────────────────────────────

import { execFile } from 'child_process';
import { createHash } from 'crypto';
import { closeSync, existsSync, mkdirSync, openSync, readSync, renameSync, rmSync, statSync, writeFileSync } from 'fs';
import { cpus } from 'os';
import { join } from 'path';
import { promisify } from 'util';
import { CONFIG_DIR } from './config.js';

const run = promisify(execFile);

const RATE = 16000;
const MIN_SAMPLES = 0.3 * RATE;         // на куске короче модель не работает
const DOWNLOAD_TIMEOUT_MS = 5 * 60000;

const MODEL = {
  file: 'wespeaker_en_voxceleb_resnet34_LM.onnx',
  size: 26530589,
  sha256: 'ce2c5db3fb2c438f1d58de35577c951bc27ea0d41ef74968de4a480a1a59e39b',
  // Один и тот же файл: релиз sherpa-onnx и его копия — на случай, если GitHub недоступен.
  urls: [
    'https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/wespeaker_en_voxceleb_resnet34_LM.onnx',
    'https://huggingface.co/csukuangfj/speaker-embedding-models/resolve/main/wespeaker_en_voxceleb_resnet34_LM.onnx',
  ],
};

/** Путь к модели; если её ещё нет — скачивает и сверяет контрольную сумму. */
export async function ensureModel({ dir = join(CONFIG_DIR, 'models'), model = MODEL, status = () => {} } = {}) {
  const path = join(dir, model.file);
  if (existsSync(path) && statSync(path).size === model.size) return path;

  status(`Скачиваю модель голоса (${Math.round(model.size / 1e6)} МБ, один раз)...`);
  const failed = [];
  for (const url of model.urls) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!r.ok) throw new Error(`ответ ${r.status}`);
      const bytes = Buffer.from(await r.arrayBuffer());
      if (createHash('sha256').update(bytes).digest('hex') !== model.sha256) throw new Error('не сошлась контрольная сумма');
      mkdirSync(dir, { recursive: true });
      const part = `${path}.${process.pid}.part`; // прерванная запись не должна сойти за модель
      try {
        writeFileSync(part, bytes);
        renameSync(part, path);
      } finally {
        rmSync(part, { force: true });
      }
      return path;
    } catch (e) {
      failed.push(`${new URL(url).host}: ${e.message}`);
    }
  }
  throw new Error(`не скачалась модель голоса (${failed.join('; ')})`);
}

// Звук записи — 16 кГц моно, сырые отсчёты: из файла удобно читать любой кусок.
async function decode(audioPath, tmp) {
  const out = join(tmp, 'voice.pcm');
  try {
    await run('ffmpeg', ['-i', audioPath, '-vn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', '-y', '-loglevel', 'error', out]);
  } catch (e) {
    if (e.code === 'ENOENT') throw new Error('не найден ffmpeg');
    throw new Error(`ffmpeg не прочитал запись: ${(e.stderr || e.message).trim().split('\n')[0]}`);
  }
  return out;
}

/**
 * Готовит сверку спикеров по голосу для записи.
 *
 * @param {{audioPath:string, tmp:string, status?:(message:string)=>void}} arg tmp — временная папка
 *   вызывающего: туда ляжет распакованный звук (около 115 МБ на час записи)
 * @returns {Promise<{embed:(from:number,to:number)=>Promise<Float32Array|null>}>}
 *   embed — единичный вектор голоса для куска записи в секундах; null — кусок слишком короткий
 */
export async function prepareVoiceCheck({ audioPath, tmp, status = () => {} }) {
  let sherpa;
  try {
    const module = await import('sherpa-onnx-node');
    sherpa = module.default ?? module;
  } catch {
    throw new Error(`нет модуля sherpa-onnx-node для ${process.platform}-${process.arch}`);
  }
  const model = await ensureModel({ status });
  status('Готовлю сверку спикеров по голосу...');
  const pcm = await decode(audioPath, tmp);
  const total = statSync(pcm).size / 2;
  const extractor = new sherpa.SpeakerEmbeddingExtractor({
    model, provider: 'cpu', debug: false, numThreads: Math.max(1, Math.min(4, cpus().length - 1)),
  });

  const embed = async (from, to) => {
    // Расчёт синхронный: между кусками отдаём управление, чтобы жили спиннер и Ctrl+C.
    await new Promise(setImmediate);
    const first = Math.max(0, Math.round(from * RATE));
    const count = Math.min(total, Math.round(to * RATE)) - first;
    if (count < MIN_SAMPLES) return null;

    const bytes = Buffer.alloc(count * 2);
    const file = openSync(pcm, 'r');
    try { readSync(file, bytes, 0, bytes.length, first * 2); } finally { closeSync(file); }
    const samples = new Float32Array(count);
    for (let i = 0; i < count; i++) samples[i] = bytes.readInt16LE(i * 2) / 32768;

    const stream = extractor.createStream();
    stream.acceptWaveform({ sampleRate: RATE, samples });
    stream.inputFinished();
    const print = extractor.compute(stream);
    const norm = Math.sqrt(print.reduce((s, x) => s + x * x, 0)) || 1;
    return Float32Array.from(print, (x) => x / norm);
  };
  return { embed };
}
