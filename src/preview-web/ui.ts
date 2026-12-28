/**
 * Self-contained dark-mode multi-track HTML5 Preview Studio UI served by `screenplay preview --web`.
 * Zero external CDN dependencies so it works offline on Linux, Windows, and Intel macOS.
 */

export function renderStudioHtml(): string {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Screenplay Preview Studio</title>
<style>
  :root {
    --bg: #0c0d12;
    --stage: #090a0e;
    --panel: #12141b;
    --card: #181b24;
    --card-hi: #222634;
    --border: #262b38;
    --ink: #e8ecf4;
    --muted: #8a93a8;
    --amber: #ffb020;
    --cyan: #00e5ff;
    --green: #10b981;
    --red: #ef4444;
    --yellow: #facc15;
    --rose: #fb7185;
    --indigo: #818cf8;
  }
  * { box-sizing: border-box; }
  html, body { margin: 0; height: 100%; background: var(--bg); color: var(--ink); font: 12px/1.4 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; overflow: hidden; }
  .app { display: grid; grid-template-rows: 46px 1fr; height: 100vh; }
  header { display: flex; align-items: center; justify-content: space-between; padding: 0 14px; background: var(--panel); border-bottom: 1px solid var(--border); gap: 10px; }
  .hdr-left, .hdr-right { display: flex; align-items: center; gap: 8px; }
  .brand { font-size: 10px; font-weight: 700; letter-spacing: .08em; padding: 3px 7px; border-radius: 5px; background: rgba(255,176,32,.14); color: var(--amber); border: 1px solid rgba(255,176,32,.42); }
  .tag-web { font-size: 10px; font-weight: 600; padding: 3px 7px; border-radius: 5px; background: rgba(0,229,255,.12); color: var(--cyan); border: 1px solid rgba(0,229,255,.35); }
  .title { font-weight: 600; font-size: 13px; }
  .meta { color: var(--muted); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; }
  button, select, input[type="text"], input[type="number"] {
    background: var(--card); color: var(--ink); border: 1px solid var(--border); border-radius: 6px; padding: 4px 9px; font-size: 11px;
  }
  button { cursor: pointer; }
  button:hover:not(:disabled) { background: var(--card-hi); }
  button:disabled { opacity: .45; cursor: not-allowed; }
  button.primary { background: var(--amber); color: #141008; border-color: var(--amber); font-weight: 600; }
  button.save { background: rgba(16,185,129,.16); color: var(--green); border-color: rgba(16,185,129,.5); }
  button.active { background: rgba(0,229,255,.18); color: var(--cyan); border-color: rgba(0,229,255,.65); }
  button.danger { background: rgba(239,68,68,.14); color: var(--red); border-color: rgba(239,68,68,.45); }
  .main { display: grid; grid-template-columns: 1fr 330px; min-height: 0; }
  .left { display: grid; grid-template-rows: 1fr 228px; min-height: 0; min-width: 0; }
  .stage-wrap { display: flex; flex-direction: column; align-items: center; justify-content: center; padding: 14px; background: var(--stage); gap: 8px; overflow: hidden; }
  .stage-frame { position: relative; border-radius: 10px; overflow: hidden; box-shadow: 0 20px 60px rgba(0,0,0,.55); border: 1px solid rgba(255,255,255,.12); background: #141620; transition: transform .2s ease; }
  .stage-frame.tilted { transform: perspective(1400px) rotateY(-4deg) rotateX(1.5deg); }
  .stage-frame canvas { display: block; }
  .stage-overlay { position: absolute; inset: 0; cursor: crosshair; }
  .toast { font-size: 11px; color: var(--muted); min-height: 16px; }
  .toast.ok { color: var(--green); }
  .toast.err { color: var(--red); }
  .timeline { background: var(--panel); border-top: 1px solid var(--border); padding: 8px 14px; display: flex; flex-direction: column; gap: 6px; min-width: 0; }
  .tl-bar { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .tl-group { display: flex; align-items: center; gap: 5px; }
  .tracks { position: relative; border: 1px solid var(--border); border-radius: 6px; overflow-y: auto; overflow-x: hidden; background: #101219; flex: 1; min-height: 116px; }
  .track-row { display: grid; grid-template-columns: 74px 1fr; height: 22px; border-bottom: 1px solid #1d212e; position: relative; }
  .track-row:last-child { border-bottom: 0; }
  .track-label { font-size: 10px; color: var(--muted); padding: 3px 7px; border-right: 1px solid var(--border); background: #141720; display: flex; align-items: center; font-family: ui-monospace, Menlo, monospace; }
  .track-lane { position: relative; height: 100%; overflow: hidden; }
  .clip { position: absolute; top: 2px; bottom: 2px; border-radius: 3px; font-size: 9px; display: flex; align-items: center; padding: 0 6px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; cursor: grab; user-select: none; border: 1px solid transparent; }
  .clip.selected { border-color: #fff; box-shadow: 0 0 0 1px rgba(255,255,255,.35); }
  .clip .handle { position: absolute; top: 0; bottom: 0; width: 5px; cursor: ew-resize; }
  .clip .handle.l { left: 0; }
  .clip .handle.r { right: 0; }
  .clip.ch { background: rgba(129,140,248,.28); border-color: rgba(129,140,248,.65); }
  .clip.cut { background: rgba(239,68,68,.35); border-color: var(--red); }
  .clip.freeze { background: rgba(0,229,255,.28); border-color: var(--cyan); }
  .clip.speed { background: rgba(255,176,32,.30); border-color: var(--amber); }
  .clip.zoom { background: rgba(255,176,32,.32); border-color: var(--amber); }
  .clip.cap { background: rgba(16,185,129,.28); border-color: var(--green); }
  .clip.redact { background: rgba(248,113,113,.32); border-color: #f87171; }
  .clip.spot { background: rgba(250,204,21,.28); border-color: var(--yellow); color: #fff; }
  .clip.callout { background: rgba(251,113,133,.30); border-color: var(--rose); }
  .playhead { position: absolute; top: 0; bottom: 0; width: 2px; background: var(--amber); pointer-events: none; z-index: 5; }
  .scrubber-wrap { display: flex; align-items: center; gap: 8px; }
  .scrubber-wrap input[type="range"] { flex: 1; accent-color: var(--amber); }
  aside { background: var(--panel); border-left: 1px solid var(--border); padding: 12px; display: flex; flex-direction: column; gap: 10px; overflow-y: auto; }
  .tabs { display: grid; grid-template-columns: repeat(3, 1fr); gap: 4px; }
  .sec { display: flex; flex-direction: column; gap: 7px; padding-top: 8px; border-top: 1px solid var(--border); }
  .sec h4 { margin: 0; font-size: 10px; letter-spacing: .07em; color: var(--amber); text-transform: uppercase; }
  .presets { display: grid; grid-template-columns: repeat(5, 1fr); gap: 4px; }
  .preset-btn { padding: 4px 2px; font-size: 10px; text-align: center; }
  .row { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .list { display: flex; flex-direction: column; gap: 4px; max-height: 160px; overflow-y: auto; }
  .item-row { display: flex; align-items: center; justify-content: space-between; gap: 4px; background: var(--card); border: 1px solid var(--border); border-radius: 5px; padding: 3px 6px; font-size: 10px; }
  dialog { background: var(--panel); color: var(--ink); border: 1px solid var(--border); border-radius: 10px; max-width: 720px; width: 90vw; padding: 16px; }
  dialog::backdrop { background: rgba(0,0,0,.65); }
  pre.diff { background: #0a0c10; border: 1px solid var(--border); border-radius: 6px; padding: 10px; max-height: 360px; overflow: auto; font: 11px/1.45 ui-monospace, Menlo, monospace; white-space: pre; }
  .hidden { display: none !important; }
  audio { height: 24px; max-width: 190px; }
</style>
</head>
<body>
<div class="app">
  <header>
    <div class="hdr-left">
      <span class="brand">SCREENPLAY</span>
      <span class="tag-web">WEB STUDIO</span>
      <span class="title" id="takeTitle">Loading...</span>
      <span class="meta" id="takeDims"></span>
    </div>
    <div class="hdr-right">
      <button id="btnUndo" title="Undo (Cmd/Ctrl+Z)" disabled>Undo</button>
      <button id="btnRedo" title="Redo (Cmd/Ctrl+Shift+Z)" disabled>Redo</button>
      <select id="chapterSelect" class="hidden" title="Chapter"></select>
      <button id="btnRerecord" class="hidden">Re-record Chapter</button>
      <button id="btnPromote">Promote to .ts</button>
      <button id="btnSave" class="save">Save Look</button>
      <select id="exportFormat">
        <option value="mp4">MP4</option>
        <option value="gif">GIF</option>
        <option value="webp">WebP</option>
      </select>
      <button id="btnExport" class="primary">Export</button>
    </div>
  </header>
  <div class="main">
    <div class="left">
      <div class="stage-wrap">
        <div class="stage-frame" id="stageFrame">
          <canvas id="stageCanvas" width="960" height="540"></canvas>
          <canvas id="overlayCanvas" class="stage-overlay" width="960" height="540"></canvas>
        </div>
        <div class="toast" id="toast">Ready</div>
      </div>
      <div class="timeline">
        <div class="tl-bar">
          <div class="tl-group">
            <button id="btnStart">|&lt;</button>
            <button id="btnPrev">&larr;</button>
            <button id="btnPlay" class="primary">Play</button>
            <button id="btnNext">&rarr;</button>
            <button id="btnEnd">&gt;|</button>
            <button id="btnSnap" class="active">Snap ON</button>
            <button id="btnAddCut">+ Cut</button>
            <button id="btnAddFreeze">+ Freeze</button>
            <button id="btnAddSpeed">+ Speed</button>
            <button id="btnAddZoom">+ Zoom</button>
            <button id="btnAddCap">+ Caption</button>
          </div>
          <div class="tl-group">
            <audio id="audioPreview" controls class="hidden"></audio>
            <span class="meta" id="tcReadout">00:00.000 / 00:00.000</span>
          </div>
        </div>
        <div class="scrubber-wrap">
          <input type="range" id="scrubber" min="0" max="1000" value="0" />
        </div>
        <div class="tracks" id="tracks"></div>
      </div>
    </div>
    <aside>
      <div class="tabs">
        <button data-tab="look" class="active">Look</button>
        <button data-tab="cam">Cam &amp; Trim</button>
        <button data-tab="overlays">Overlays</button>
      </div>
      <div id="tab-look">
        <div class="sec">
          <h4>Background Presets (10)</h4>
          <div class="presets" id="presetGrid"></div>
        </div>
        <div class="sec">
          <h4>Frame Geometry</h4>
          <div class="row"><span>Padding</span><span class="meta" id="padVal">96</span></div>
          <input type="range" id="padRange" min="0" max="180" value="96" />
          <div class="row"><span>Border Radius</span><span class="meta" id="radVal">16</span></div>
          <input type="range" id="radRange" min="0" max="48" value="16" />
          <div class="row"><label><input type="checkbox" id="chkShadow" checked /> Drop Shadow</label><label><input type="checkbox" id="chkTilt" /> Perspective Tilt</label></div>
          <div class="row"><span>Device</span>
            <select id="devSelect">
              <option value="none">Desktop</option>
              <option value="phone-dark">Phone Dark</option>
              <option value="phone-light">Phone Light</option>
              <option value="tablet-dark">Tablet Dark</option>
              <option value="tablet-light">Tablet Light</option>
            </select>
          </div>
        </div>
        <div class="sec">
          <h4>Logo &amp; Picture-in-Picture</h4>
          <input type="text" id="logoInput" placeholder="Logo path (PNG/SVG)" />
          <input type="text" id="pipInput" placeholder="PiP video path (MP4/MOV)" />
        </div>
      </div>
      <div id="tab-cam" class="hidden">
        <div class="sec">
          <h4>Temporal &amp; Zoom Edits</h4>
          <div class="list" id="camList"></div>
        </div>
      </div>
      <div id="tab-overlays" class="hidden">
        <div class="sec">
          <h4>Draw Box on Stage</h4>
          <div class="tl-group">
            <button data-tool="none" class="active">Select</button>
            <button data-tool="redact">Redact</button>
            <button data-tool="spotlight">Spot</button>
            <button data-tool="callout">Callout</button>
          </div>
          <input type="text" id="calloutLabel" value="Callout" placeholder="Callout text" />
        </div>
        <div class="sec">
          <h4>Overlay Boxes &amp; Captions</h4>
          <div class="list" id="overlayList"></div>
        </div>
      </div>
      <div class="sec">
        <h4>Export Status</h4>
        <div class="meta" id="exportStatus">Idle</div>
      </div>
    </aside>
  </div>
</div>

<dialog id="promoteDialog">
  <h3>Promote Edits to .ts Scenario</h3>
  <div class="row" style="margin-bottom:8px;">
    <input type="text" id="scenarioPath" placeholder="path/to/scenario.ts" style="flex:1;" />
    <button id="btnPreviewDiff">Preview Diff</button>
  </div>
  <pre class="diff" id="diffOutput">Enter a scenario path and click Preview Diff.</pre>
  <div class="row" style="margin-top:10px; justify-content:flex-end;">
    <button id="btnClosePromote">Close</button>
    <button id="btnApplyPromote" class="save" disabled>Apply to .ts</button>
  </div>
</dialog>

<script>
(() => {
  const PRESETS = ["midnight","sunset","ocean","emerald","graphite","aurora","paper","slate","cobalt","amber"];
  let data = null;
  let state = null;
  let undoStack = [];
  let redoStack = [];
  let playing = false;
  let rafId = 0;
  let lastTs = 0;
  let tMs = 0;
  let snapOn = true;
  let drawTool = "none";
  let dragBox = null;
  let activeImg = new Image();
  let lastFrameKey = "";

  const $ = (id) => document.getElementById(id);
  const toast = (msg, kind = "") => { const el = $("toast"); el.textContent = msg; el.className = "toast " + kind; };
  const fmt = (ms) => {
    const t = Math.max(0, Math.round(ms));
    const m = String(Math.floor(t / 60000)).padStart(2, "0");
    const s = String(Math.floor((t % 60000) / 1000)).padStart(2, "0");
    const r = String(t % 1000).padStart(3, "0");
    return m + ":" + s + "." + r;
  };
  const clone = (o) => JSON.parse(JSON.stringify(o));
  function pushUndo() {
    if (!state) return;
    undoStack.push(clone(state));
    if (undoStack.length > 64) undoStack.shift();
    redoStack = [];
    syncUndoBtns();
  }
  function syncUndoBtns() {
    $("btnUndo").disabled = undoStack.length === 0;
    $("btnRedo").disabled = redoStack.length === 0;
  }
  function undo() {
    if (!undoStack.length) return;
    redoStack.push(clone(state));
    state = undoStack.pop();
    syncUndoBtns();
    syncControls();
    renderTracks();
    drawOverlay();
    toast("Undid last change");
  }
  function redo() {
    if (!redoStack.length) return;
    undoStack.push(clone(state));
    state = redoStack.pop();
    syncUndoBtns();
    syncControls();
    renderTracks();
    drawOverlay();
    toast("Redid change");
  }

  function ensureFrame() {
    state.frame = state.frame || {};
    state.edits = Array.isArray(state.edits) ? state.edits : [];
    state.redact = state.redact || {};
    state.redact.boxes = Array.isArray(state.redact.boxes) ? state.redact.boxes : [];
  }

  function syncControls() {
    ensureFrame();
    $("padRange").value = String(state.frame.padding ?? 96);
    $("padVal").textContent = String(state.frame.padding ?? 96);
    $("radRange").value = String(state.frame.borderRadius ?? 16);
    $("radVal").textContent = String(state.frame.borderRadius ?? 16);
    $("chkShadow").checked = state.frame.shadow !== false;
    $("chkTilt").checked = Boolean(state.frame.tilt);
    $("stageFrame").classList.toggle("tilted", Boolean(state.frame.tilt));
    $("logoInput").value = typeof state.frame.logo === "string" ? state.frame.logo : (state.frame.logo?.image || "");
    $("pipInput").value = typeof state.frame.pip === "string" ? state.frame.pip : (state.frame.pip?.file || "");
    const dev = state.frame.device;
    if (!dev) $("devSelect").value = "none";
    else $("devSelect").value = (dev.kind || "phone") + "-" + (dev.color || "dark");
    const bg = state.frame.background || "";
    $("stageFrame").style.background = (data?.presets && data.presets[bg]) || bg || "#141620";
    for (const b of document.querySelectorAll(".preset-btn")) {
      b.classList.toggle("active", b.dataset.preset === bg);
    }
    renderLists();
  }

  function frameIndexAt(ms) {
    const frames = data.frames || [];
    if (!frames.length) return 0;
    let idx = 0;
    for (let i = 0; i < frames.length; i++) {
      if (frames[i].t <= ms) idx = i; else break;
    }
    return idx;
  }

  function loadFrame(ms) {
    if (!data?.frames?.length) return;
    const idx = frameIndexAt(ms);
    const key = idx + ":" + (data.activeChapter || "");
    if (key === lastFrameKey) return;
    lastFrameKey = key;
    const ch = data.activeChapter ? "&chapter=" + encodeURIComponent(data.activeChapter) : "";
    activeImg = new Image();
    activeImg.onload = () => {
      const cv = $("stageCanvas");
      const ctx = cv.getContext("2d");
      ctx.clearRect(0, 0, cv.width, cv.height);
      ctx.drawImage(activeImg, 0, 0, cv.width, cv.height);
      drawOverlay();
    };
    activeImg.src = "/api/frame?index=" + idx + ch + "&ts=" + Date.now();
  }

  function setTime(ms) {
    const dur = Math.max(1, data?.duration || 1);
    tMs = Math.max(0, Math.min(dur, ms));
    $("scrubber").value = String(Math.round((tMs / dur) * 1000));
    $("tcReadout").textContent = fmt(tMs) + " / " + fmt(dur);
    loadFrame(tMs);
    const ph = document.getElementById("playhead");
    if (ph) ph.style.left = "calc(74px + (100% - 74px) * " + (tMs / dur) + ")";
    const au = $("audioPreview");
    if (!au.classList.contains("hidden") && Math.abs(au.currentTime - tMs / 1000) > 0.25) {
      au.currentTime = tMs / 1000;
    }
  }

  function snapMs(ms) {
    if (!snapOn) return ms;
    let best = ms, d = Math.max(60, (data.duration || 1000) * 0.015);
    if (Math.abs(ms - tMs) < d) { d = Math.abs(ms - tMs); best = tMs; }
    for (const ev of (data.events || [])) {
      if (ev.type === "step" && Math.abs(ms - ev.t) < d) { d = Math.abs(ms - ev.t); best = ev.t; }
    }
    return best;
  }

  function stageToVp(x, y) {
    const ov = $("overlayCanvas");
    const vw = data.viewport?.width || 1920;
    const vh = data.viewport?.height || 1080;
    return [Math.max(0, Math.min(vw, (x / ov.width) * vw)), Math.max(0, Math.min(vh, (y / ov.height) * vh))];
  }

  function drawOverlay() {
    const ov = $("overlayCanvas");
    const ctx = ov.getContext("2d");
    ctx.clearRect(0, 0, ov.width, ov.height);
    if (!data) return;
    const sx = ov.width / (data.viewport?.width || 1920);
    const sy = ov.height / (data.viewport?.height || 1080);
    for (const rb of (state.redact?.boxes || [])) {
      const b = rb.box;
      if (!b) continue;
      ctx.strokeStyle = "#f87171"; ctx.fillStyle = "rgba(248,113,113,0.18)"; ctx.lineWidth = 2;
      ctx.fillRect(b.x * sx, b.y * sy, b.width * sx, b.height * sy);
      ctx.strokeRect(b.x * sx, b.y * sy, b.width * sx, b.height * sy);
    }
    for (const ed of (state.edits || [])) {
      const box = (typeof ed.spotlight === "object" && ed.spotlight?.width ? ed.spotlight : null)
        || (typeof ed.callout === "object" && ed.callout?.width ? ed.callout : null);
      if (!box) continue;
      const isSp = Boolean(ed.spotlight);
      ctx.strokeStyle = isSp ? "#facc15" : "#fb7185";
      ctx.lineWidth = 2;
      ctx.strokeRect(box.x * sx, box.y * sy, box.width * sx, box.height * sy);
    }
    if (dragBox) {
      const x = Math.min(dragBox.x0, dragBox.x1), y = Math.min(dragBox.y0, dragBox.y1);
      const w = Math.abs(dragBox.x1 - dragBox.x0), h = Math.abs(dragBox.y1 - dragBox.y0);
      const col = drawTool === "redact" ? "#ef4444" : drawTool === "spotlight" ? "#facc15" : "#fb7185";
      ctx.strokeStyle = col; ctx.fillStyle = col + "33"; ctx.lineWidth = 2;
      ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
    }
  }

  function makeClip(cls, startMs, endMs, label, onDrag) {
    const dur = Math.max(1, data.duration || 1);
    const el = document.createElement("div");
    el.className = "clip " + cls;
    const s = Math.max(0, startMs), e = Math.max(s + 100, endMs);
    el.style.left = ((s / dur) * 100) + "%";
    el.style.width = Math.max(1.5, ((e - s) / dur) * 100) + "%";
    el.textContent = label;
    if (onDrag) {
      const hl = document.createElement("span"); hl.className = "handle l";
      const hr = document.createElement("span"); hr.className = "handle r";
      el.appendChild(hl); el.appendChild(hr);
      el.onpointerdown = (ev) => {
        ev.stopPropagation();
        const mode = ev.target === hl ? "l" : ev.target === hr ? "r" : "m";
        const rect = el.parentElement.getBoundingClientRect();
        const x0 = ev.clientX;
        pushUndo();
        const move = (me) => {
          const dt = ((me.clientX - x0) / Math.max(1, rect.width)) * dur;
          onDrag(mode, s, e, dt);
        };
        const up = () => {
          window.removeEventListener("pointermove", move);
          window.removeEventListener("pointerup", up);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
      };
    }
    return el;
  }

  function renderTracks() {
    if (!data) return;
    ensureFrame();
    const root = $("tracks");
    root.innerHTML = "";
    const dur = Math.max(1, data.duration || 1);
    const rows = [
      ["Chapters", []],
      ["Temporal", []],
      ["Zooms", []],
      ["Captions", []],
      ["Overlays", []],
    ];
    if (data.chapters?.length) {
      const step = dur / data.chapters.length;
      data.chapters.forEach((ch, i) => rows[0][1].push(makeClip("ch", i * step, (i + 1) * step, ch.name || ("Ch " + (i + 1)))));
    } else {
      rows[0][1].push(makeClip("ch", 0, dur, data.title));
    }
    state.edits.forEach((ed) => {
      const atMs = (Number(ed.at ?? 0)) * 1000;
      const endMs = ed.until !== undefined ? Number(ed.until) * 1000 : atMs + Number(ed.hold ?? 1) * 1000;
      const updater = (mode, s0, e0, dt) => {
        let ns = s0, ne = e0;
        if (mode === "m") { const span = e0 - s0; ns = Math.max(0, Math.min(dur - span, snapMs(s0 + dt))); ne = ns + span; }
        else if (mode === "l") ns = Math.max(0, Math.min(e0 - 100, snapMs(s0 + dt)));
        else ne = Math.max(s0 + 100, Math.min(dur, snapMs(e0 + dt)));
        ed.at = Math.round(ns) / 1000;
        ed.until = Math.round(ne) / 1000;
        delete ed.hold;
        renderTracks();
        renderLists();
      };
      if (ed.cut) rows[1][1].push(makeClip("cut", atMs, endMs, "Cut", updater));
      else if (ed.freeze) rows[1][1].push(makeClip("freeze", atMs, endMs, "Freeze", updater));
      else if (ed.speed !== undefined) rows[1][1].push(makeClip("speed", atMs, endMs, ed.speed + "x", updater));
      else if (ed.zoom !== undefined) rows[2][1].push(makeClip("zoom", atMs, endMs, "Zoom", updater));
      else if (ed.caption !== undefined) rows[3][1].push(makeClip("cap", atMs, endMs, String(ed.text || ed.caption), updater));
      else if (ed.spotlight !== undefined) rows[4][1].push(makeClip("spot", atMs, endMs, "Spot", updater));
      else if (ed.callout !== undefined) rows[4][1].push(makeClip("callout", atMs, endMs, ed.text || "Callout", updater));
    });
    (state.redact?.boxes || []).forEach((rb) => {
      const s0 = rb.from !== undefined ? Number(rb.from) * 1000 : 0;
      const e0 = rb.until !== undefined ? Number(rb.until) * 1000 : dur;
      rows[4][1].push(makeClip("redact", s0, e0, "Redact", (mode, s, e, dt) => {
        let ns = s, ne = e;
        if (mode === "m") { const span = e - s; ns = Math.max(0, Math.min(dur - span, snapMs(s + dt))); ne = ns + span; }
        else if (mode === "l") ns = Math.max(0, Math.min(e - 100, snapMs(s + dt)));
        else ne = Math.max(s + 100, Math.min(dur, snapMs(e + dt)));
        rb.from = Math.round(ns) / 1000;
        rb.until = Math.round(ne) / 1000;
        renderTracks();
      }));
    });
    for (const [label, clips] of rows) {
      const row = document.createElement("div"); row.className = "track-row";
      const lbl = document.createElement("div"); lbl.className = "track-label"; lbl.textContent = label;
      const lane = document.createElement("div"); lane.className = "track-lane";
      lane.onclick = (ev) => {
        const r = lane.getBoundingClientRect();
        setTime(((ev.clientX - r.left) / Math.max(1, r.width)) * dur);
      };
      for (const c of clips) lane.appendChild(c);
      row.appendChild(lbl); row.appendChild(lane);
      root.appendChild(row);
    }
    const ph = document.createElement("div");
    ph.id = "playhead"; ph.className = "playhead";
    ph.style.left = "calc(74px + (100% - 74px) * " + (tMs / dur) + ")";
    root.appendChild(ph);
  }

  function renderLists() {
    const camList = $("camList"); camList.innerHTML = "";
    const ovList = $("overlayList"); ovList.innerHTML = "";
    (state.edits || []).forEach((ed, idx) => {
      const row = document.createElement("div"); row.className = "item-row";
      const label = ed.cut ? "Cut" : ed.freeze ? "Freeze" : ed.speed !== undefined ? ("Speed " + ed.speed + "x")
        : ed.zoom !== undefined ? "Zoom" : ed.caption !== undefined ? ("Cap: " + (ed.text || ed.caption))
        : ed.spotlight !== undefined ? "Spotlight" : ed.callout !== undefined ? ("Callout: " + (ed.text || "")) : "Edit";
      row.innerHTML = "<span>" + label + " @" + Number(ed.at ?? 0).toFixed(2) + "s</span>";
      const del = document.createElement("button"); del.className = "danger"; del.textContent = "Del";
      del.onclick = () => { pushUndo(); state.edits.splice(idx, 1); renderTracks(); renderLists(); drawOverlay(); };
      row.appendChild(del);
      if (ed.cut || ed.freeze || ed.speed !== undefined || ed.zoom !== undefined) camList.appendChild(row);
      else ovList.appendChild(row);
    });
    (state.redact?.boxes || []).forEach((rb, idx) => {
      const row = document.createElement("div"); row.className = "item-row";
      row.innerHTML = "<span>Redact " + Math.round(rb.box.width) + "x" + Math.round(rb.box.height) + "</span>";
      const del = document.createElement("button"); del.className = "danger"; del.textContent = "Del";
      del.onclick = () => { pushUndo(); state.redact.boxes.splice(idx, 1); renderTracks(); renderLists(); drawOverlay(); };
      row.appendChild(del);
      ovList.appendChild(row);
    });
  }

  function stepLoop(ts) {
    if (!playing) return;
    if (!lastTs) lastTs = ts;
    const dt = ts - lastTs; lastTs = ts;
    const next = tMs + dt;
    setTime(next >= (data.duration || 0) ? 0 : next);
    rafId = requestAnimationFrame(stepLoop);
  }

  async function init() {
    const res = await fetch("/api/take");
    data = await res.json();
    state = clone(data.renderConfig || {});
    ensureFrame();
    $("takeTitle").textContent = data.title;
    $("takeDims").textContent = (data.frameSize?.width || 0) + "x" + (data.frameSize?.height || 0) + " · " + (data.frames?.length || 0) + "f";
    if (data.scenarioFile) $("scenarioPath").value = data.scenarioFile;
    if (data.chapters?.length) {
      $("chapterSelect").classList.remove("hidden");
      $("btnRerecord").classList.remove("hidden");
      data.chapters.forEach((ch, i) => {
        const opt = document.createElement("option"); opt.value = String(i + 1); opt.textContent = (i + 1) + ". " + ch.name;
        $("chapterSelect").appendChild(opt);
      });
    }
    if (data.audioFiles?.length) {
      const au = $("audioPreview");
      au.src = "/api/audio?name=" + encodeURIComponent(data.audioFiles[0]);
      au.classList.remove("hidden");
    }
    const grid = $("presetGrid");
    for (const name of PRESETS) {
      const b = document.createElement("button");
      b.className = "preset-btn"; b.dataset.preset = name; b.textContent = name[0].toUpperCase() + name.slice(1, 5);
      b.title = name;
      b.onclick = () => { pushUndo(); state.frame.background = name; syncControls(); toast("Background: " + name); };
      grid.appendChild(b);
    }
    syncControls();
    renderTracks();
    setTime(0);
    pollExport();
  }

  async function pollExport() {
    const r = await fetch("/api/export/status");
    const st = await r.json();
    $("exportStatus").textContent = st.status === "idle" ? "Idle"
      : st.status === "running" ? ("Exporting " + st.format.toUpperCase() + "...")
      : st.status === "done" ? ("Done: " + st.outFile)
      : ("Error: " + st.error);
    if (st.status === "running") setTimeout(pollExport, 800);
  }

  $("btnUndo").onclick = undo;
  $("btnRedo").onclick = redo;
  window.addEventListener("keydown", (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "z") {
      e.preventDefault();
      if (e.shiftKey) redo(); else undo();
    } else if (e.key === " " && document.activeElement?.tagName !== "INPUT") {
      e.preventDefault();
      $("btnPlay").click();
    }
  });
  $("btnPlay").onclick = () => {
    playing = !playing; lastTs = 0; $("btnPlay").textContent = playing ? "Pause" : "Play";
    const au = $("audioPreview");
    if (!au.classList.contains("hidden")) { if (playing) au.play().catch(() => {}); else au.pause(); }
    if (playing) rafId = requestAnimationFrame(stepLoop); else cancelAnimationFrame(rafId);
  };
  $("btnStart").onclick = () => setTime(0);
  $("btnEnd").onclick = () => setTime(data?.duration || 0);
  $("btnPrev").onclick = () => setTime(tMs - 100);
  $("btnNext").onclick = () => setTime(tMs + 100);
  $("btnSnap").onclick = () => { snapOn = !snapOn; $("btnSnap").classList.toggle("active", snapOn); $("btnSnap").textContent = snapOn ? "Snap ON" : "Snap OFF"; };
  $("scrubber").oninput = (e) => setTime((Number(e.target.value) / 1000) * (data?.duration || 1));
  $("padRange").oninput = (e) => { pushUndo(); state.frame.padding = Number(e.target.value); syncControls(); };
  $("radRange").oninput = (e) => { pushUndo(); state.frame.borderRadius = Number(e.target.value); syncControls(); };
  $("chkShadow").onchange = (e) => { pushUndo(); state.frame.shadow = e.target.checked ? { blur: 40, offsetY: 16, color: "rgba(0,0,0,0.48)" } : false; syncControls(); };
  $("chkTilt").onchange = (e) => { pushUndo(); state.frame.tilt = e.target.checked; syncControls(); };
  $("devSelect").onchange = (e) => {
    pushUndo();
    const v = e.target.value;
    if (v === "none") state.frame.device = false;
    else { const [kind, color] = v.split("-"); state.frame.device = { kind, color }; }
    syncControls();
  };
  $("logoInput").onchange = (e) => { pushUndo(); if (e.target.value.trim()) state.frame.logo = e.target.value.trim(); else delete state.frame.logo; syncControls(); };
  $("pipInput").onchange = (e) => { pushUndo(); if (e.target.value.trim()) state.frame.pip = e.target.value.trim(); else delete state.frame.pip; syncControls(); };
  $("btnAddCut").onclick = () => { pushUndo(); state.edits.push({ cut: true, at: tMs / 1000, hold: 1 }); renderTracks(); renderLists(); };
  $("btnAddFreeze").onclick = () => { pushUndo(); state.edits.push({ freeze: true, at: tMs / 1000, hold: 1 }); renderTracks(); renderLists(); };
  $("btnAddSpeed").onclick = () => { pushUndo(); state.edits.push({ speed: 2, at: tMs / 1000, hold: 2 }); renderTracks(); renderLists(); };
  $("btnAddZoom").onclick = () => { pushUndo(); state.edits.push({ zoom: { x: 400, y: 200, width: 640, height: 360 }, at: tMs / 1000, hold: 1.5, scale: 1.8 }); renderTracks(); renderLists(); };
  $("btnAddCap").onclick = () => { pushUndo(); state.edits.push({ caption: "Key highlight", at: tMs / 1000, hold: 2 }); renderTracks(); renderLists(); };
  document.querySelectorAll("[data-tab]").forEach((b) => {
    b.onclick = () => {
      document.querySelectorAll("[data-tab]").forEach((x) => x.classList.toggle("active", x === b));
      ["look","cam","overlays"].forEach((t) => $("tab-" + t).classList.toggle("hidden", t !== b.dataset.tab));
    };
  });
  document.querySelectorAll("[data-tool]").forEach((b) => {
    b.onclick = () => {
      drawTool = b.dataset.tool;
      document.querySelectorAll("[data-tool]").forEach((x) => x.classList.toggle("active", x === b));
      toast(drawTool === "none" ? "Select mode" : "Drag on stage to draw " + drawTool + " box");
    };
  });
  const ov = $("overlayCanvas");
  ov.onpointerdown = (ev) => {
    if (drawTool === "none") return;
    const r = ov.getBoundingClientRect();
    const x = ((ev.clientX - r.left) / r.width) * ov.width;
    const y = ((ev.clientY - r.top) / r.height) * ov.height;
    dragBox = { x0: x, y0: y, x1: x, y1: y };
  };
  ov.onpointermove = (ev) => {
    if (!dragBox) return;
    const r = ov.getBoundingClientRect();
    dragBox.x1 = ((ev.clientX - r.left) / r.width) * ov.width;
    dragBox.y1 = ((ev.clientY - r.top) / r.height) * ov.height;
    drawOverlay();
  };
  ov.onpointerup = () => {
    if (!dragBox) return;
    const [ax, ay] = stageToVp(Math.min(dragBox.x0, dragBox.x1), Math.min(dragBox.y0, dragBox.y1));
    const [bx, by] = stageToVp(Math.max(dragBox.x0, dragBox.x1), Math.max(dragBox.y0, dragBox.y1));
    const box = { x: Math.round(ax), y: Math.round(ay), width: Math.max(4, Math.round(bx - ax)), height: Math.max(4, Math.round(by - ay)) };
    dragBox = null;
    pushUndo();
    if (drawTool === "redact") state.redact.boxes.push({ box, from: tMs / 1000, until: Math.min((data.duration || 2000) / 1000, tMs / 1000 + 2) });
    else if (drawTool === "spotlight") state.edits.push({ spotlight: box, at: tMs / 1000, hold: 2 });
    else if (drawTool === "callout") state.edits.push({ callout: box, text: $("calloutLabel").value || "Callout", at: tMs / 1000, hold: 2 });
    renderTracks(); renderLists(); drawOverlay();
    toast("Added " + drawTool + " box");
  };
  $("btnSave").onclick = async () => {
    const res = await fetch("/api/save", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ renderConfig: state }) });
    const body = await res.json();
    if (res.ok) toast("Saved renderConfig atomically to manifest", "ok"); else toast(body.error || "Save failed", "err");
  };
  $("btnRerecord").onclick = async () => {
    const ch = Number($("chapterSelect").value || "1");
    const res = await fetch("/api/rerecord-chapter", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chapter: ch, scenarioFile: $("scenarioPath").value || undefined }) });
    const body = await res.json();
    toast(res.ok ? ("Re-recorded chapter " + ch) : (body.error || "Re-record failed"), res.ok ? "ok" : "err");
  };
  $("btnPromote").onclick = () => $("promoteDialog").showModal();
  $("btnClosePromote").onclick = () => $("promoteDialog").close();
  $("btnPreviewDiff").onclick = async () => {
    const res = await fetch("/api/promote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenarioFile: $("scenarioPath").value, apply: false }) });
    const body = await res.json();
    if (!res.ok) { $("diffOutput").textContent = body.error || "Failed"; $("btnApplyPromote").disabled = true; return; }
    $("diffOutput").textContent = body.diff || "No changes to promote.";
    $("btnApplyPromote").disabled = !body.hasChanges;
  };
  $("btnApplyPromote").onclick = async () => {
    const res = await fetch("/api/promote", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ scenarioFile: $("scenarioPath").value, apply: true }) });
    const body = await res.json();
    if (res.ok) { toast("Promoted edits to " + body.file, "ok"); $("promoteDialog").close(); }
    else toast(body.error || "Promote failed", "err");
  };
  $("btnExport").onclick = async () => {
    const fmtVal = $("exportFormat").value;
    const res = await fetch("/api/export", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ format: fmtVal }) });
    const body = await res.json();
    toast(res.ok ? ("Started " + fmtVal.toUpperCase() + " export") : (body.error || "Export failed"), res.ok ? "ok" : "err");
    pollExport();
  };
  init().catch((e) => toast("Failed loading take: " + e.message, "err"));
})();
</script>
</body>
</html>`;
}
