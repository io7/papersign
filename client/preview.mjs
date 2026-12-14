// Renders the pages that carry fields, with every box drawn and labelled, so a
// person (or Claude) can check placement before anything is sent.
import { createCanvas } from "@napi-rs/canvas";
import { closePdf, openPdf, textBaseline } from "./anchors.mjs";

const COLOURS = ["#1f6feb", "#c2410c", "#15803d", "#7c3aed", "#be123c"];

// Labels PaperSign fills with today's date (shared/place-date.ts).
const DATE_LABEL = /^(?:date|dato|datum)$/;
const pad = (value) => String(value).padStart(2, "0");

/** What to draw in a signer's text field: a date for a date field, else the label. */
export function sampleText(label, today = new Date()) {
  const key = label
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[\s.:*]+/g, "");
  if (!DATE_LABEL.test(key)) return label;
  return `${pad(today.getDate())}.${pad(today.getMonth() + 1)}.${today.getFullYear()}`;
}

export function previewBoxes(plan, today = new Date()) {
  const boxes = [];
  plan.recipients.forEach((recipient, index) => {
    const colour = COLOURS[index % COLOURS.length];
    boxes.push({
      ...recipient.field,
      colour,
      label: `${index + 1}. ${recipient.name}: signature`,
    });
    for (const text of recipient.textFields)
      boxes.push({ ...text, colour, sample: sampleText(text.label, today) });
  });
  for (const text of plan.ownerText)
    boxes.push({ ...text, colour: "#475569", sample: text.text });
  return boxes;
}

export async function renderPreviews(pdfBytes, boxes, scale = 1.5) {
  const pdf = await openPdf(pdfBytes);
  const images = [];
  try {
    const pageIndexes = [...new Set(boxes.map((box) => box.pageIndex))].sort(
      (a, b) => a - b,
    );
    for (const pageIndex of pageIndexes) {
      const page = await pdf.getPage(pageIndex + 1);
      const viewport = page.getViewport({ scale });
      const canvas = createCanvas(
        Math.ceil(viewport.width),
        Math.ceil(viewport.height),
      );
      await page.render({
        canvas,
        viewport,
        background: "rgb(255,255,255)",
      }).promise;
      const context = canvas.getContext("2d");
      for (const box of boxes.filter((item) => item.pageIndex === pageIndex)) {
        const x = box.x * viewport.width,
          y = box.y * viewport.height,
          w = box.width * viewport.width,
          h = box.height * viewport.height;
        context.fillStyle = `${box.colour}1f`;
        context.fillRect(x, y, w, h);
        context.strokeStyle = box.colour;
        context.lineWidth = 2;
        context.strokeRect(x, y, w, h);
        if (box.sample !== undefined) {
          // Text fields show sample text at the size and on the line where
          // the server will stamp the signer's text.
          const { size, offset } = textBaseline(h / scale, box.fontSize);
          context.font = `${size * scale}px Helvetica, Arial, sans-serif`;
          context.fillStyle = box.colour;
          context.fillText(box.sample, x, y + offset * scale, w);
          continue;
        }
        // The label stays inside its box so it never hides the document text.
        const size = Math.max(7, Math.min(10 * scale, h - 4));
        context.font = `${Math.round(size)}px sans-serif`;
        context.fillStyle = box.colour;
        context.fillText(
          box.label,
          x + 4,
          y + Math.min(h - 3, size + 2),
          w - 8,
        );
      }
      images.push({ pageIndex, png: await canvas.encode("png") });
      page.cleanup();
    }
  } finally {
    await closePdf(pdf);
  }
  return images;
}
