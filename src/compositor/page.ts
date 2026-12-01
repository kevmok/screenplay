import { drawComposite } from "./draw.js";

/**
 * The fallback compositor page. It runs inside headless Chromium and draws one frame at a time
 * from instructions sent by Node, with the same drawing function the native renderer uses.
 * Kept as a string so the package has no asset files.
 */
export const compositorHtml = `<!doctype html>
<html><head><meta charset="utf-8"><style>
  html,body{margin:0;padding:0;overflow:hidden}
  body{width:100vw;height:100vh;background-size:cover;background-position:center}
  canvas{display:block;position:absolute;left:0;top:0}
</style></head><body><canvas id="c"></canvas><script>
(() => {
  // Run from source, tsx wraps named functions in __name(); the page needs it defined.
  globalThis.__name ??= (f) => f;
  const drawComposite = ${drawComposite.toString()};
  const canvas = document.getElementById('c');
  let env = null, imgFile = null;

  window.__setup = (c) => {
    canvas.width = c.width; canvas.height = c.height;
    canvas.style.width = c.width + 'px'; canvas.style.height = c.height + 'px';
    env = {
      ctx: canvas.getContext('2d', { alpha: false }), canvas, setup: c, img: null, bg: null, cache: {},
      makeCanvas: (w, h) => { const x = document.createElement('canvas'); x.width = w; x.height = h; return x; },
      makePath: (d) => new Path2D(d),
    };
    document.body.style.background = c.background;
    if (c.backgroundImage) {
      document.body.style.backgroundImage = 'url(' + JSON.stringify(c.backgroundImage) + ')';
      document.body.style.backgroundSize = c.backgroundFit || 'cover';
    }
  };

  window.__setBackground = (dataUrl) => new Promise((resolve, reject) => {
    const i = new Image();
    i.onload = () => { env.bg = i; resolve(); };
    i.onerror = () => reject(new Error('background load failed'));
    i.src = dataUrl;
  });
  window.__showCanvas = (on) => { canvas.style.display = on ? 'block' : 'none'; };

  const loadFrame = (file) => new Promise((resolve, reject) => {
    if (imgFile === file) return resolve();
    const i = new Image();
    i.onload = () => { env.img = i; imgFile = file; resolve(); };
    i.onerror = () => reject(new Error('frame load failed: ' + file));
    i.src = '/frames/' + file;
  });

  // Full frame: load source, draw, and return the encoded image as base64.
  window.__render = async (f, lossless) => {
    await loadFrame(f.file);
    drawComposite(env, f);
    const blob = await new Promise((r) => canvas.toBlob(r, lossless ? 'image/png' : 'image/jpeg', 0.95));
    const u = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < u.length; i += 0x8000) bin += String.fromCharCode.apply(null, u.subarray(i, i + 0x8000));
    return btoa(bin);
  };
})();
</script></body></html>`;
