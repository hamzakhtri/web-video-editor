import { HEIGHT, WIDTH } from './constants.js';
import { prepareStill } from './render.js';
import { imageKey } from './timeline.js';

export async function loadImageFile(file) {
  const key = imageKey(file.name);
  if (!key) throw new Error(`${file.name} needs a name like 1.jpg or 1_anything.jpg.`);
  const original = await createImageBitmap(file, { imageOrientation: 'from-image' });
  const thumbWidth = 280;
  const thumbHeight = Math.max(1, Math.round(original.height * (thumbWidth / original.width)));
  const thumbCanvas = document.createElement('canvas');
  thumbCanvas.width = thumbWidth;
  thumbCanvas.height = thumbHeight;
  const ctx = thumbCanvas.getContext('2d');
  ctx.drawImage(original, 0, 0, thumbWidth, thumbHeight);
  const source = await prepareStill(original, WIDTH, HEIGHT);
  if (source !== original) original.close?.();
  return {
    key,
    name: file.name,
    source,
    file,
    thumb: thumbCanvas.toDataURL('image/jpeg', 0.82),
  };
}
