import { WHISPER_MODEL } from './constants.js';

let worker;
let readyPromise;
const listeners = new Set();
const state = {
  status: 'idle',
  progress: 0,
  device: '',
  error: '',
  detail: 'Whisper Large Turbo',
  phase: 'download',
  loaded: 0,
  total: 0,
  listenProgress: null,
  listenLabel: '',
};

const DEVICE_KEY = 'lumina-whisper-device';

let pending = null;

function snapshot() {
  return { ...state };
}

function emit() {
  const next = snapshot();
  [...listeners].forEach((listener) => listener(next));
}

function ensureWorker() {
  if (worker) return;
  worker = new Worker(new URL('../workers/whisper.worker.js', import.meta.url), { type: 'module' });
  worker.onmessage = (event) => {
    const message = event.data || {};
    if (message.type === 'progress') {
      state.status = 'downloading';
      state.progress = message.progress || 0;
      state.detail = message.file || 'Whisper Large Turbo';
      state.phase = message.phase || (state.progress >= 99 ? 'start' : 'download');
      state.loaded = message.loaded || 0;
      state.total = message.total || 0;
      state.error = '';
      emit();
      return;
    }
    if (message.type === 'listen') {
      state.listenProgress = message.progress || 0;
      state.listenLabel = message.label || 'Listening to the voice…';
      emit();
      return;
    }
    if (message.type === 'ready') {
      state.status = 'ready';
      state.progress = 100;
      state.device = message.device || 'CPU';
      state.detail = 'Whisper Large Turbo';
      state.error = '';
      if (message.gpu) {
        try {
          localStorage.setItem(DEVICE_KEY, message.gpu);
        } catch {
          /* private mode */
        }
      }
      emit();
      return;
    }
    if (message.type === 'result') {
      state.listenProgress = null;
      state.listenLabel = '';
      emit();
      pending?.resolve(message);
      pending = null;
      return;
    }
    if (message.type === 'error') {
      const error = new Error(message.message || 'Whisper failed.');
      state.listenProgress = null;
      state.listenLabel = '';
      if (pending) {
        pending.reject(error);
        pending = null;
        emit();
        return;
      }
      state.status = 'error';
      state.error = error.message;
      emit();
    }
  };
  worker.onerror = (event) => {
    const error = new Error(event.message || 'The Whisper worker crashed.');
    state.status = 'error';
    state.error = error.message;
    emit();
    pending?.reject(error);
    pending = null;
  };
}

export function subscribeWhisper(listener) {
  listeners.add(listener);
  listener(snapshot());
  return () => listeners.delete(listener);
}

// Switching Whisper builds leaves the old weights sitting in the browser
// cache forever. They are never read again, so drop them.
async function pruneOldWeights() {
  const slug = WHISPER_MODEL.split('/').pop();
  try {
    for (const name of await caches.keys()) {
      const cache = await caches.open(name);
      for (const request of await cache.keys()) {
        if (/whisper/i.test(request.url) && !request.url.includes(slug)) {
          await cache.delete(request);
        }
      }
    }
  } catch {
    /* no cache access in this browser */
  }
}

export function preloadWhisper() {
  if (!readyPromise) {
    ensureWorker();
    state.status = 'downloading';
    state.detail = 'Whisper Large Turbo';
    emit();
    readyPromise = new Promise((resolve, reject) => {
      const stop = subscribeWhisper((next) => {
        if (next.status === 'ready') {
          stop();
          resolve(next);
        } else if (next.status === 'error') {
          stop();
          readyPromise = null;
          reject(new Error(next.error || 'Whisper failed to load.'));
        }
      });
      // Only a plan that already loaded on this machine is trusted, so the
      // second visit never probes or downloads anything it cannot use.
      let prefer = null;
      try {
        prefer = localStorage.getItem(DEVICE_KEY);
      } catch {
        prefer = null;
      }
      if (prefer !== 'fp16' && prefer !== 'q4' && prefer !== 'q8') prefer = null;
      pruneOldWeights().then(() => worker.postMessage({ type: 'load', prefer }));
    });
  }
  return readyPromise;
}

export async function transcribeAudio(samples, language) {
  await preloadWhisper();
  if (pending) throw new Error('A transcription is already running.');
  ensureWorker();
  return new Promise((resolve, reject) => {
    pending = { resolve, reject };
    worker.postMessage(
      { type: 'transcribe', samples, language: language || null },
      [samples.buffer],
    );
  });
}
