/**
 * Human walkthrough recorder: launches a headed Chromium session with an injected listener and
 * floating control bar, maps real interactions to accessible `{ role, name, near, within }`
 * targets (coordinates only on `<canvas>`), masks password/secret inputs, coalesces typing and
 * scroll bursts, and emits clean TypeScript via `exportScenario`.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";
import { Effect, Option, Schema } from "effect";
import { acquireBrowser, tryBrowser } from "../browser.js";
import { resolveConfig } from "../config.js";
import { BrowserError, type ConfigError } from "../errors.js";
import { suggestedTarget, type Target } from "../resolver.js";
import { exportScenario } from "../runner/live.js";
import type { UserScenarioConfig } from "../types.js";

// ---------------------------------------------------------------------------
// Schemas & Pure Data Types
// ---------------------------------------------------------------------------

export const HumanElementMeta = Schema.Struct({
  tag: Schema.String,
  role: Schema.String,
  name: Schema.String,
  nameFrom: Schema.String,
  nth: Schema.optional(Schema.Finite),
  within: Schema.optional(Schema.String),
  near: Schema.optional(Schema.String),
  isCanvas: Schema.optional(Schema.Boolean),
  inputType: Schema.optional(Schema.String),
  autocomplete: Schema.optional(Schema.String),
  fieldName: Schema.optional(Schema.String),
  fieldId: Schema.optional(Schema.String),
  x: Schema.optional(Schema.Finite),
  y: Schema.optional(Schema.Finite),
});
export type HumanElementMeta = typeof HumanElementMeta.Type;

export const HumanRawEvent = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("navigate"),
    t: Schema.Finite,
    url: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("click"),
    t: Schema.Finite,
    url: Schema.String,
    target: HumanElementMeta,
  }),
  Schema.Struct({
    kind: Schema.Literal("input"),
    t: Schema.Finite,
    url: Schema.String,
    target: HumanElementMeta,
    /** Absent/omitted for sensitive fields; never retained for password/secret inputs. */
    value: Schema.optional(Schema.String),
    sensitive: Schema.optional(Schema.Boolean),
  }),
  Schema.Struct({
    kind: Schema.Literal("select"),
    t: Schema.Finite,
    url: Schema.String,
    target: HumanElementMeta,
    option: Schema.String,
  }),
  Schema.Struct({
    kind: Schema.Literal("scroll"),
    t: Schema.Finite,
    url: Schema.String,
    dx: Schema.Finite,
    dy: Schema.Finite,
  }),
  Schema.Struct({
    kind: Schema.Literal("control"),
    t: Schema.Finite,
    action: Schema.Literals(["start", "mark", "zoom", "caption", "undo", "stop"]),
    text: Schema.optional(Schema.String),
  }),
]);
export type HumanRawEvent = typeof HumanRawEvent.Type;

export type HumanTarget =
  | { role: string; name: string; nth?: number; within?: string; near?: string }
  | { text: string; nth?: number; within?: string; near?: string }
  | { x: number; y: number }
  | string;

export type CoalescedHumanStep =
  | { kind: "goto"; url: string }
  | { kind: "click"; target: HumanTarget; elementKey?: string }
  | {
      kind: "type";
      target: HumanTarget;
      value?: string;
      sensitive: boolean;
      elementKey?: string;
    }
  | { kind: "select"; target: HumanTarget; option: string; elementKey?: string }
  | { kind: "scroll"; dx: number; dy: number }
  | { kind: "startRecording" }
  | { kind: "mark"; name: string }
  | { kind: "zoom"; target: HumanTarget }
  | { kind: "caption"; text: string }
  | { kind: "stopRecording" };

// ---------------------------------------------------------------------------
// Privacy / Secret Input Detection
// ---------------------------------------------------------------------------

const SENSITIVE_AUTOCOMPLETE =
  /\b(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)\b/i;
const SENSITIVE_HINT =
  /\b(password|passwd|passcode|secret|api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|bearer|private[-_ ]?key|client[-_ ]?secret|cvv|cvc|ssn|tax[-_ ]?id)\b/i;

/**
 * Returns true when an input carries credentials, tokens, or secrets whose literal value
 * must never be written into an exported scenario file.
 */
export function isSensitiveField(meta: HumanElementMeta): boolean {
  const inputType = (meta.inputType ?? "").toLowerCase();
  if (inputType === "password") return true;
  if (meta.autocomplete && SENSITIVE_AUTOCOMPLETE.test(meta.autocomplete)) return true;
  const hints = [meta.fieldName, meta.fieldId, meta.name].filter(Boolean).join(" ");
  if (hints && SENSITIVE_HINT.test(hints)) return true;
  return false;
}

/**
 * Convert captured element metadata into an accessible target, reusing `suggestedTarget`
 * from `src/resolver.ts`. Falls back to `{ x, y }` coordinates only on `<canvas>`.
 */
export function humanTargetFromMeta(meta: HumanElementMeta): HumanTarget {
  const isCanvas = meta.isCanvas || meta.tag.toUpperCase() === "CANVAS";
  if (isCanvas && meta.x !== undefined && meta.y !== undefined) {
    return { x: Math.round(meta.x), y: Math.round(meta.y) };
  }
  const base: Target = suggestedTarget(
    {
      role: meta.role,
      name: meta.name,
      nameFrom: meta.nameFrom,
    },
    meta.nth && meta.nth > 1 ? meta.nth : 1,
  );
  if (typeof base === "string") return base;
  if ("role" in base) {
    const out: Extract<HumanTarget, { role: string }> = {
      role: base.role,
      name: typeof base.name === "string" ? base.name : base.name.source,
    };
    if (base.nth && base.nth > 1) out.nth = base.nth;
    if (meta.within) out.within = meta.within;
    if (meta.near) out.near = meta.near;
    return out;
  }
  const out: Extract<HumanTarget, { text: string }> = {
    text: typeof base.text === "string" ? base.text : base.text.source,
  };
  if (base.nth && base.nth > 1) out.nth = base.nth;
  if (meta.within) out.within = meta.within;
  if (meta.near) out.near = meta.near;
  return out;
}

function elementKeyOf(url: string, meta: HumanElementMeta): string {
  const page = url.split(/[?#]/)[0];
  return JSON.stringify([
    page,
    meta.tag.toUpperCase(),
    meta.role,
    meta.name,
    meta.fieldId ?? "",
    meta.fieldName ?? "",
    meta.within ?? "",
    meta.near ?? "",
    meta.nth ?? 1,
  ]);
}

function sameTarget(a: HumanTarget, b: HumanTarget): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---------------------------------------------------------------------------
// Event Coalescing
// ---------------------------------------------------------------------------

/**
 * Coalesce raw human browser events into clean, deterministic scenario steps:
 * - Multiple `input` events on the same field collapse into one `type` with the final value.
 * - Sensitive inputs drop their literal value and become masked placeholders.
 * - Adjacent `scroll` events merge into a single cumulative scroll.
 * - Clicking a field right before typing into it stays clean (type already focuses the field).
 * - `undo` removes the last user-visible step before export.
 */
export function coalesceHumanEvents(events: readonly HumanRawEvent[]): CoalescedHumanStep[] {
  const steps: CoalescedHumanStep[] = [];
  let lastUrl = "";
  let lastTarget: HumanTarget | null = null;
  let recordingStarted = false;
  let recordingStopped = false;
  let markCounter = 0;

  for (const ev of events) {
    if (ev.kind === "control") {
      switch (ev.action) {
        case "start":
          if (!recordingStarted) {
            steps.push({ kind: "startRecording" });
            recordingStarted = true;
          } else {
            markCounter++;
            steps.push({ kind: "mark", name: ev.text?.trim() || `mark-${markCounter}` });
          }
          break;
        case "mark":
          markCounter++;
          steps.push({ kind: "mark", name: ev.text?.trim() || `mark-${markCounter}` });
          break;
        case "zoom":
          if (lastTarget) steps.push({ kind: "zoom", target: lastTarget });
          break;
        case "caption":
          if (ev.text?.trim()) steps.push({ kind: "caption", text: ev.text.trim() });
          break;
        case "undo": {
          // Remove the most recent step except the initial startRecording marker.
          for (let i = steps.length - 1; i >= 0; i--) {
            if (steps[i].kind === "startRecording" && i === 0) break;
            steps.splice(i, 1);
            break;
          }
          break;
        }
        case "stop":
          if (recordingStarted && !recordingStopped) {
            steps.push({ kind: "stopRecording" });
            recordingStopped = true;
          }
          break;
      }
      continue;
    }

    if (ev.kind === "navigate") {
      if (!ev.url || ev.url === "about:blank" || ev.url === lastUrl) continue;
      lastUrl = ev.url;
      // Only emit goto for explicit navigations after the first URL (exportScenario sets startUrl).
      if (steps.length > 0) steps.push({ kind: "goto", url: ev.url });
      continue;
    }

    if (ev.kind === "scroll") {
      const dx = Math.round(ev.dx);
      const dy = Math.round(ev.dy);
      if (dx === 0 && dy === 0) continue;
      const prev = steps.at(-1);
      if (prev?.kind === "scroll") {
        prev.dx += dx;
        prev.dy += dy;
        if (prev.dx === 0 && prev.dy === 0) steps.pop();
      } else {
        steps.push({ kind: "scroll", dx, dy });
      }
      continue;
    }

    const target = humanTargetFromMeta(ev.target);
    const key = elementKeyOf(ev.url, ev.target);
    lastTarget = target;
    lastUrl = ev.url;

    if (ev.kind === "click") {
      steps.push({ kind: "click", target, elementKey: key });
      continue;
    }

    if (ev.kind === "select") {
      const prev = steps.at(-1);
      if (prev?.kind === "select" && prev.elementKey === key) {
        prev.option = ev.option;
      } else {
        steps.push({ kind: "select", target, option: ev.option, elementKey: key });
      }
      continue;
    }

    if (ev.kind === "input") {
      const sensitive = Boolean(ev.sensitive) || isSensitiveField(ev.target);
      const safeValue = sensitive ? undefined : (ev.value ?? "");
      const prev = steps.at(-1);
      if (prev?.kind === "type" && (prev.elementKey === key || sameTarget(prev.target, target))) {
        prev.sensitive = prev.sensitive || sensitive;
        prev.value = prev.sensitive ? undefined : safeValue;
        continue;
      }
      // Drop the redundant focus click immediately preceding typing into the same field.
      if (prev?.kind === "click" && (prev.elementKey === key || sameTarget(prev.target, target))) {
        steps.pop();
      }
      steps.push({
        kind: "type",
        target,
        ...(sensitive ? { sensitive: true } : { sensitive: false, value: safeValue }),
        elementKey: key,
      });
    }
  }

  return steps;
}

// ---------------------------------------------------------------------------
// Scenario Code Emission
// ---------------------------------------------------------------------------

function formatTargetCode(target: HumanTarget): string {
  if (typeof target === "string") return JSON.stringify(target);
  if ("x" in target && "y" in target) return `{ x: ${target.x}, y: ${target.y} }`;
  const parts: string[] = [];
  if ("role" in target) {
    parts.push(`role: ${JSON.stringify(target.role)}`);
    parts.push(`name: ${JSON.stringify(target.name)}`);
  } else {
    parts.push(`text: ${JSON.stringify(target.text)}`);
  }
  if (target.nth && target.nth > 1) parts.push(`nth: ${target.nth}`);
  if (target.near) parts.push(`near: ${JSON.stringify(target.near)}`);
  if (target.within) parts.push(`within: ${JSON.stringify(target.within)}`);
  return `{ ${parts.join(", ")} }`;
}

export function formatHumanStep(step: CoalescedHumanStep): string {
  switch (step.kind) {
    case "goto":
      return `await s.goto(${JSON.stringify(step.url)});`;
    case "click":
      return `await s.click(${formatTargetCode(step.target)});`;
    case "type":
      if (step.sensitive) {
        return `// Skipped sensitive/password input on ${formatTargetCode(step.target)}; provide a secret via env var before recording.\n// await s.type(${formatTargetCode(step.target)}, process.env.SCREENPLAY_SECRET ?? "");`;
      }
      return `await s.type(${formatTargetCode(step.target)}, ${JSON.stringify(step.value ?? "")});`;
    case "select":
      return `await s.select(${formatTargetCode(step.target)}, ${JSON.stringify(step.option)});`;
    case "scroll":
      return step.dx === 0
        ? `await s.scroll({ dy: ${step.dy} });`
        : `await s.scroll({ dx: ${step.dx}, dy: ${step.dy} });`;
    case "startRecording":
      return `// recording started`;
    case "stopRecording":
      return `// recording stopped`;
    case "mark":
      return `await s.mark(${JSON.stringify(step.name)});`;
    case "zoom":
      return `await s.zoom(${formatTargetCode(step.target)});`;
    case "caption":
      return `await s.caption(${JSON.stringify(step.text)});`;
  }
}

/**
 * Emit a complete `.ts` scenario file from coalesced human walkthrough steps using
 * the existing `exportScenario` formatter from `src/runner/live.ts`.
 */
export function buildHumanScenario(opts: {
  name: string;
  startUrl: string;
  events: readonly HumanRawEvent[];
  pkg?: string;
  viewport?: { width: number; height: number; deviceScaleFactor: number };
}): { source: string; steps: CoalescedHumanStep[]; maskedCount: number } {
  const allSteps = coalesceHumanEvents(opts.events);
  const startIdx = allSteps.findIndex((s) => s.kind === "startRecording");
  const setupSteps = startIdx > 0 ? allSteps.slice(0, startIdx) : [];
  const bodySteps = (startIdx >= 0 ? allSteps.slice(startIdx + 1) : allSteps).filter(
    (s) => s.kind !== "startRecording" && s.kind !== "stopRecording",
  );
  const renderBlock = (list: CoalescedHumanStep[]) =>
    list
      .map((step) =>
        formatHumanStep(step)
          .split("\n")
          .map((line) => `    ${line}`)
          .join("\n"),
      )
      .join("\n");
  const maskedCount = allSteps.filter((s) => s.kind === "type" && s.sensitive).length;
  const source = exportScenario({
    name: opts.name,
    startUrl: opts.startUrl,
    block: renderBlock(bodySteps),
    ...(setupSteps.length ? { setupBlock: renderBlock(setupSteps) } : {}),
    pkg: opts.pkg ?? "screenplay-video",
    ...(opts.viewport ? { viewport: opts.viewport } : {}),
  });
  return { source, steps: allSteps, maskedCount };
}

// ---------------------------------------------------------------------------
// In-Page Capture Script & Floating Recorder Control Bar
// ---------------------------------------------------------------------------

/**
 * Plain browser JavaScript passed to `context.addInitScript`. It never touches Effect,
 * excludes its own control bar from capture, never transmits password/secret values, and
 * sends structured events to the exposed `__screenplayHumanEvent` binding.
 */
export const HUMAN_CAPTURE_INIT_SCRIPT = String.raw`(() => {
  if (window.__screenplayHumanInstalled) return;
  window.__screenplayHumanInstalled = true;

  const BAR_ID = "__screenplay-recorder-bar";
  const emit = (payload) => {
    try {
      if (typeof window.__screenplayHumanEvent === "function") {
        window.__screenplayHumanEvent(payload);
      }
    } catch {
      // Ignore closed-context delivery failures during teardown.
    }
  };

  const inBar = (node) => {
    let el = node instanceof Element ? node : node?.parentElement;
    while (el) {
      if (el.id === BAR_ID || el.getAttribute?.("data-screenplay-recorder") === "true") return true;
      el = el.parentElement;
    }
    return false;
  };

  const clean = (s, max = 80) => String(s || "").replace(/\s+/g, " ").trim().slice(0, max);

  const implicitRole = (el) => {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit.split(/\s+/)[0];
    const tag = el.tagName.toUpperCase();
    if (tag === "BUTTON") return "button";
    if (tag === "A" && el.hasAttribute("href")) return "link";
    if (tag === "SELECT") return "combobox";
    if (tag === "TEXTAREA") return "textbox";
    if (tag === "SUMMARY") return "button";
    if (tag === "INPUT") {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (t === "button" || t === "submit" || t === "reset") return "button";
      if (t === "checkbox") return "checkbox";
      if (t === "radio") return "radio";
      if (t === "search") return "searchbox";
      if (t === "number") return "spinbutton";
      if (t === "range") return "slider";
      return "textbox";
    }
    if (/^H[1-6]$/.test(tag)) return "heading";
    return tag.toLowerCase();
  };

  const labelFor = (el) => {
    const aria = clean(el.getAttribute("aria-label"));
    if (aria) return { name: aria, nameFrom: "aria-label" };
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const txt = clean(
        labelledBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent || "")
          .join(" "),
      );
      if (txt) return { name: txt, nameFrom: "aria-labelledby" };
    }
    if (el.id) {
      const lbl = document.querySelector('label[for="' + CSS.escape(el.id) + '"]');
      const txt = clean(lbl?.textContent);
      if (txt) return { name: txt, nameFrom: "label" };
    }
    const parentLabel = el.closest("label");
    if (parentLabel) {
      const txt = clean(parentLabel.textContent);
      if (txt) return { name: txt, nameFrom: "label" };
    }
    const ph = clean(el.getAttribute("placeholder"));
    if (ph) return { name: ph, nameFrom: "placeholder" };
    const title = clean(el.getAttribute("title"));
    if (title) return { name: title, nameFrom: "title" };
    const text = clean(el.innerText || el.textContent);
    if (text) return { name: text, nameFrom: "content" };
    return { name: "", nameFrom: "none" };
  };

  const findWithin = (el) => {
    const container = el.closest('[role="dialog"], dialog, [role="region"], nav, aside, header, footer, main, form');
    if (!container || container === document.body) return undefined;
    if (container.id) return "#" + CSS.escape(container.id);
    const role = container.getAttribute("role") || container.tagName.toLowerCase();
    return role === "div" ? undefined : role;
  };

  const findNear = (el, role, name) => {
    if (!name) return undefined;
    const same = Array.from(document.querySelectorAll('[role="' + role + '"], button, a, input, select, textarea')).filter(
      (o) => o !== el && implicitRole(o) === role && labelFor(o).name.toLowerCase() === name.toLowerCase(),
    );
    if (same.length === 0) return undefined;
    let card = el.parentElement;
    while (card && card !== document.body && same.some((o) => card.contains(o))) {
      card = card.parentElement;
    }
    if (!card || card === document.body) return undefined;
    const lines = (card.innerText || "")
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length >= 2 && l.length <= 40 && l.toLowerCase() !== name.toLowerCase());
    return lines[0];
  };

  const isSensitiveEl = (el) => {
    const tag = el.tagName.toUpperCase();
    if (tag !== "INPUT" && tag !== "TEXTAREA") return false;
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password") return true;
    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    if (/(current-password|new-password|one-time-code|cc-number|cc-csc|cc-exp)/.test(ac)) return true;
    const meta = [el.getAttribute("name"), el.id, labelFor(el).name].filter(Boolean).join(" ");
    return /(password|passwd|passcode|secret|api[-_ ]?key|access[-_ ]?token|auth[-_ ]?token|cvv|cvc|ssn)/i.test(meta);
  };

  const describeTarget = (rawEl, ev) => {
    const interactive =
      rawEl.closest?.('button, a[href], input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="checkbox"], [role="radio"], [role="switch"], [role="option"], [role="combobox"], canvas') ||
      rawEl;
    const el = interactive instanceof Element ? interactive : document.body;
    const tag = el.tagName.toUpperCase();
    const role = implicitRole(el);
    const { name, nameFrom } = labelFor(el);
    const rect = el.getBoundingClientRect();
    const cx = ev && typeof ev.clientX === "number" ? ev.clientX : rect.left + rect.width / 2;
    const cy = ev && typeof ev.clientY === "number" ? ev.clientY : rect.top + rect.height / 2;
    const out = {
      tag,
      role,
      name,
      nameFrom,
      isCanvas: tag === "CANVAS",
      x: Math.round(cx),
      y: Math.round(cy),
    };
    const within = findWithin(el);
    if (within) out.within = within;
    const near = findNear(el, role, name);
    if (near) out.near = near;
    if (tag === "INPUT" || tag === "TEXTAREA") {
      const t = el.getAttribute("type");
      if (t) out.inputType = t;
      const ac = el.getAttribute("autocomplete");
      if (ac) out.autocomplete = ac;
      const fn = el.getAttribute("name");
      if (fn) out.fieldName = fn;
      if (el.id) out.fieldId = el.id;
    }
    return out;
  };

  document.addEventListener(
    "click",
    (ev) => {
      if (inBar(ev.target)) return;
      if (!(ev.target instanceof Element)) return;
      emit({
        kind: "click",
        t: Date.now(),
        url: location.href,
        target: describeTarget(ev.target, ev),
      });
    },
    true,
  );

  document.addEventListener(
    "input",
    (ev) => {
      if (inBar(ev.target)) return;
      const el = ev.target;
      if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement)) return;
      const sensitive = isSensitiveEl(el);
      emit({
        kind: "input",
        t: Date.now(),
        url: location.href,
        target: describeTarget(el),
        sensitive,
        ...(sensitive ? {} : { value: el.value }),
      });
    },
    true,
  );

  document.addEventListener(
    "change",
    (ev) => {
      if (inBar(ev.target)) return;
      const el = ev.target;
      if (!(el instanceof HTMLSelectElement)) return;
      const selected = el.selectedOptions?.[0];
      const option = selected ? (selected.textContent || selected.value).trim() : el.value;
      emit({
        kind: "select",
        t: Date.now(),
        url: location.href,
        target: describeTarget(el),
        option,
      });
    },
    true,
  );

  let lastScrollX = window.scrollX;
  let lastScrollY = window.scrollY;
  let scrollTimer = 0;
  window.addEventListener(
    "scroll",
    () => {
      clearTimeout(scrollTimer);
      scrollTimer = setTimeout(() => {
        const dx = Math.round(window.scrollX - lastScrollX);
        const dy = Math.round(window.scrollY - lastScrollY);
        lastScrollX = window.scrollX;
        lastScrollY = window.scrollY;
        if (dx !== 0 || dy !== 0) {
          emit({ kind: "scroll", t: Date.now(), url: location.href, dx, dy });
        }
      }, 150);
    },
    { passive: true },
  );

  // Lightweight floating recorder control bar (only on top-level window).
  const mountBar = () => {
    if (window.top !== window || document.getElementById(BAR_ID)) return;
    const host = document.createElement("div");
    host.id = BAR_ID;
    host.setAttribute("data-screenplay-recorder", "true");
    host.style.cssText =
      "position:fixed;right:16px;bottom:16px;z-index:2147483647;display:flex;gap:6px;align-items:center;padding:6px 8px;border-radius:10px;background:rgba(15,17,21,0.92);color:#fff;font:500 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;box-shadow:0 8px 28px rgba(0,0,0,0.35);border:1px solid rgba(255,255,255,0.14);backdrop-filter:blur(8px);";

    let started = false;
    const mkBtn = (label, bg, onClick) => {
      const b = document.createElement("button");
      b.type = "button";
      b.textContent = label;
      b.setAttribute("data-screenplay-recorder", "true");
      b.style.cssText =
        "border:0;border-radius:6px;padding:6px 9px;cursor:pointer;font:500 12px/1 -apple-system,BlinkMacSystemFont,sans-serif;color:#fff;background:" +
        bg +
        ";";
      b.addEventListener("click", (e) => {
        e.stopPropagation();
        e.preventDefault();
        onClick(b);
      });
      return b;
    };

    const startBtn = mkBtn("Start", "#dc2626", (btn) => {
      if (!started) {
        started = true;
        btn.textContent = "Mark";
        btn.style.background = "#2563eb";
        emit({ kind: "control", t: Date.now(), action: "start" });
      } else {
        const label = window.prompt("Marker name:", "");
        emit({ kind: "control", t: Date.now(), action: "mark", text: label || undefined });
      }
    });
    const zoomBtn = mkBtn("Zoom", "#334155", () => {
      emit({ kind: "control", t: Date.now(), action: "zoom" });
    });
    const captionBtn = mkBtn("Caption", "#334155", () => {
      const text = window.prompt("Caption text:", "");
      if (text && text.trim()) {
        emit({ kind: "control", t: Date.now(), action: "caption", text: text.trim() });
      }
    });
    const undoBtn = mkBtn("Undo", "#334155", () => {
      emit({ kind: "control", t: Date.now(), action: "undo" });
    });
    const stopBtn = mkBtn("Stop & Export", "#16a34a", () => {
      emit({ kind: "control", t: Date.now(), action: "stop" });
    });

    host.append(startBtn, zoomBtn, captionBtn, undoBtn, stopBtn);
    (document.body || document.documentElement).appendChild(host);
  };

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", mountBar, { once: true });
  } else {
    mountBar();
  }
})();`;

// ---------------------------------------------------------------------------
// Headed Browser Capture Runner
// ---------------------------------------------------------------------------

export interface CaptureHumanOptions {
  url: string;
  outFile: string;
  name?: string;
  config?: UserScenarioConfig;
  pkg?: string;
  log?: (msg: string) => void;
}

export interface CaptureHumanResult {
  outFile: string;
  events: HumanRawEvent[];
  steps: CoalescedHumanStep[];
  maskedCount: number;
}

const decodeRawEvent = Schema.decodeUnknownOption(HumanRawEvent);

/**
 * Launch a headed Chromium session at `opts.url`, record real human interactions until
 * the user clicks "Stop & Export" (or closes the browser window), and write a clean `.ts`
 * scenario file.
 */
export const captureHuman = Effect.fn("Authoring.captureHuman")(function* (
  opts: CaptureHumanOptions,
): Effect.fn.Return<CaptureHumanResult, BrowserError | ConfigError> {
  const log = opts.log ?? (() => {});
  const outFile = resolve(opts.outFile);
  const name = opts.name ?? basename(outFile).replace(/\.[^.]+$/, "");
  const resolved = resolveConfig(opts.config ?? {}, { browser: { headless: false } });
  const events: HumanRawEvent[] = [];

  let finish!: () => void;
  const stopped = new Promise<void>((resolveStop) => {
    finish = resolveStop;
  });

  yield* Effect.scoped(
    Effect.gen(function* () {
      log(`Opening headed Chromium at ${opts.url}`);
      const open = yield* acquireBrowser(resolved.browser, resolved.viewport, log);
      const page =
        open.page ?? open.context.pages()[0] ?? (yield* tryBrowser(() => open.context.newPage()));

      yield* tryBrowser(() =>
        open.context.exposeBinding("__screenplayHumanEvent", (_source, payload: unknown) => {
          const decoded = decodeRawEvent(payload);
          if (Option.isNone(decoded)) return;
          const ev = decoded.value;
          // Double-guard in Node so secret values can never enter the array even from custom bindings.
          if (ev.kind === "input" && (ev.sensitive || isSensitiveField(ev.target))) {
            events.push({ ...ev, sensitive: true, value: undefined });
          } else {
            events.push(ev);
          }
          if (ev.kind === "control" && ev.action === "stop") finish();
        }),
      );
      yield* tryBrowser(() => open.context.addInitScript(HUMAN_CAPTURE_INIT_SCRIPT));

      page.on("framenavigated", (frame) => {
        if (frame !== page.mainFrame()) return;
        const url = frame.url();
        if (url && url !== "about:blank") {
          events.push({ kind: "navigate", t: Date.now(), url });
        }
      });
      page.on("close", () => finish());
      open.browser?.on("disconnected", () => finish());

      yield* tryBrowser(() => page.goto(opts.url, { waitUntil: "domcontentloaded" }));
      log(
        "Recorder ready. Interact with the page and use the floating bar (Start, Zoom, Caption, Undo, Stop & Export).",
      );
      yield* Effect.promise(() => stopped);
    }),
  );

  const built = buildHumanScenario({
    name,
    startUrl: opts.url,
    events,
    pkg: opts.pkg,
    viewport: resolved.viewport,
  });
  mkdirSync(dirname(outFile), { recursive: true });
  writeFileSync(outFile, built.source);
  log(
    `Wrote ${built.steps.length} step${built.steps.length === 1 ? "" : "s"} -> ${outFile}` +
      (built.maskedCount
        ? ` (${built.maskedCount} sensitive input${built.maskedCount === 1 ? "" : "s"} masked)`
        : ""),
  );
  return { outFile, events, steps: built.steps, maskedCount: built.maskedCount };
});

/** {@link captureHuman} for code outside Effect. */
export const captureHumanScenario = (opts: CaptureHumanOptions): Promise<CaptureHumanResult> =>
  Effect.runPromise(captureHuman(opts));
