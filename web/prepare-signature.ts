import {
  inkBounds,
  removeWhiteBackground,
  SIGNATURE_MARGIN,
  SIGNATURE_MAX_HEIGHT,
  SIGNATURE_MAX_WIDTH,
} from "../shared/signature-image";

function canvasOf(width: number, height: number) {
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext("2d", { willReadFrequently: true });
  if (!context)
    throw new Error("This browser could not prepare the signature.");
  return { canvas, context };
}
/** Takes the white away and cuts to the ink. Undefined when nothing is visible. */
function cut(source: HTMLCanvasElement, scale: boolean) {
  const { canvas, context } = canvasOf(source.width, source.height);
  context.drawImage(source, 0, 0);
  const pixels = context.getImageData(0, 0, canvas.width, canvas.height);
  removeWhiteBackground(pixels.data);
  const ink = inkBounds(pixels.data, canvas.width, canvas.height);
  if (!ink) return;
  context.putImageData(pixels, 0, 0);
  const factor = scale
    ? Math.min(
        1,
        SIGNATURE_MAX_WIDTH / ink.width,
        SIGNATURE_MAX_HEIGHT / ink.height,
      )
    : 1;
  const width = Math.max(1, Math.round(ink.width * factor)),
    height = Math.max(1, Math.round(ink.height * factor));
  const result = canvasOf(
    width + 2 * SIGNATURE_MARGIN,
    height + 2 * SIGNATURE_MARGIN,
  );
  result.context.imageSmoothingQuality = "high";
  result.context.drawImage(
    canvas,
    ink.left,
    ink.top,
    ink.width,
    ink.height,
    SIGNATURE_MARGIN,
    SIGNATURE_MARGIN,
    width,
    height,
  );
  return result.canvas;
}
/**
 * The signature as the server will store it, so that the signer sees that image
 * in the document before they accept, and not one with other margins or size.
 * Scaling leaves faint edges behind, so the scaled image is cut once more.
 * Undefined when nothing is visible.
 */
export function preparedSignature(source: HTMLCanvasElement) {
  const scaled = cut(source, true);
  return scaled && cut(scaled, false)?.toDataURL("image/png");
}
