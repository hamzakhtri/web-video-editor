import { env, pipeline } from '@huggingface/transformers';
import { WHISPER_MODEL } from '../lib/constants.js';

// The _timestamped export is the only Large Turbo build that returns
// cross attentions, which is what real per-word start and end times need.
const MODEL = WHISPER_MODEL;

// Large Turbo has 4 decoder layers. Some copies of the config still carry
// large-v3 heads, which point past layer 3 and throw. These are the right ones.
const ALIGNMENT_HEADS = [[2, 4], [2, 11], [3, 3], [3, 6], [3, 11], [3, 14]];

const SAMPLE_RATE = 16000;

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
  if (measured.length) {
    const loaded = measured.reduce((sum, item) => sum + item.loaded, 0);
    const total = measured.reduce((sum, item) => sum + item.total, 0);
    progress = total ? (loaded / total) * 100 : 0;
  } else if (files.length) {
    progress = files.reduce((sum, item) => sum + item.progress, 0) / files.length;
  }
  self.postMessage({
    type: 'progress',
    progress: Math.max(0, Math.min(100, progress)),
    file,
    phase: progress >= 99 ? 'start' : 'download',
    status: update?.status || 'progress',
  });
}

async function canRunFp16() {
  // Word times come out of fp16 attention tensors. Without Float16Array the
  // runtime hands back raw bits, and the timings would be quietly wrong.
  if (typeof Float16Array === 'undefined') return false;
  try {
    if (!navigator.gpu) return false;
    const adapter = await navigator.gpu.requestAdapter({ powerPreference: 'high-performance' });
    return !!adapter && adapter.features.has('shader-f16');
  } catch {
    return false;
  }
}

async function startPipeline(device, dtype, label) {
  downloads.clear();
  self.postMessage({
    type: 'progress',
    progress: 0,
    file: label,
    status: 'initiate',
  });
  return pipeline('automatic-speech-recognition', MODEL, {
    device,
    dtype,
    progress_callback: report,
  });
}

function ready(label) {
  self.postMessage({
    type: 'progress',
    progress: 100,
    file: label,
    phase: 'start',
    status: 'ready',
  });
}

async function loadModel() {
  if (transcriber) return transcriber.device;
  if (await canRunFp16()) {
    try {
      const model = await startPipeline('webgpu', 'fp16', 'Whisper Large Turbo on GPU');
      transcriber = { model, device: 'GPU', gpu: 'fp16' };
      ready('Starting Whisper Large Turbo on GPU');
      return transcriber.device;
    } catch {
      downloads.clear();
    }
  }
  const model = await startPipeline('wasm', 'q8', 'Whisper Large Turbo q8');
  transcriber = { model, device: 'q8', gpu: 'q8' };
  ready('Starting Whisper Large Turbo');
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
      const device = await loadModel();
      self.postMessage({ type: 'ready', device, gpu: transcriber.gpu });
      return;
    }

    if (message.type === 'transcribe') {
      if (!transcriber) await loadModel();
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
        } catch (error) {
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
