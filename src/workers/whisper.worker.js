import { env, pipeline } from '@huggingface/transformers';
import { WHISPER_MODEL } from '../lib/constants.js';

// The _timestamped export is the only Large Turbo build that returns
// cross attentions, which is what real per-word start and end times need.
const MODEL = WHISPER_MODEL;

// Large Turbo has 4 decoder layers. Some copies of the config still carry
// large-v3 heads, which point past layer 3 and throw. These are the right ones.
const ALIGNMENT_HEADS = [[2, 4], [2, 11], [3, 3], [3, 6], [3, 11], [3, 14]];

const SAMPLE_RATE = 16000;
const ADAPTER_TIMEOUT = 5000 ;

env.allowLocalModels = false;
env.useBrowserCache = true;
if (!self.crossOriginIsolated) {
  env.backends.onnx.wasm.numThreads = 1;
} else {
  env.backends.onnx.wasm.numThreads = Math.min(4, navigator.hardwareConcurrency || 1);
}

let transcriber = null;
const downloads = new Map();

function report(update) {
  const file = update?.file || update?.name || 'Whisper';
  const current = downloads.get(file) || { loaded: 0, total: 0, progress: 0 };
  if (update?.total) {
    current.total = update.total;
    current.loaded = update.loaded || current.loaded;
  }
  if (typeof update?.progress === 'number') current.progress = update.progress;
  if (update?.status === 'done' || update?.status === 'ready') {
    current.progress = 100;
    if (current.total) current.loaded = current.total;
  }
  downloads.set(file, current);

  const files = [...downloads.values()];
  const measured = files.filter((item) => item.total > 0);
  let progress = 0;
  let loaded = 0;
  let total = 0;
  if (measured.length) {
    loaded = measured.reduce((sum, item) => sum + item.loaded, 0);
    total = measured.reduce((sum, item) => sum + item.total, 0);
    progress = total ? (loaded / total) * 100 : 0;
  } else if (files.length) {
    progress = files.reduce((sum, item) => sum + item.progress, 0) / files.length;
  }
  self.postMessage({
    type: 'progress',
    progress: Math.max(0, Math.min(100, progress)),
    file,
    loaded,
    total,
    phase: progress >= 99 ? 'start' : 'download',
    status: update?.status || 'progress',
  });
}

// An old driver can leave requestAdapter pending, which used to freeze the
// whole load. Nothing here is allowed to wait forever.
async function findAdapter() {
  if (!navigator.gpu) return null;
  try {
    const found = await Promise.race([
      navigator.gpu.requestAdapter({ powerPreference: 'high-performance' }),
      new Promise((resolve) => { setTimeout(() => resolve(null), ADAPTER_TIMEOUT); }),
    ]);
    return found || null;
  } catch {
    return null;
  }
}

const CPU_PLAN = {
  id: 'q8',
  device: 'wasm',
  dtype: 'q8',
  label: 'Whisper Large Turbo on the CPU',
  shown: 'CPU',
};

// One plan per machine, so a card never pays for a download it cannot use.
// q8 is int8 and has no GPU kernel, which is why a Quadro sat at 0%. fp16
// needs shader-f16, which Pascal cards lack. q4 weights go through
// MatMulNBits, which WebGPU runs in fp32, and keeping the decoder at fp32
// holds the text and the word times at full precision.
async function pickPlan(prefer) {
  if (prefer === CPU_PLAN.id) return CPU_PLAN;
  const adapter = await findAdapter();
  if (!adapter) return CPU_PLAN;
  // Every build keeps float32 at the graph edges, so only the shaders care.
  const canFp16 = adapter.features.has('shader-f16');
  if (prefer === 'fp16' && canFp16) {
    return { id: 'fp16', device: 'webgpu', dtype: 'fp16', label: 'Whisper Large Turbo on the GPU', shown: 'GPU' };
  }
  if (prefer === 'q4') {
    return {
      id: 'q4',
      device: 'webgpu',
      dtype: { encoder_model: 'q4', decoder_model_merged: 'fp32' },
      label: 'Whisper Large Turbo on the GPU',
      shown: 'GPU',
    };
  }
  if (canFp16) {
    return { id: 'fp16', device: 'webgpu', dtype: 'fp16', label: 'Whisper Large Turbo on the GPU', shown: 'GPU' };
  }
  return {
    id: 'q4',
    device: 'webgpu',
    dtype: { encoder_model: 'q4', decoder_model_merged: 'fp32' },
    label: 'Whisper Large Turbo on the GPU',
    shown: 'GPU',
  };
}

async function startPipeline(plan) {
  downloads.clear();
  self.postMessage({
    type: 'progress',
    progress: 0,
    file: plan.label,
    status: 'initiate',
  });
  const model = await pipeline('automatic-speech-recognition', MODEL, {
    device: plan.device,
    dtype: plan.dtype,
    progress_callback: report,
  });
  self.postMessage({
    type: 'progress',
    progress: 100,
    file: `Starting ${plan.label}`,
    phase: 'start',
    status: 'ready',
  });
  return model;
}

async function loadModel(prefer) {
  if (transcriber) return transcriber.device;
  const plan = await pickPlan(prefer);
  try {
    transcriber = { model: await startPipeline(plan), device: plan.shown, gpu: plan.id };
  } catch (error) {
    if (plan.id === CPU_PLAN.id) throw error;
    downloads.clear();
    self.postMessage({ type: 'progress', progress: 0, file: CPU_PLAN.label, status: 'initiate' });
    transcriber = { model: await startPipeline(CPU_PLAN), device: CPU_PLAN.shown, gpu: CPU_PLAN.id };
  }
  return transcriber.device;
}

// Whisper assumes English when no language is given, which shreds Urdu and
// Hindi. One decoder step after <|startoftranscript|> names the real language.
async function detectLanguage(samples) {
  const pipe = transcriber?.model;
  if (!pipe?.processor || !pipe?.model || !pipe?.tokenizer) return null;
  try {
    const window = samples.length > SAMPLE_RATE * 30 ? samples.subarray(0, SAMPLE_RATE * 30) : samples;
    const features = await pipe.processor(window);
    const start = pipe.model.generation_config?.decoder_start_token_id
      ?? pipe.model.config?.decoder_start_token_id;
    if (start === null || start === undefined) return null;
    const output = await pipe.model.generate({
      inputs: features.input_features,
      decoder_input_ids: [Number(start)],
      max_new_tokens: 1,
      return_timestamps: false,
    });
    const sequence = output?.[0]?.tolist?.() || [];
    const last = sequence[sequence.length - 1];
    if (last === undefined) return null;
    const token = pipe.tokenizer.decode([Number(last)], { skip_special_tokens: false });
    const match = /<\|([a-z]{2,3})\|>/.exec(String(token || ''));
    return match ? match[1] : null;
  } catch {
    return null;
  }
}

function cleanWords(chunks) {
  const words = [];
  let cursor = 0;
  for (const chunk of chunks || []) {
    const text = String(chunk?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const stamp = Array.isArray(chunk?.timestamp) ? chunk.timestamp : [];
    let start = Number.isFinite(Number(stamp[0])) && stamp[0] !== null ? Number(stamp[0]) : NaN;
    let end = Number.isFinite(Number(stamp[1])) && stamp[1] !== null ? Number(stamp[1]) : NaN;
    if (!Number.isFinite(start)) start = cursor;
    if (start < cursor - 0.35) start = cursor;
    if (!Number.isFinite(end) || end <= start) end = start + Math.max(0.12, text.length * 0.055);
    cursor = end;
    words.push({ text, timestamp: [start, end] });
  }
  return words;
}

// A word chunk is already one word. A segment chunk is a whole phrase, so its
// span is shared out by word length as a last resort.
function spreadSegments(chunks) {
  const words = [];
  for (const chunk of cleanWords(chunks)) {
    const parts = chunk.text.split(' ').filter(Boolean);
    if (parts.length < 2) {
      words.push(chunk);
      continue;
    }
    const [start, end] = chunk.timestamp;
    const weights = parts.map((part) => Math.max(1, part.length));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const span = end - start;
    let at = start;
    parts.forEach((part, index) => {
      const duration = span * (weights[index] / total);
      words.push({ text: part, timestamp: [at, at + duration] });
      at += duration;
    });
  }
  return words;
}

self.onmessage = async (event) => {
  const message = event.data;
  try {
    if (message.type === 'load') {
      const device = await loadModel(message.prefer);
      self.postMessage({ type: 'ready', device, gpu: transcriber.gpu });
      return;
    }

    if (message.type === 'transcribe') {
      if (!transcriber) await loadModel(message.prefer);
      let progress = 0.05;
      self.postMessage({ type: 'listen', progress, label: 'Listening to the voice…' });
      const pulse = setInterval(() => {
        const gap = 0.99 - progress;
        progress = Math.min(0.99, progress + Math.max(0.004, gap * 0.18));
        self.postMessage({
          type: 'listen',
          progress,
          label: progress > 0.8 ? 'Still listening… long audio stays on this step' : 'Listening to the voice…',
        });
      }, 800);

      try {
        let language = message.language || null;
        if (!language) {
          self.postMessage({ type: 'listen', progress, label: 'Finding the spoken language…' });
          language = await detectLanguage(message.samples);
        }

        const options = {
          chunk_length_s: 30,
          stride_length_s: 5,
          task: 'transcribe',
          temperature: 0,
          alignment_heads: ALIGNMENT_HEADS,
        };
        if (language) options.language = language;

        let output;
        let words;
        try {
          output = await transcriber.model(message.samples, { ...options, return_timestamps: 'word' });
          words = cleanWords(output?.chunks);
        } catch {
          self.postMessage({ type: 'listen', progress, label: 'Lining the words up again…' });
          output = await transcriber.model(message.samples, { ...options, return_timestamps: true });
          words = spreadSegments(output?.chunks);
        }

        self.postMessage({
          type: 'result',
          text: String(output?.text || words.map((word) => word.text).join(' ')).replace(/\s+/g, ' ').trim(),
          chunks: words,
          language: language || '',
        });
      } finally {
        clearInterval(pulse);
      }
    }
  } catch (error) {
    self.postMessage({
      type: 'error',
      message: error?.message || 'Whisper failed.',
    });
  }
};
