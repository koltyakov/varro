import { decodeNativeImage } from './ai-native-paint-analysis.mjs';
import { brightPixels, glyphContinuity } from './ai-native-paint-oracles.mjs';

// The caller crops to a one-line text range with a two-pixel registration margin.
export async function captureTextMask(png) {
  const image = await decodeNativeImage(png);
  const crop = { x: 2, y: 2, width: image.width - 4, height: image.height - 4 };
  const points = brightPixels(image, crop);
  if (
    points.length < 35 ||
    points.length >= crop.width * crop.height * 0.6 ||
    !points.some(([x]) => x < crop.width / 4) ||
    !points.some(([x]) => x >= (crop.width * 3) / 4)
  ) {
    throw new Error('Expected painted text across the reference range');
  }
  return async (next) => {
    const current = await decodeNativeImage(next);
    if (current.width !== image.width || current.height !== image.height)
      throw new Error('Text crop changed size');
    return glyphContinuity(current, crop, points);
  };
}
