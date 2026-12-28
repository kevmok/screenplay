/**
 * Self-contained interactive HTML tour exporter (`--format tour` / `screenplay export-tour`).
 *
 * Emits either:
 * - Standalone single-file HTML (`.html`) with inlined WebP/JPEG data URLs (and optional audio), or
 * - Sidecar folder bundle (`index.html`, `tour.json`, `images/step-XX.<ext>`, optional `audio/`).
 */
import { copyFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { Effect } from "effect";
import { RenderError, messageOf } from "../errors.js";
import type { UserScenarioConfig } from "../types.js";
import {
  compileSteps,
  renderStepImage,
  toTourDocument,
  type CompiledTour,
  type ImageEncoding,
  type TourDocument,
} from "./steps-ir.js";

export interface TourExportOptions {
  recordingDir: string;
  /** Output `.html` file path or folder path (default `<recordingDir>/tour.html`). */
  outPath?: string;
  /** Emit sidecar folder (`index.html`, `tour.json`, `images/`, `audio/`). Auto-enabled when `outPath` has no `.html`/`.htm` extension. */
  sidecar?: boolean;
  /** Also write a sibling `tour.json` when emitting a standalone `.html` file. */
  writeManifest?: boolean;
  /** Override tour title. */
  title?: string;
  /** Image encoding for exported frames (default `"webp"`). */
  encoding?: ImageEncoding;
  /** Image quality 0-100 (default 84). */
  quality?: number;
  /** Include cached voiceover clips when present (default true). */
  audio?: boolean;
  /** Optional call-to-action button shown on the final step. */
  cta?: { label: string; url: string };
  config?: UserScenarioConfig;
  resetLook?: boolean;
  log?: (msg: string) => void;
}

export interface TourExportResult {
  htmlFile: string;
  manifestFile?: string;
  imagesDir?: string;
  audioDir?: string;
  steps: number;
  chapters: number;
  bytes: number;
  standalone: boolean;
  document: TourDocument;
}

interface EmbeddedStep {
  index: number;
  title: string;
  action?: string;
  detail?: string;
  t: number;
  durationMs: number;
  chapter?: { index: number; name: string };
  url?: string;
  target?: {
    role: string;
    name: string;
    nth?: number;
    box: { x: number; y: number; width: number; height: number };
  };
  hotspot?: {
    x: number;
    y: number;
    leftPct: number;
    topPct: number;
    widthPct: number;
    heightPct: number;
    source: "layout" | "callout" | "click";
  };
  caption?: string;
  callout?: string;
  alt: string;
  image: string;
  audio?: string;
}

interface EmbeddedTourData {
  version: 1;
  title: string;
  durationMs: number;
  viewport: { width: number; height: number };
  chapters: TourDocument["chapters"];
  steps: EmbeddedStep[];
  cta?: { label: string; url: string };
}

/** Escape HTML special characters for safe interpolation. */
export const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");

/** Safely embed JSON inside a `<script>` tag without breaking out via `</script>`. */
export const safeJsonForScript = (value: unknown): string =>
  JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");

function isHtmlPath(filePath: string): boolean {
  const ext = extname(filePath).toLowerCase();
  return ext === ".html" || ext === ".htm";
}

function stepImageName(index: number, total: number, ext: string): string {
  const width = Math.max(2, String(total).length);
  return `step-${String(index).padStart(width, "0")}.${ext}`;
}

export function buildTourHtml(data: EmbeddedTourData): string {
  const title = escapeHtml(data.title);
  const payload = safeJsonForScript(data);
  const aspect = `${data.viewport.width} / ${data.viewport.height}`;

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root {
    --sp-bg: #0e1015;
    --sp-surface: #171a22;
    --sp-surface-2: #1f2430;
    --sp-border: rgba(255, 255, 255, 0.12);
    --sp-text: #f5f7fb;
    --sp-muted: #9aa3b2;
    --sp-accent: #ffb020;
    --sp-accent-ink: #111318;
    --sp-radius: 12px;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    background: var(--sp-bg);
    color: var(--sp-text);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
    line-height: 1.45;
  }
  .sp-tour {
    display: flex;
    flex-direction: column;
    min-height: 100%;
    max-width: 1280px;
    margin: 0 auto;
    padding: clamp(10px, 2vw, 20px);
    gap: 12px;
  }
  .sp-header {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
  }
  .sp-title {
    margin: 0;
    font-size: clamp(15px, 1.8vw, 19px);
    font-weight: 600;
    letter-spacing: -0.01em;
  }
  .sp-meta {
    display: flex;
    align-items: center;
    gap: 10px;
    font-size: 13px;
    color: var(--sp-muted);
    font-variant-numeric: tabular-nums;
  }
  .sp-chapters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .sp-chapter-pill {
    appearance: none;
    border: 1px solid var(--sp-border);
    background: var(--sp-surface);
    color: var(--sp-muted);
    border-radius: 999px;
    padding: 5px 12px;
    font-size: 12px;
    font-weight: 500;
    cursor: pointer;
    transition: background-color 140ms ease, color 140ms ease, border-color 140ms ease;
  }
  .sp-chapter-pill:hover { color: var(--sp-text); border-color: rgba(255, 255, 255, 0.28); }
  .sp-chapter-pill[aria-current="true"] {
    background: var(--sp-accent);
    color: var(--sp-accent-ink);
    border-color: var(--sp-accent);
    font-weight: 600;
  }
  .sp-stage-wrap {
    position: relative;
    width: 100%;
    aspect-ratio: ${aspect};
    background: #07080b;
    border: 1px solid var(--sp-border);
    border-radius: var(--sp-radius);
    overflow: hidden;
    box-shadow: 0 18px 48px rgba(0, 0, 0, 0.45);
  }
  .sp-stage-img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    user-select: none;
    -webkit-user-drag: none;
  }
  .sp-hotspot {
    position: absolute;
    border: 2px solid var(--sp-accent);
    border-radius: 8px;
    background: rgba(255, 176, 32, 0.14);
    box-shadow: 0 0 0 2px rgba(0, 0, 0, 0.55), 0 0 18px rgba(255, 176, 32, 0.45);
    cursor: pointer;
    padding: 0;
    z-index: 3;
    transition: transform 120ms ease, background-color 120ms ease;
  }
  .sp-hotspot:hover, .sp-hotspot:focus-visible {
    background: rgba(255, 176, 32, 0.28);
    outline: none;
    transform: scale(1.03);
  }
  .sp-hotspot::after {
    content: "";
    position: absolute;
    inset: -6px;
    border-radius: 12px;
    border: 2px solid var(--sp-accent);
    opacity: 0;
    pointer-events: none;
    animation: sp-pulse 1.8s ease-out infinite;
  }
  @keyframes sp-pulse {
    0% { opacity: 0.85; transform: scale(0.96); }
    70% { opacity: 0; transform: scale(1.18); }
    100% { opacity: 0; transform: scale(1.18); }
  }
  .sp-hotspot-badge {
    position: absolute;
    top: -11px;
    left: -11px;
    min-width: 22px;
    height: 22px;
    padding: 0 5px;
    border-radius: 999px;
    background: var(--sp-accent);
    color: var(--sp-accent-ink);
    border: 2px solid #fff;
    font-size: 11px;
    font-weight: 700;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    line-height: 1;
  }
  .sp-bubble {
    position: absolute;
    z-index: 4;
    max-width: min(320px, 78%);
    background: rgba(14, 16, 21, 0.94);
    color: var(--sp-text);
    border: 1px solid rgba(255, 176, 32, 0.55);
    border-radius: 10px;
    padding: 10px 13px;
    box-shadow: 0 12px 30px rgba(0, 0, 0, 0.5);
    font-size: 13px;
    pointer-events: none;
  }
  .sp-bubble strong { display: block; font-size: 13px; margin-bottom: 2px; color: #fff; }
  .sp-bubble span { display: block; color: #d3d8e2; }
  .sp-progress {
    width: 100%;
    height: 5px;
    background: var(--sp-surface-2);
    border-radius: 999px;
    overflow: hidden;
  }
  .sp-progress-fill {
    height: 100%;
    width: 0%;
    background: var(--sp-accent);
    transition: width 180ms ease;
  }
  .sp-footer {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: 10px;
    background: var(--sp-surface);
    border: 1px solid var(--sp-border);
    border-radius: var(--sp-radius);
    padding: 12px 14px;
  }
  .sp-step-copy {
    flex: 1 1 280px;
    min-width: 0;
  }
  .sp-step-title {
    margin: 0;
    font-size: 15px;
    font-weight: 600;
  }
  .sp-step-caption {
    margin: 3px 0 0;
    font-size: 13px;
    color: var(--sp-muted);
  }
  .sp-controls {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .sp-btn {
    appearance: none;
    border: 1px solid var(--sp-border);
    background: var(--sp-surface-2);
    color: var(--sp-text);
    border-radius: 8px;
    padding: 7px 13px;
    font-size: 13px;
    font-weight: 500;
    cursor: pointer;
    text-decoration: none;
    display: inline-flex;
    align-items: center;
    gap: 6px;
  }
  .sp-btn:hover:not(:disabled) { border-color: rgba(255, 255, 255, 0.3); }
  .sp-btn:focus-visible { outline: 2px solid var(--sp-accent); outline-offset: 2px; }
  .sp-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .sp-btn-primary {
    background: var(--sp-accent);
    color: var(--sp-accent-ink);
    border-color: var(--sp-accent);
    font-weight: 600;
  }
  .sp-hidden { display: none !important; }
  @media (prefers-reduced-motion: reduce) {
    .sp-hotspot::after { animation: none; opacity: 0; }
    .sp-hotspot, .sp-progress-fill, .sp-chapter-pill { transition: none; }
  }
</style>
</head>
<body>
<main class="sp-tour" id="sp-tour" role="region" aria-label="${title}">
  <header class="sp-header">
    <h1 class="sp-title">${title}</h1>
    <div class="sp-meta">
      <button type="button" class="sp-btn sp-hidden" id="sp-audio-toggle" aria-pressed="false">Audio Off</button>
      <span id="sp-counter">Step 1 of 1</span>
    </div>
  </header>
  <nav class="sp-chapters sp-hidden" id="sp-chapters" aria-label="Chapters"></nav>
  <section class="sp-stage-wrap" id="sp-stage" aria-live="polite">
    <img class="sp-stage-img" id="sp-img" alt="" draggable="false">
    <button type="button" class="sp-hotspot sp-hidden" id="sp-hotspot">
      <span class="sp-hotspot-badge" id="sp-hotspot-badge">1</span>
    </button>
    <div class="sp-bubble sp-hidden" id="sp-bubble" role="note">
      <strong id="sp-bubble-title"></strong>
      <span id="sp-bubble-body"></span>
    </div>
  </section>
  <div class="sp-progress" role="progressbar" aria-valuemin="1" aria-valuemax="1" aria-valuenow="1" id="sp-progressbar">
    <div class="sp-progress-fill" id="sp-progress-fill"></div>
  </div>
  <footer class="sp-footer">
    <div class="sp-step-copy">
      <h2 class="sp-step-title" id="sp-step-title"></h2>
      <p class="sp-step-caption" id="sp-step-caption"></p>
    </div>
    <div class="sp-controls">
      <button type="button" class="sp-btn" id="sp-prev" aria-label="Previous step">Previous</button>
      <button type="button" class="sp-btn sp-btn-primary" id="sp-next" aria-label="Next step">Next</button>
      <a class="sp-btn sp-btn-primary sp-hidden" id="sp-cta" target="_blank" rel="noopener noreferrer"></a>
    </div>
  </footer>
  <audio id="sp-audio" preload="none"></audio>
</main>
<script type="application/json" id="sp-tour-data">${payload}</script>
<script>
(() => {
  const dataEl = document.getElementById("sp-tour-data");
  const data = JSON.parse(dataEl.textContent || "{}");
  const steps = Array.isArray(data.steps) ? data.steps : [];
  if (!steps.length) return;

  const img = document.getElementById("sp-img");
  const hotspot = document.getElementById("sp-hotspot");
  const hotspotBadge = document.getElementById("sp-hotspot-badge");
  const bubble = document.getElementById("sp-bubble");
  const bubbleTitle = document.getElementById("sp-bubble-title");
  const bubbleBody = document.getElementById("sp-bubble-body");
  const counter = document.getElementById("sp-counter");
  const stepTitle = document.getElementById("sp-step-title");
  const stepCaption = document.getElementById("sp-step-caption");
  const progressBar = document.getElementById("sp-progressbar");
  const progressFill = document.getElementById("sp-progress-fill");
  const prevBtn = document.getElementById("sp-prev");
  const nextBtn = document.getElementById("sp-next");
  const ctaLink = document.getElementById("sp-cta");
  const chaptersNav = document.getElementById("sp-chapters");
  const audioEl = document.getElementById("sp-audio");
  const audioToggle = document.getElementById("sp-audio-toggle");

  let idx = 0;
  let audioEnabled = false;
  let completedSent = false;
  const hasAnyAudio = steps.some((s) => Boolean(s.audio));

  function post(type, extra) {
    try {
      window.parent?.postMessage({ source: "screenplay", type, ...extra }, "*");
    } catch {}
  }

  if (data.cta && data.cta.label && data.cta.url) {
    ctaLink.textContent = data.cta.label;
    ctaLink.href = data.cta.url;
    ctaLink.addEventListener("click", () => {
      post("screenplay:cta_clicked", { step: steps[idx].index, url: data.cta.url, label: data.cta.label });
    });
  }

  if (hasAnyAudio) {
    audioToggle.classList.remove("sp-hidden");
    audioToggle.addEventListener("click", () => {
      audioEnabled = !audioEnabled;
      audioToggle.setAttribute("aria-pressed", String(audioEnabled));
      audioToggle.textContent = audioEnabled ? "Audio On" : "Audio Off";
      if (!audioEnabled) audioEl.pause();
      else playStepAudio(steps[idx]);
    });
  }

  const chapterButtons = [];
  if (Array.isArray(data.chapters) && data.chapters.length) {
    chaptersNav.classList.remove("sp-hidden");
    for (const ch of data.chapters) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "sp-chapter-pill";
      btn.textContent = ch.name;
      btn.addEventListener("click", () => {
        const targetIdx = steps.findIndex((s) => s.index >= ch.firstStep);
        if (targetIdx >= 0) go(targetIdx);
      });
      chaptersNav.appendChild(btn);
      chapterButtons.push({ ch, btn });
    }
  }

  function playStepAudio(step) {
    audioEl.pause();
    if (!audioEnabled || !step.audio) return;
    audioEl.src = step.audio;
    const p = audioEl.play();
    if (p && typeof p.catch === "function") p.catch(() => {});
  }

  function positionBubble(step) {
    const text = step.callout || step.caption;
    if (!step.hotspot || !text) {
      bubble.classList.add("sp-hidden");
      return;
    }
    bubbleTitle.textContent = step.title;
    bubbleBody.textContent = text;
    bubble.style.top = "";
    bubble.style.bottom = "";
    bubble.style.left = "";
    bubble.style.right = "";
    bubble.style.transform = "";
    const hs = step.hotspot;
    const cx = hs.leftPct + hs.widthPct / 2;
    const cy = hs.topPct + hs.heightPct / 2;
    if (cy < 58) {
      bubble.style.top = Math.min(82, hs.topPct + hs.heightPct + 3) + "%";
    } else {
      bubble.style.bottom = Math.min(82, 100 - hs.topPct + 3) + "%";
    }
    if (cx < 32) {
      bubble.style.left = Math.max(2, hs.leftPct) + "%";
    } else if (cx > 68) {
      bubble.style.right = Math.max(2, 100 - (hs.leftPct + hs.widthPct)) + "%";
    } else {
      bubble.style.left = Math.max(12, Math.min(88, cx)) + "%";
      bubble.style.transform = "translateX(-50%)";
    }
    bubble.classList.remove("sp-hidden");
  }

  function render() {
    const step = steps[idx];
    img.src = step.image;
    img.alt = step.alt || step.title;
    counter.textContent = "Step " + step.index + " of " + steps.length;
    stepTitle.textContent = step.title;
    stepCaption.textContent = step.caption || step.callout || (step.url ? step.url : "");

    const pct = steps.length <= 1 ? 100 : Math.round(((idx + 1) / steps.length) * 100);
    progressFill.style.width = pct + "%";
    progressBar.setAttribute("aria-valuemax", String(steps.length));
    progressBar.setAttribute("aria-valuenow", String(idx + 1));

    prevBtn.disabled = idx === 0;
    const isLast = idx === steps.length - 1;
    nextBtn.disabled = isLast;
    if (data.cta && data.cta.label && data.cta.url) {
      ctaLink.classList.toggle("sp-hidden", !isLast);
      nextBtn.classList.toggle("sp-hidden", isLast);
    }

    if (step.hotspot) {
      const hs = step.hotspot;
      hotspot.style.left = hs.leftPct + "%";
      hotspot.style.top = hs.topPct + "%";
      hotspot.style.width = Math.max(2.5, hs.widthPct) + "%";
      hotspot.style.height = Math.max(3.5, hs.heightPct) + "%";
      hotspot.setAttribute("aria-label", step.alt || step.title);
      hotspotBadge.textContent = String(step.index);
      hotspot.classList.remove("sp-hidden");
    } else {
      hotspot.classList.add("sp-hidden");
    }
    positionBubble(step);

    for (const { ch, btn } of chapterButtons) {
      const active = Boolean(step.chapter && step.chapter.index === ch.index);
      btn.setAttribute("aria-current", active ? "true" : "false");
    }

    playStepAudio(step);
    post("screenplay:step_viewed", {
      step: step.index,
      totalSteps: steps.length,
      chapter: step.chapter ? step.chapter.name : null,
      title: step.title,
      t: step.t,
    });
    if (isLast && !completedSent) {
      completedSent = true;
      post("screenplay:completed", {
        totalSteps: steps.length,
        durationMs: data.durationMs || 0,
      });
    }
  }

  function go(nextIdx) {
    const clamped = Math.max(0, Math.min(steps.length - 1, nextIdx));
    if (clamped === idx && img.getAttribute("src")) return;
    idx = clamped;
    render();
  }

  prevBtn.addEventListener("click", () => go(idx - 1));
  nextBtn.addEventListener("click", () => go(idx + 1));
  hotspot.addEventListener("click", () => go(idx + 1));

  window.addEventListener("keydown", (ev) => {
    if (ev.target && (ev.target.tagName === "INPUT" || ev.target.tagName === "TEXTAREA")) return;
    if (ev.key === "ArrowRight" || ev.key === " ") {
      ev.preventDefault();
      go(idx + 1);
    } else if (ev.key === "ArrowLeft") {
      ev.preventDefault();
      go(idx - 1);
    } else if (ev.key === "Home") {
      ev.preventDefault();
      go(0);
    } else if (ev.key === "End") {
      ev.preventDefault();
      go(steps.length - 1);
    }
  });

  render();
})();
</script>
</body>
</html>
`;
}

function writeTourFromCompiled(
  tour: CompiledTour,
  opts: TourExportOptions,
): Effect.Effect<TourExportResult, RenderError> {
  return Effect.gen(function* () {
    const log = opts.log ?? (() => {});
    const defaultOut = opts.sidecar
      ? join(tour.recordingDir, "tour")
      : join(tour.recordingDir, "tour.html");
    const targetPath = resolve(opts.outPath ?? defaultOut);
    const standalone = opts.sidecar === true ? false : isHtmlPath(targetPath);

    const outDir = standalone ? dirname(targetPath) : targetPath;
    const htmlFile = standalone ? targetPath : join(outDir, "index.html");
    const manifestFile =
      !standalone || opts.writeManifest
        ? join(
            outDir,
            standalone ? `${basename(targetPath, extname(targetPath))}.json` : "tour.json",
          )
        : undefined;
    const imagesDir = standalone ? undefined : join(outDir, "images");
    const audioDir = standalone ? undefined : join(outDir, "audio");

    mkdirSync(outDir, { recursive: true });
    if (imagesDir) mkdirSync(imagesDir, { recursive: true });

    const encoding: ImageEncoding = opts.encoding ?? "webp";
    const quality = opts.quality ?? 84;
    const includeAudio = opts.audio !== false;
    const total = tour.steps.length;
    const embeddedSteps: EmbeddedStep[] = [];
    let copiedAudio = false;

    for (const compiled of tour.steps) {
      const rendered = yield* renderStepImage(compiled, tour.viewport, { encoding, quality });
      let imageRef: string;
      if (standalone) {
        imageRef = `data:${rendered.mime};base64,${rendered.buffer.toString("base64")}`;
      } else {
        const fileName = stepImageName(compiled.step.index, total, rendered.ext);
        writeFileSync(join(imagesDir!, fileName), rendered.buffer);
        imageRef = `images/${fileName}`;
      }

      let audioRef: string | undefined;
      if (includeAudio && compiled.voiceoverPath) {
        if (standalone) {
          const audioBuf = yield* Effect.try({
            try: () => readFileSync(compiled.voiceoverPath!),
            catch: (cause) =>
              new RenderError({
                message: `Could not read voiceover clip ${compiled.voiceoverPath}: ${messageOf(cause)}`,
                cause,
              }),
          });
          audioRef = `data:audio/wav;base64,${audioBuf.toString("base64")}`;
        } else {
          if (!copiedAudio && audioDir) {
            mkdirSync(audioDir, { recursive: true });
            copiedAudio = true;
          }
          const audioName = basename(compiled.voiceoverPath);
          copyFileSync(compiled.voiceoverPath, join(audioDir!, audioName));
          audioRef = `audio/${audioName}`;
        }
      }

      const s = compiled.step;
      embeddedSteps.push({
        index: s.index,
        title: s.title,
        ...(s.action ? { action: s.action } : {}),
        ...(s.detail ? { detail: s.detail } : {}),
        t: s.t,
        durationMs: s.durationMs,
        ...(s.chapter ? { chapter: s.chapter } : {}),
        ...(s.url ? { url: s.url } : {}),
        ...(s.target ? { target: s.target } : {}),
        ...(s.hotspot
          ? {
              hotspot: {
                x: s.hotspot.x,
                y: s.hotspot.y,
                leftPct: s.hotspot.leftPct,
                topPct: s.hotspot.topPct,
                widthPct: s.hotspot.widthPct,
                heightPct: s.hotspot.heightPct,
                source: s.hotspot.source,
              },
            }
          : {}),
        ...(s.caption ? { caption: s.caption } : {}),
        ...(s.callout ? { callout: s.callout } : {}),
        alt: s.alt,
        image: imageRef,
        ...(audioRef ? { audio: audioRef } : {}),
      });
    }

    const doc = toTourDocument(tour);
    const html = buildTourHtml({
      version: 1,
      title: tour.title,
      durationMs: tour.durationMs,
      viewport: tour.viewport,
      chapters: tour.chapters,
      steps: embeddedSteps,
      ...(opts.cta ? { cta: opts.cta } : {}),
    });

    writeFileSync(htmlFile, html, "utf8");
    if (manifestFile) {
      writeFileSync(manifestFile, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    }
    const bytes = Buffer.byteLength(html, "utf8");
    log(
      `Wrote interactive HTML tour (${total} step${total === 1 ? "" : "s"}, ${standalone ? "standalone" : "sidecar"}) -> ${htmlFile}`,
    );

    return {
      htmlFile,
      ...(manifestFile ? { manifestFile } : {}),
      ...(imagesDir ? { imagesDir } : {}),
      ...(copiedAudio && audioDir ? { audioDir } : {}),
      steps: total,
      chapters: tour.chapters.length,
      bytes,
      standalone,
      document: doc,
    };
  });
}

/** Export a recorded take as a self-contained interactive HTML tour. */
export const exportTour = Effect.fn("exporters.exportTour")(function* (
  opts: TourExportOptions,
): Effect.fn.Return<TourExportResult, RenderError> {
  const tour = yield* compileSteps({
    recordingDir: opts.recordingDir,
    config: opts.config,
    resetLook: opts.resetLook,
    title: opts.title,
  });
  return yield* writeTourFromCompiled(tour, opts);
});
