const HALLUCINATIONS = new Set([
  'thanks for watching',
  'thank you for watching',
  'thanks for listening',
  'thank you for listening',
  'please subscribe',
  'please like and subscribe',
  'subtitles by the amaraorg community',
  'subtitles by the amara org community',
  'subtitle by',
  'translated by',
  'music',
  'applause',
  'silence',
]);

function normalizePhrase(text) {
  return text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function isHallucination(text) {
  const phrase = normalizePhrase(text);
  if (!phrase) return true;
  if (HALLUCINATIONS.has(phrase)) return true;
  if (/^(subtitle|subtitles|caption|captions)\b/.test(phrase) && phrase.length < 48) return true;
  return false;
}

export function isRtlText(text) {
  return /[\u0590-\u05FF\u0600-\u06FF\u0750-\u077F\u08A0-\u08FF\uFB50-\uFDFF\uFE70-\uFEFF]/.test(text || '');
}

function spokenTime(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const number = Number(value);
  return Number.isFinite(number) ? number : NaN;
}

export function buildCues(chunks) {
  const words = [];
  for (const chunk of chunks || []) {
    const text = String(chunk?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    const stamp = chunk.timestamp || [];
    let start = spokenTime(stamp[0]);
    let end = spokenTime(stamp[1]);
    const previous = words[words.length - 1];
    if (!Number.isFinite(start)) start = previous ? previous.end : 0;
    if (!Number.isFinite(end) || end <= start) end = start + Math.max(0.24, text.length * 0.05);
    words.push({ text, start, end });
  }
  words.sort((a, b) => a.start - b.start);

  const cues = [];
  let current = [];

  const flush = () => {
    if (!current.length) return;
    const text = current.map((word) => word.text).join(' ').replace(/\s+/g, ' ').trim();
    if (text && !isHallucination(text)) {
      cues.push({
        id: crypto.randomUUID(),
        start: current[0].start,
        end: current[current.length - 1].end,
        text,
        words: current.map((word) => ({ ...word })),
        edited: false,
      });
    }
    current = [];
  };

  for (const word of words) {
    if (!current.length) {
      current.push(word);
      continue;
    }
    const previous = current[current.length - 1];
    const joined = `${current.map((item) => item.text).join(' ')} ${word.text}`;
    const gap = word.start - previous.end;
    const duration = word.end - current[0].start;
    const sentence = /[.?!۔؟]$/.test(previous.text);
    if (gap > 0.55 || joined.length > 46 || current.length >= 8 || duration > 3.5 || sentence) {
      flush();
    }
    current.push(word);
  }
  flush();

  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    const next = cues[index + 1];
    const spokenEnd = Math.max(cue.end, cue.start + 0.2);
    if (!next) {
      cue.end = spokenEnd + 0.8;
      continue;
    }
    const gap = next.start - spokenEnd;
    if (gap > 0 && gap <= 1.6) cue.end = next.start;
    else if (gap > 1.6) cue.end = spokenEnd + 0.8;
    else cue.end = spokenEnd;
  }

  return cues;
}

export function cueAt(cues, time, offset = 0) {
  const t = time - offset;
  for (let index = 0; index < cues.length; index += 1) {
    const cue = cues[index];
    if (t >= cue.start && t <= cue.end) return cue;
  }
  return null;
}

export function applyTranscriptText(cues, text) {
  const lines = String(text || '').split('\n').map((line) => line.replace(/\s+/g, ' ').trim());
  while (lines.length && !lines[lines.length - 1]) lines.pop();
  const next = [];
  lines.forEach((line, index) => {
    if (!line) return;
    const cue = cues[index];
    if (cue && line === cue.text) {
      next.push(cue);
      return;
    }
    if (cue) {
      next.push({ ...cue, text: line, edited: true, words: retimedWords(cue, line) });
      return;
    }
    const previous = next[next.length - 1];
    const start = previous ? previous.end : 0;
    const created = {
      id: crypto.randomUUID(),
      start,
      end: start + 2,
      text: line,
      edited: true,
      words: [],
    };
    created.words = retimedWords(created, line);
    next.push(created);
  });
  return next;
}

export function cuesFromTranscriptJson(raw) {
  let data;
  try {
    data = JSON.parse(String(raw || '').trim());
  } catch {
    throw new Error('That text is not valid JSON.');
  }
  const list = Array.isArray(data) ? data : data?.cues;
  if (!Array.isArray(list)) throw new Error('Caption JSON needs a cues list.');
  const cues = [];
  list.forEach((item) => {
    const text = String(item?.text || '').replace(/\s+/g, ' ').trim();
    const start = Number(item?.start);
    let end = Number(item?.end);
    const duration = Number(item?.duration);
    if (!text || !Number.isFinite(start) || start < 0) return;
    if (!Number.isFinite(end) || end <= start) {
      end = start + (Number.isFinite(duration) && duration > 0 ? duration : 2);
    }
    const cue = {
      id: crypto.randomUUID(),
      start,
      end,
      text,
      edited: true,
      words: [],
    };
    cue.words = wordsFromJson(item?.words, cue) || retimedWords(cue, text);
    cues.push(cue);
  });
  if (!cues.length) throw new Error('No captions found in that JSON.');
  cues.sort((a, b) => a.start - b.start);
  return cues;
}

// Keeps hand-checked per-word times when a fixed JSON is pasted back in.
function wordsFromJson(raw, cue) {
  if (!Array.isArray(raw) || !raw.length) return null;
  const words = [];
  let cursor = cue.start;
  for (const item of raw) {
    const text = String(item?.text || '').replace(/\s+/g, ' ').trim();
    if (!text) continue;
    let start = spokenTime(item?.start);
    let end = spokenTime(item?.end);
    if (!Number.isFinite(start)) start = cursor;
    if (!Number.isFinite(end) || end <= start) end = start + 0.24;
    cursor = end;
    words.push({ text, start, end });
  }
  return words.length ? words : null;
}

export function retimedWords(cue, text) {
  const parts = text.split(/\s+/).filter(Boolean);
  if (!parts.length) return [];
  const span = Math.max(0.05, (cue.end - cue.start) / parts.length);
  return parts.map((word, index) => ({
    text: word,
    start: cue.start + span * index,
    end: cue.start + span * (index + 1),
  }));
}
