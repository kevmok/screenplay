import assert from "node:assert/strict";
import { createCanvas } from "@napi-rs/canvas";

// A deterministic page with high-frequency text and hard edges through the redaction boxes.
export function page(width, height) {
  const canvas = createCanvas(width, height);
  const c = canvas.getContext("2d");
  c.fillStyle = "#fafbfd";
  c.fillRect(0, 0, width, height);
  c.fillStyle = "#202944";
  c.fillRect(0, 0, width, 66);
  c.fillStyle = "#62d6aa";
  c.fillRect(16, 12, 21, 21);
  c.font = "bold 20px Arial";
  c.fillStyle = "#ffffff";
  c.fillText("Workspace", 52, 31);
  c.font = "16px Arial";
  for (let y = 72; y < height; y += 64) {
    c.fillStyle = "#e2e8f3";
    c.fillRect(16, y + 54, width - 32, 1);
    c.fillStyle = "#4874cf";
    c.fillRect(24, y + 12, 32, 32);
    c.fillStyle = "#273558";
    c.fillText("Draft proposal · reference " + y, 80, y + 34);
    c.fillStyle = "#ccdcff";
    c.fillRect(width - 180, y + 14, 148, 30);
  }
  return canvas.toBuffer("image/png");
}

// Mean local SSIM over non-overlapping 8x8 RGB channel blocks, population moments.
// PSNR and MAE include every RGB sample. Verify opaque alpha separately.
export function compare(a, b, w, h) {
  assert.equal((w % 8) + (h % 8), 0);
  assert.equal(a.length, w * h * 4);
  assert.equal(b.length, a.length);
  let square = 0,
    absolute = 0,
    similarity = 0;
  for (let i = 3; i < a.length; i += 4) {
    assert.equal(a[i], 255);
    assert.equal(b[i], 255);
  }
  for (let y = 0; y < h; y += 8)
    for (let x = 0; x < w; x += 8)
      for (let c = 0; c < 3; c++) {
        let s = 0,
          t = 0,
          ss = 0,
          tt = 0,
          st = 0;
        for (let j = 0; j < 8; j++)
          for (let i = 0; i < 8; i++) {
            const at = ((y + j) * w + x + i) * 4 + c;
            const u = a[at],
              v = b[at];
            s += u;
            t += v;
            ss += u * u;
            tt += v * v;
            st += u * v;
            square += (u - v) ** 2;
            absolute += Math.abs(u - v);
          }
        const m = s / 64,
          n = t / 64;
        const c1 = 2.55 ** 2,
          c2 = 7.65 ** 2;
        similarity +=
          ((2 * m * n + c1) * (2 * (st / 64 - m * n) + c2)) /
          ((m * m + n * n + c1) * ((ss + tt) / 64 - m * m - n * n + c2));
      }
  const count = w * h * 3;
  return {
    ssim: (similarity * 64) / count,
    psnr: 10 * Math.log10((255 ** 2 * count) / square),
    mae: absolute / count,
  };
}
