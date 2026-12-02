import { env, pipeline } from '@huggingface/transformers';

const MODEL = 'onnx-community/whisper-large-v3-turbo';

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

async function loadModel() {
  if (transcriber) return transcriber.device;
  downloads.clear();
  self.postMessage({
    type: 'progress',
    progress: 0,
    file: 'Whisper Large Turbo q8',
    status: 'initiate',
  });
  // q8 is the accurate, smaller Large Turbo. It runs on the CPU path:
  // this int8 model is not a real GPU job, and a GPU would sit idle.
  const model = await pipeline('automatic-speech-recognition', MODEL, {
    device: 'wasm',
    dtype: 'q8',
    progress_callback: report,
  });
  transcriber = { model, device: 'q8', gpu: 'q8' };
  self.postMessage({
    type: 'progress',
    progress: 100,
    file: 'Starting Whisper Large Turbo',
    phase: 'start',
    status: 'ready',
  });
  return transcriber.device;
}

function wordsFromChunks(chunks, shift) {
  const words = [];
  for (const chunk of chunks || []) {
    const text = String(chunk?.text || '').replace(/\s+/g, ' ').trim();
    const stamp = chunk?.timestamp || [];
    let start = Number(stamp[0]);
    let end = Number(stamp[1]);
    if (!text || !Number.isFinite(start)) continue;
    if (!Number.isFinite(end) || end <= start) end = start + Math.max(0.2, text.length * 0.04);
    const parts = text.split(' ').filter(Boolean);
    const weights = parts.map((part) => Math.max(1, part.length));
    const total = weights.reduce((sum, weight) => sum + weight, 0);
    const span = end - start;
    let cursor = start;
    parts.forEach((part, index) => {
      const duration = span * (weights[index] / total);
      words.push({
        text: part,
        timestamp: [cursor + shift, cursor + duration + shift],
      });
      cursor += duration;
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
      const options = {
        return_timestamps: true,
        chunk_length_s: 30,
        stride_length_s: 5,
        task: 'transcribe',
        temperature: 0,
      };
      if (message.language) options.language = message.language;
      let progress = 0.05;
      self.postMessage({
        type: 'listen',
        progress,
        label: 'Listening to the voice…',
      });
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
        const output = await transcriber.model(message.samples, options);
        const chunks = wordsFromChunks(output?.chunks, 0);
        self.postMessage({
          type: 'result',
          text: chunks.map((chunk) => chunk.text).join(' ').trim(),
          chunks,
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
