export const MAX_SIGNATURE_PIXELS = 12_000_000;
export const MAX_SIGNATURE_BYTES = 2_000_000;
export const SIGNATURE_VISIBLE_ALPHA = 16;
/** A stored signature is the ink alone, at most this large, with this margin. */
export const SIGNATURE_MAX_WIDTH = 1600;
export const SIGNATURE_MAX_HEIGHT = 600;
export const SIGNATURE_MARGIN = 8;

/** The smallest rectangle around the visible ink, or undefined when there is none. */
export function inkBounds(
  pixels: Uint8Array | Uint8ClampedArray,
  width: number,
  height: number,
) {
  let left = width,
    top = height,
    right = -1,
    bottom = -1;
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++)
      if (pixels[(y * width + x) * 4 + 3] > SIGNATURE_VISIBLE_ALPHA) {
        left = Math.min(left, x);
        right = Math.max(right, x);
        top = Math.min(top, y);
        bottom = Math.max(bottom, y);
      }
  if (right < left || bottom < top) return;
  return { left, top, width: right - left + 1, height: bottom - top + 1 };
}

/**
 * Remove a white matte in place, keeping the same appearance over white.
 * Common white becomes transparency, including gray antialiased stroke edges.
 * At least one resulting color channel is zero, making repeated cleanup stable.
 */
export function removeWhiteBackground(
  pixels: Uint8Array | Uint8ClampedArray,
): boolean {
  let visibleInk = false;
  for (let offset = 0; offset < pixels.length; offset += 4) {
    const alpha = pixels[offset + 3];
    if (alpha === 0) continue;
    const white = Math.min(
      pixels[offset],
      pixels[offset + 1],
      pixels[offset + 2],
    );
    if (white >= 245) {
      pixels[offset] =
        pixels[offset + 1] =
        pixels[offset + 2] =
        pixels[offset + 3] =
          0;
      continue;
    }
    if (white > 0) {
      const ink = 255 - white;
      pixels[offset] = Math.round(((pixels[offset] - white) * 255) / ink);
      pixels[offset + 1] = Math.round(
        ((pixels[offset + 1] - white) * 255) / ink,
      );
      pixels[offset + 2] = Math.round(
        ((pixels[offset + 2] - white) * 255) / ink,
      );
      pixels[offset + 3] = Math.round((alpha * ink) / 255);
    }
    if (pixels[offset + 3] > SIGNATURE_VISIBLE_ALPHA) visibleInk = true;
  }
  return visibleInk;
}
