/**
 * Chaptered hybrid web player exporter (`--format player`).
 *
 * Emits a folder containing:
 * - `timeline.json`: validated schema describing chapters, steps, caption cues, callouts, video & poster
 * - `screenplay-player.js`: zero-dependency `<screenplay-player>` custom web component
 * - `poster.jpg` (or `.webp`): redacted poster image for poster-first loading
 * - `player.html`: standalone demo page wiring `<screenplay-player>`
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";
import { Effect, Schema } from "effect";
import type { Types } from "effect";
import { RenderError } from "../errors.js";
import type { UserScenarioConfig } from "../types.js";
import {
  compileSteps,
  renderStepImage,
  TourChapter,
  TourStep,
  type CompiledTour,
  type ImageEncoding,
} from "./steps-ir.js";
import { escapeHtml } from "./tour.js";

// ---------------------------------------------------------------------------
// Timeline schema
// ---------------------------------------------------------------------------

export const PlayerCue = Schema.Struct({
  start: Schema.Finite,
  end: Schema.Finite,
  text: Schema.String,
});
export type PlayerCue = Types.DeepMutable<typeof PlayerCue.Type>;

export const PlayerCallout = Schema.Struct({
  start: Schema.Finite,
  end: Schema.Finite,
  text: Schema.String,
});
export type PlayerCallout = Types.DeepMutable<typeof PlayerCallout.Type>;

export const PlayerTimeline = Schema.Struct({
  version: Schema.Literal(1),
  title: Schema.String,
  durationMs: Schema.Finite,
  width: Schema.Finite,
  height: Schema.Finite,
  fps: Schema.Finite,
  video: Schema.optional(Schema.String),
  poster: Schema.optional(Schema.String),
  chapters: Schema.mutable(Schema.Array(TourChapter)),
  steps: Schema.mutable(Schema.Array(TourStep)),
  captions: Schema.mutable(Schema.Array(PlayerCue)),
  callouts: Schema.mutable(Schema.Array(PlayerCallout)),
});
export type PlayerTimeline = Types.DeepMutable<typeof PlayerTimeline.Type>;

export interface PlayerExportOptions {
  recordingDir: string;
  /** Output directory (default `<recordingDir>/player`). If a `.html` file path is passed, writes siblings into its directory. */
  outPath?: string;
  /** Video source URL/relative path embedded in `timeline.json` and `player.html` (default `"../output.mp4"`). */
  videoSrc?: string;
  /** Poster encoding (default `"jpeg"`). */
  posterEncoding?: ImageEncoding;
  /** Override player title. */
  title?: string;
  config?: UserScenarioConfig;
  resetLook?: boolean;
  log?: (msg: string) => void;
}

export interface PlayerExportResult {
  dir: string;
  timelineFile: string;
  scriptFile: string;
  htmlFile: string;
  posterFile?: string;
  timeline: PlayerTimeline;
}

/** Zero-dependency `<screenplay-player>` custom web component source. */
export const SCREENPLAY_PLAYER_JS = `/* screenplay <screenplay-player> web component (zero dependencies) */
(() => {
  const TEMPLATE = document.createElement("template");
  TEMPLATE.innerHTML = \`
<style>
  :host {
    display: block;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
    color: #f4f6fb;
    --sp-bg: #101218;
    --sp-surface: #181c26;
    --sp-border: rgba(255, 255, 255, 0.12);
    --sp-muted: #98a2b3;
    --sp-accent: #ffb020;
  }
  * { box-sizing: border-box; }
  .shell {
    display: grid;
    grid-template-columns: minmax(0, 1fr) minmax(240px, 320px);
    gap: 14px;
    background: var(--sp-bg);
    border: 1px solid var(--sp-border);
    border-radius: 14px;
    padding: 14px;
  }
  @media (max-width: 820px) {
    .shell { grid-template-columns: 1fr; }
  }
  .main { display: flex; flex-direction: column; gap: 10px; min-width: 0; }
  .video-wrap {
    position: relative;
    background: #050608;
    border-radius: 10px;
    overflow: hidden;
    aspect-ratio: 16 / 9;
  }
  video {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: contain;
    background: #050608;
  }
  .controls {
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .timeline-bar {
    position: relative;
    height: 18px;
    display: flex;
    align-items: center;
    cursor: pointer;
  }
  .track {
    position: relative;
    width: 100%;
    height: 6px;
    border-radius: 999px;
    background: rgba(255, 255, 255, 0.18);
    overflow: visible;
  }
  .fill {
    height: 100%;
    width: 0%;
    border-radius: 999px;
    background: var(--sp-accent);
  }
  .marker {
    position: absolute;
    top: -4px;
    width: 4px;
    height: 14px;
    border-radius: 2px;
    background: #fff;
    border: none;
    padding: 0;
    transform: translateX(-50%);
    cursor: pointer;
    box-shadow: 0 0 0 1px rgba(0, 0, 0, 0.6);
  }
  .marker:hover, .marker:focus-visible { background: var(--sp-accent); outline: none; }
  .row {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 8px;
  }
  .btn {
    appearance: none;
    border: 1px solid var(--sp-border);
    background: var(--sp-surface);
    color: inherit;
    border-radius: 8px;
    padding: 5px 11px;
    font-size: 13px;
    cursor: pointer;
  }
  .btn:hover { border-color: rgba(255, 255, 255, 0.28); }
  .btn:focus-visible { outline: 2px solid var(--sp-accent); outline-offset: 2px; }
  .time {
    font-size: 12px;
    color: var(--sp-muted);
    font-variant-numeric: tabular-nums;
    margin-left: auto;
  }
  .chapters {
    display: flex;
    flex-wrap: wrap;
    gap: 6px;
  }
  .pill {
    appearance: none;
    border: 1px solid var(--sp-border);
    background: var(--sp-surface);
    color: var(--sp-muted);
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .pill[aria-current="true"] {
    background: var(--sp-accent);
    color: #111318;
    border-color: var(--sp-accent);
    font-weight: 600;
  }
  .rail {
    display: flex;
    flex-direction: column;
    gap: 8px;
    background: var(--sp-surface);
    border: 1px solid var(--sp-border);
    border-radius: 10px;
    padding: 10px;
    max-height: 440px;
    min-height: 200px;
  }
  .rail-title {
    margin: 0;
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--sp-muted);
  }
  .search {
    width: 100%;
    border: 1px solid var(--sp-border);
    background: var(--sp-bg);
    color: inherit;
    border-radius: 7px;
    padding: 6px 9px;
    font-size: 13px;
  }
  .search:focus-visible { outline: 2px solid var(--sp-accent); outline-offset: 1px; }
  .cues {
    flex: 1;
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .cue {
    display: flex;
    gap: 8px;
    align-items: flex-start;
    width: 100%;
    text-align: left;
    border: 1px solid transparent;
    background: transparent;
    color: inherit;
    border-radius: 7px;
    padding: 6px 8px;
    font-size: 13px;
    cursor: pointer;
  }
  .cue:hover { background: rgba(255, 255, 255, 0.06); }
  .cue[aria-current="true"] {
    background: rgba(255, 176, 32, 0.14);
    border-color: rgba(255, 176, 32, 0.45);
  }
  .cue-time {
    color: var(--sp-accent);
    font-size: 11px;
    font-variant-numeric: tabular-nums;
    flex: 0 0 auto;
    padding-top: 2px;
  }
  .empty { font-size: 12px; color: var(--sp-muted); padding: 8px; }
  @media (prefers-reduced-motion: reduce) {
    * { scroll-behavior: auto !important; transition: none !important; animation: none !important; }
  }
</style>
<div class="shell" tabindex="0" role="region" aria-label="Screenplay video player">
  <div class="main">
    <div class="video-wrap" id="video-wrap">
      <video id="video" preload="metadata" playsinline></video>
    </div>
    <div class="controls">
      <div class="timeline-bar" id="bar" role="slider" aria-label="Seek" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0">
        <div class="track" id="track">
          <div class="fill" id="fill"></div>
        </div>
      </div>
      <div class="row">
        <button type="button" class="btn" id="play" aria-label="Play or pause">Play</button>
        <button type="button" class="btn" id="mute" aria-label="Mute or unmute">Mute</button>
        <button type="button" class="btn" id="fs" aria-label="Toggle fullscreen">Fullscreen</button>
        <span class="time" id="time">0:00 / 0:00</span>
      </div>
    </div>
    <nav class="chapters" id="chapters" aria-label="Chapters"></nav>
  </div>
  <aside class="rail" aria-label="Transcript">
    <h2 class="rail-title" id="rail-heading">Transcript</h2>
    <input type="search" class="search" id="search" placeholder="Search transcript (/)" aria-label="Search transcript">
    <div class="cues" id="cues"></div>
  </aside>
</div>
\`;

  const fmt = (ms) => {
    const s = Math.max(0, Math.floor((ms || 0) / 1000));
    const m = Math.floor(s / 60);
    return m + ":" + String(s % 60).padStart(2, "0");
  };

  class ScreenplayPlayer extends HTMLElement {
    static get observedAttributes() {
      return ["src", "timeline", "poster"];
    }

    constructor() {
      super();
      this.attachShadow({ mode: "open" }).appendChild(TEMPLATE.content.cloneNode(true));
      this._video = this.shadowRoot.getElementById("video");
      this._wrap = this.shadowRoot.getElementById("video-wrap");
      this._bar = this.shadowRoot.getElementById("bar");
      this._track = this.shadowRoot.getElementById("track");
      this._fill = this.shadowRoot.getElementById("fill");
      this._play = this.shadowRoot.getElementById("play");
      this._mute = this.shadowRoot.getElementById("mute");
      this._fs = this.shadowRoot.getElementById("fs");
      this._time = this.shadowRoot.getElementById("time");
      this._chapters = this.shadowRoot.getElementById("chapters");
      this._search = this.shadowRoot.getElementById("search");
      this._cues = this.shadowRoot.getElementById("cues");
      this._railHeading = this.shadowRoot.getElementById("rail-heading");
      this._shell = this.shadowRoot.querySelector(".shell");
      this._timeline = null;
      this._chapterBtns = [];
      this._cueItems = [];
      this._lastStep = -1;
      this._lastChapter = -1;
      this._bind();
    }

    connectedCallback() {
      this._syncAttrs();
    }

    attributeChangedCallback() {
      if (this.isConnected) this._syncAttrs();
    }

    _syncAttrs() {
      const poster = this.getAttribute("poster");
      if (poster) this._video.poster = poster;
      const src = this.getAttribute("src");
      if (src && this._video.getAttribute("src") !== src) this._video.src = src;
      const timelineUrl = this.getAttribute("timeline");
      if (timelineUrl && timelineUrl !== this._loadedTimeline) {
        this._loadedTimeline = timelineUrl;
        fetch(timelineUrl)
          .then((r) => (r.ok ? r.json() : null))
          .then((data) => {
            if (data) this.setTimeline(data);
          })
          .catch(() => {});
      }
    }

    setTimeline(data) {
      this._timeline = data;
      if (data.width && data.height) {
        this._wrap.style.aspectRatio = data.width + " / " + data.height;
      }
      if (!this.getAttribute("poster") && data.poster) this._video.poster = data.poster;
      if (!this.getAttribute("src") && data.video) this._video.src = data.video;
      this._renderChapters();
      this._renderMarkers();
      this._renderCues();
      this._updateTime();
    }

    _durationMs() {
      const d = this._video.duration;
      if (Number.isFinite(d) && d > 0) return d * 1000;
      return this._timeline?.durationMs || 0;
    }

    _seekMs(ms) {
      const dur = this._durationMs();
      const target = Math.max(0, Math.min(dur || ms, ms));
      this._video.currentTime = target / 1000;
      this._updateTime();
    }

    _renderChapters() {
      this._chapters.textContent = "";
      this._chapterBtns = [];
      const chapters = this._timeline?.chapters || [];
      for (const ch of chapters) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "pill";
        btn.textContent = ch.name;
        btn.addEventListener("click", () => this._seekMs(ch.startMs));
        this._chapters.appendChild(btn);
        this._chapterBtns.push({ ch, btn });
      }
    }

    _renderMarkers() {
      for (const el of this._track.querySelectorAll(".marker")) el.remove();
      const dur = this._timeline?.durationMs || 0;
      if (dur <= 0) return;
      for (const ch of this._timeline?.chapters || []) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "marker";
        btn.style.left = Math.max(0, Math.min(100, (ch.startMs / dur) * 100)) + "%";
        btn.title = ch.name;
        btn.setAttribute("aria-label", "Jump to chapter " + ch.name);
        btn.addEventListener("click", (ev) => {
          ev.stopPropagation();
          this._seekMs(ch.startMs);
        });
        this._track.appendChild(btn);
      }
    }

    _renderCues() {
      this._cues.textContent = "";
      this._cueItems = [];
      const q = (this._search.value || "").trim().toLowerCase();
      const captions = this._timeline?.captions || [];
      const entries = captions.length
        ? captions.map((c) => ({ t: c.start, text: c.text }))
        : (this._timeline?.steps || []).map((s) => ({ t: s.t, text: s.title }));
      this._railHeading.textContent = captions.length ? "Transcript" : "Steps";
      const filtered = q ? entries.filter((e) => e.text.toLowerCase().includes(q)) : entries;
      if (!filtered.length) {
        const empty = document.createElement("div");
        empty.className = "empty";
        empty.textContent = q ? "No matching cues." : "No transcript cues.";
        this._cues.appendChild(empty);
        return;
      }
      for (const item of filtered) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "cue";
        const ts = document.createElement("span");
        ts.className = "cue-time";
        ts.textContent = fmt(item.t);
        const body = document.createElement("span");
        body.textContent = item.text;
        btn.appendChild(ts);
        btn.appendChild(body);
        btn.addEventListener("click", () => this._seekMs(item.t));
        this._cues.appendChild(btn);
        this._cueItems.push({ item, btn });
      }
    }

    _updateTime() {
      const nowMs = (this._video.currentTime || 0) * 1000;
      const durMs = this._durationMs();
      const pct = durMs > 0 ? Math.max(0, Math.min(100, (nowMs / durMs) * 100)) : 0;
      this._fill.style.width = pct + "%";
      this._bar.setAttribute("aria-valuenow", String(Math.round(pct)));
      this._time.textContent = fmt(nowMs) + " / " + fmt(durMs);

      const chapters = this._timeline?.chapters || [];
      let activeCh = null;
      for (const ch of chapters) {
        if (ch.startMs <= nowMs + 50) activeCh = ch;
      }
      for (const { ch, btn } of this._chapterBtns) {
        btn.setAttribute("aria-current", activeCh && activeCh.index === ch.index ? "true" : "false");
      }
      if (activeCh && activeCh.index !== this._lastChapter) {
        this._lastChapter = activeCh.index;
        this.dispatchEvent(new CustomEvent("screenplay:chapter_changed", { detail: activeCh, bubbles: true }));
      }

      const steps = this._timeline?.steps || [];
      let activeStep = null;
      for (const st of steps) {
        if (st.t <= nowMs + 50) activeStep = st;
      }
      if (activeStep && activeStep.index !== this._lastStep) {
        this._lastStep = activeStep.index;
        this.dispatchEvent(new CustomEvent("screenplay:step_viewed", { detail: activeStep, bubbles: true }));
      }

      let activeCueIdx = -1;
      for (let i = 0; i < this._cueItems.length; i++) {
        if (this._cueItems[i].item.t <= nowMs + 100) activeCueIdx = i;
      }
      this._cueItems.forEach(({ btn }, i) => {
        btn.setAttribute("aria-current", i === activeCueIdx ? "true" : "false");
      });
    }

    _jumpChapter(delta) {
      const chapters = this._timeline?.chapters || [];
      if (!chapters.length) return;
      const nowMs = (this._video.currentTime || 0) * 1000;
      let idx = 0;
      for (let i = 0; i < chapters.length; i++) {
        if (chapters[i].startMs <= nowMs + 250) idx = i;
      }
      const next = Math.max(0, Math.min(chapters.length - 1, idx + delta));
      this._seekMs(chapters[next].startMs);
    }

    _bind() {
      this._play.addEventListener("click", () => {
        if (this._video.paused) this._video.play().catch(() => {});
        else this._video.pause();
      });
      this._video.addEventListener("play", () => { this._play.textContent = "Pause"; });
      this._video.addEventListener("pause", () => { this._play.textContent = "Play"; });
      this._video.addEventListener("ended", () => {
        this.dispatchEvent(new CustomEvent("screenplay:completed", { detail: { durationMs: this._durationMs() }, bubbles: true }));
      });
      this._video.addEventListener("timeupdate", () => this._updateTime());
      this._video.addEventListener("loadedmetadata", () => this._updateTime());
      this._mute.addEventListener("click", () => {
        this._video.muted = !this._video.muted;
        this._mute.textContent = this._video.muted ? "Unmute" : "Mute";
      });
      this._fs.addEventListener("click", () => {
        if (document.fullscreenElement) document.exitFullscreen?.();
        else this._wrap.requestFullscreen?.();
      });
      this._bar.addEventListener("click", (ev) => {
        const rect = this._track.getBoundingClientRect();
        if (rect.width <= 0) return;
        const pct = Math.max(0, Math.min(1, (ev.clientX - rect.left) / rect.width));
        this._seekMs(pct * this._durationMs());
      });
      this._search.addEventListener("input", () => this._renderCues());
      this._shell.addEventListener("keydown", (ev) => {
        if (ev.target === this._search) return;
        if (ev.key === " " || ev.key.toLowerCase() === "k") {
          ev.preventDefault();
          if (this._video.paused) this._video.play().catch(() => {});
          else this._video.pause();
        } else if (ev.key === "ArrowLeft") {
          ev.preventDefault();
          this._seekMs((this._video.currentTime - 5) * 1000);
        } else if (ev.key === "ArrowRight") {
          ev.preventDefault();
          this._seekMs((this._video.currentTime + 5) * 1000);
        } else if (ev.key.toLowerCase() === "j") {
          ev.preventDefault();
          this._jumpChapter(-1);
        } else if (ev.key.toLowerCase() === "l") {
          ev.preventDefault();
          this._jumpChapter(1);
        } else if (ev.key.toLowerCase() === "m") {
          ev.preventDefault();
          this._video.muted = !this._video.muted;
          this._mute.textContent = this._video.muted ? "Unmute" : "Mute";
        } else if (ev.key.toLowerCase() === "f") {
          ev.preventDefault();
          if (document.fullscreenElement) document.exitFullscreen?.();
          else this._wrap.requestFullscreen?.();
        } else if (ev.key === "/") {
          ev.preventDefault();
          this._search.focus();
        }
      });
    }
  }

  if (!customElements.get("screenplay-player")) {
    customElements.define("screenplay-player", ScreenplayPlayer);
  }
})();
`;

export function buildPlayerHtml(title: string, videoSrc: string, posterName?: string): string {
  const safeTitle = escapeHtml(title);
  const safeVideo = escapeHtml(videoSrc);
  const posterAttr = posterName ? ` poster="${escapeHtml(posterName)}"` : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${safeTitle}</title>
<style>
  html, body {
    margin: 0;
    padding: clamp(12px, 3vw, 28px);
    background: #090b10;
    color: #f4f6fb;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Inter, Roboto, Helvetica, Arial, sans-serif;
  }
  .wrap { max-width: 1200px; margin: 0 auto; }
  h1 { margin: 0 0 14px; font-size: clamp(18px, 2.2vw, 24px); font-weight: 600; }
</style>
</head>
<body>
<div class="wrap">
  <h1>${safeTitle}</h1>
  <screenplay-player src="${safeVideo}" timeline="./timeline.json"${posterAttr}></screenplay-player>
</div>
<script src="./screenplay-player.js"></script>
</body>
</html>
`;
}

export function buildPlayerTimeline(
  tour: CompiledTour,
  videoSrc?: string,
  posterName?: string,
): PlayerTimeline {
  return {
    version: 1,
    title: tour.title,
    durationMs: tour.durationMs,
    width: tour.config.output.width,
    height: tour.config.output.height,
    fps: tour.config.output.fps,
    ...(videoSrc ? { video: videoSrc } : {}),
    ...(posterName ? { poster: posterName } : {}),
    chapters: tour.chapters.map((c) => ({ ...c })),
    steps: tour.steps.map((s) => ({ ...s.step })),
    captions: tour.captions.map((c) => ({ ...c })),
    callouts: tour.callouts.map((c) => ({ start: c.start, end: c.end, text: c.text })),
  };
}

/** Export a chaptered hybrid `<screenplay-player>` web component bundle. */
export const exportPlayer = Effect.fn("exporters.exportPlayer")(function* (
  opts: PlayerExportOptions,
): Effect.fn.Return<PlayerExportResult, RenderError> {
  const log = opts.log ?? (() => {});
  const tour = yield* compileSteps({
    recordingDir: opts.recordingDir,
    config: opts.config,
    resetLook: opts.resetLook,
    title: opts.title,
  });

  const rawTarget = resolve(opts.outPath ?? join(tour.recordingDir, "player"));
  const isHtml = extname(rawTarget).toLowerCase() === ".html";
  const dir = isHtml ? join(rawTarget, "..") : rawTarget;
  const htmlFile = isHtml ? rawTarget : join(dir, "player.html");
  const timelineFile = join(dir, "timeline.json");
  const scriptFile = join(dir, "screenplay-player.js");
  mkdirSync(dir, { recursive: true });

  let posterFile: string | undefined;
  let posterName: string | undefined;
  if (tour.steps.length) {
    const rendered = yield* renderStepImage(tour.steps[0], tour.viewport, {
      encoding: opts.posterEncoding ?? "jpeg",
      quality: 86,
    });
    posterName = `poster.${rendered.ext}`;
    posterFile = join(dir, posterName);
    writeFileSync(posterFile, rendered.buffer);
  }

  const videoSrc = opts.videoSrc ?? "../output.mp4";
  const timeline = buildPlayerTimeline(tour, videoSrc, posterName);
  writeFileSync(timelineFile, `${JSON.stringify(timeline, null, 2)}\n`, "utf8");
  writeFileSync(scriptFile, SCREENPLAY_PLAYER_JS, "utf8");
  writeFileSync(htmlFile, buildPlayerHtml(tour.title, videoSrc, posterName), "utf8");

  log(
    `Wrote <screenplay-player> bundle (${tour.chapters.length} chapter${tour.chapters.length === 1 ? "" : "s"}, ${tour.steps.length} step${tour.steps.length === 1 ? "" : "s"}) -> ${dir}`,
  );

  return {
    dir,
    timelineFile,
    scriptFile,
    htmlFile,
    ...(posterFile ? { posterFile } : {}),
    timeline,
  };
});
