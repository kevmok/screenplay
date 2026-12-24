import { writeFileSync } from "node:fs";
import type { ResolvedClickSfx, ResolvedKeySfx } from "../config.js";
import { resolveClickSfx, resolveKeySfx } from "../config.js";
import type { RecordedEvent, ScenarioConfig } from "../types.js";
import { sourceToOut, type KeptRange } from "./plan.js";

/** Output sample rate for synthesized SFX WAV files (matches voiceover). */
export const SFX_SAMPLE_RATE = 48_000;

/** Stereo 16-bit PCM output. */
const CHANNELS = 2;
const BYTES_PER_SAMPLE = 2;
const WAV_HEADER_BYTES = 44;

/** Minimum gap between consecutive events of the same kind, in output ms. */
export const MIN_SFX_SPACING_MS = 25;

/** One synthesized sound effect placed on the rendered video timeline. */
export interface SfxEvent {
  /** Output time in ms, including intro card offset. */
  at: number;
  kind: "click" | "key";
  /** Recorded key label for keystroke events (used to deepen Enter/Space/Backspace). */
  key?: string;
}

export interface SfxOptions {
  clicks?: ResolvedClickSfx | null;
  keys?: ResolvedKeySfx | null;
}

/** Deterministic PRNG keyed per event index so repeated sounds vary subtly and reproducibly. */
function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/**
 * Map a source timestamp onto the output timeline ONLY when it falls inside a kept range.
 * Unlike bare `sourceToOut`, events inside trimmed gaps return `null` and are dropped.
 */
function mapKeptTimestamp(ranges: KeptRange[], tSrc: number): number | null {
  if (!ranges.length || tSrc < ranges[0].srcStart) return null;
  for (const r of ranges) {
    if (tSrc < r.srcStart) return null;
    if (tSrc > r.srcEnd) continue;
    if (r.rate === 0) continue;
    return sourceToOut(ranges, tSrc);
  }
  return null;
}

/** Larger keys (Enter, Return, Space, Backspace, Delete, Tab) get a deeper, slightly fuller tap. */
function isDeepKey(key: string | undefined): boolean {
  if (!key) return false;
  if (key === " ") return true;
  const last = key.split("+").at(-1)?.trim() ?? key;
  return /^(enter|return|space|backspace|delete|tab)$/i.test(last);
}

/**
 * Collect click and keystroke SFX events mapped through `ranges` (respecting trims, lapses,
 * voiceover holds, and `introMs`), dropping events in trimmed segments and rate-limiting rapid
 * bursts (at least `MIN_SFX_SPACING_MS` per kind).
 */
export function planSfxEvents(
  events: readonly RecordedEvent[],
  ranges: KeptRange[],
  introMs: number,
  outDuration: number,
  cfg: Pick<ScenarioConfig, "audio">,
): SfxEvent[] {
  const clicks = resolveClickSfx(cfg.audio.clicks);
  const keys = resolveKeySfx(cfg.audio.keys);
  if (!clicks && !keys) return [];

  const mapped: SfxEvent[] = [];
  for (const e of events) {
    if (clicks && e.type === "mousedown") {
      const out = mapKeptTimestamp(ranges, e.t);
      if (out === null) continue;
      const at = introMs + out;
      if (at >= 0 && at < outDuration) mapped.push({ at, kind: "click" });
    } else if (keys && e.type === "key" && e.key !== "insertText") {
      const out = mapKeptTimestamp(ranges, e.t);
      if (out === null) continue;
      const at = introMs + out;
      if (at >= 0 && at < outDuration) mapped.push({ at, kind: "key", key: e.key });
    }
  }

  mapped.sort((a, b) => a.at - b.at);

  const out: SfxEvent[] = [];
  let lastClickAt = -Infinity;
  let lastKeyAt = -Infinity;
  for (const ev of mapped) {
    if (ev.kind === "click") {
      if (ev.at - lastClickAt < MIN_SFX_SPACING_MS) continue;
      lastClickAt = ev.at;
    } else {
      if (ev.at - lastKeyAt < MIN_SFX_SPACING_MS) continue;
      lastKeyAt = ev.at;
    }
    out.push(ev);
  }
  return out;
}

/** 1-pole band-pass filter coefficients for shaping transient noise bursts. */
function makeBandPass(hpHz: number, lpHz: number, sampleRate: number) {
  const dt = 1 / sampleRate;
  const lpRc = 1 / (2 * Math.PI * lpHz);
  const hpRc = 1 / (2 * Math.PI * hpHz);
  const lpAlpha = dt / (lpRc + dt);
  const hpAlpha = hpRc / (hpRc + dt);
  let hpPrevIn = 0;
  let hpPrevOut = 0;
  let lpPrevOut = 0;
  return (x: number): number => {
    const hp = hpAlpha * (hpPrevOut + x - hpPrevIn);
    hpPrevIn = x;
    hpPrevOut = hp;
    lpPrevOut += lpAlpha * (hp - lpPrevOut);
    return lpPrevOut;
  };
}

/** Peak-normalize a unit grain and scale by `gain`. */
function normalizeGrain(buf: Float32Array, gain: number): Float32Array {
  let peak = 0;
  for (let i = 0; i < buf.length; i++) {
    const a = Math.abs(buf[i]);
    if (a > peak) peak = a;
  }
  if (peak > 1e-6) {
    const scale = (0.9 * gain) / peak;
    for (let i = 0; i < buf.length; i++) buf[i] *= scale;
  }
  return buf;
}

/** Short smooth attack/release window so grains never produce boundary pops. */
function grainEnvelope(t: number, duration: number, attack: number, release: number): number {
  if (t < attack) return 0.5 - 0.5 * Math.cos((Math.PI * t) / attack);
  const rem = duration - t;
  if (rem < release) return 0.5 - 0.5 * Math.cos((Math.PI * Math.max(0, rem)) / release);
  return 1;
}

/** Synthesize a single modern macOS/UI tactile click grain. */
function synthesizeClickGrain(
  style: "subtle" | "crisp",
  volume: number,
  pitchVar: number,
  ampVar: number,
  rng: () => number,
): Float32Array {
  const crisp = style === "crisp";
  const duration = crisp ? 0.014 : 0.016;
  const len = Math.max(1, Math.round(duration * SFX_SAMPLE_RATE));
  const out = new Float32Array(len);

  const bp = makeBandPass(crisp ? 2000 : 1400, crisp ? 4800 : 3200, SFX_SAMPLE_RATE);
  const bodyFreq = (crisp ? 2150 : 1550) * pitchVar;
  const subFreq = (crisp ? 3600 : 720) * pitchVar;
  const bodyTau = crisp ? 0.0021 : 0.0026;
  const subTau = crisp ? 0.0012 : 0.0032;
  const noiseTau = crisp ? 0.0008 : 0.0011;
  const noiseGain = crisp ? 0.85 : 0.55;
  const subGain = crisp ? 0.25 : 0.42;

  let bodyPhase = 0;
  let subPhase = 0;
  const dt = 1 / SFX_SAMPLE_RATE;

  for (let i = 0; i < len; i++) {
    const t = i * dt;
    const sweep = 1 + 0.35 * Math.exp(-t / 0.002);
    bodyPhase += 2 * Math.PI * bodyFreq * sweep * dt;
    subPhase += 2 * Math.PI * subFreq * dt;

    const transient = bp(rng() * 2 - 1) * Math.exp(-t / noiseTau) * noiseGain;
    const body = Math.sin(bodyPhase) * Math.exp(-t / bodyTau);
    const second = Math.sin(subPhase) * Math.exp(-t / subTau) * subGain;
    const env = grainEnvelope(t, duration, 0.00025, 0.0015);
    out[i] = (transient + body + second) * env;
  }

  return normalizeGrain(out, Math.max(0, volume) * ampVar);
}

/** Synthesize a single laptop/mechanical keystroke tap grain. */
function synthesizeKeyGrain(
  style: "soft" | "mechanical",
  deep: boolean,
  volume: number,
  pitchVar: number,
  ampVar: number,
  rng: () => number,
): Float32Array {
  const mech = style === "mechanical";
  const depth = deep ? 0.72 : 1;
  const duration = (mech ? 0.016 : 0.014) + (deep ? 0.003 : 0);
  const len = Math.max(1, Math.round(duration * SFX_SAMPLE_RATE));
  const out = new Float32Array(len);

  const bp = makeBandPass(mech ? 1600 : 1000, mech ? 4800 : 2600, SFX_SAMPLE_RATE);
  const bodyFreq = (mech ? 1320 : 980) * depth * pitchVar;
  const subFreq = (mech ? 290 : 220) * depth * pitchVar;
  const bodyTau = (mech ? 0.0026 : 0.0028) * (deep ? 1.2 : 1);
  const subTau = (mech ? 0.004 : 0.0042) * (deep ? 1.25 : 1);
  const noiseTau = mech ? 0.0011 : 0.0009;
  const noiseGain = mech ? 0.65 : 0.35;
  const subGain = deep ? 0.6 : 0.45;
  const sweepAmt = mech ? 0.38 : 0.28;
  const tickDelay = 0.0018;

  let bodyPhase = 0;
  let subPhase = 0;
  const dt = 1 / SFX_SAMPLE_RATE;

  for (let i = 0; i < len; i++) {
    const t = i * dt;
    const sweep = 1 + sweepAmt * Math.exp(-t / 0.0018);
    bodyPhase += 2 * Math.PI * bodyFreq * sweep * dt;
    subPhase += 2 * Math.PI * subFreq * dt;

    const rawNoise = bp(rng() * 2 - 1);
    let transient = rawNoise * Math.exp(-t / noiseTau) * noiseGain;
    // Subtle secondary actuation tick for mechanical switches.
    if (mech && t >= tickDelay) {
      transient += rawNoise * Math.exp(-(t - tickDelay) / 0.0006) * 0.28;
    }
    const body = Math.sin(bodyPhase) * Math.exp(-t / bodyTau);
    const sub = Math.sin(subPhase) * Math.exp(-t / subTau) * subGain;
    const env = grainEnvelope(t, duration, 0.0003, 0.0015);
    out[i] = (transient + body + sub) * env;
  }

  return normalizeGrain(out, Math.max(0, volume) * (deep ? 1.12 : 1) * ampVar);
}

/** Encode a mono float sample buffer (soft-limited via `tanh`) as a 48 kHz stereo 16-bit PCM WAV. */
function encodeStereoWav(samples: Float32Array, sampleRate: number): Buffer {
  const numFrames = samples.length;
  const dataBytes = numFrames * CHANNELS * BYTES_PER_SAMPLE;
  const buf = Buffer.allocUnsafe(WAV_HEADER_BYTES + dataBytes);

  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write("WAVE", 8, "ascii");
  buf.write("fmt ", 12, "ascii");
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(CHANNELS, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * CHANNELS * BYTES_PER_SAMPLE, 28); // byteRate
  buf.writeUInt16LE(CHANNELS * BYTES_PER_SAMPLE, 32); // blockAlign
  buf.writeUInt16LE(BYTES_PER_SAMPLE * 8, 34); // bitsPerSample
  buf.write("data", 36, "ascii");
  buf.writeUInt32LE(dataBytes, 40);

  let off = WAV_HEADER_BYTES;
  for (let i = 0; i < numFrames; i++) {
    // Soft clip with tanh so overlapping bursts stay strictly within [-1, 1] without harsh clipping.
    const s = Math.max(-1, Math.min(1, Math.tanh(samples[i])));
    const pcm = Math.round(s * 32_767);
    buf.writeInt16LE(pcm, off);
    buf.writeInt16LE(pcm, off + 2);
    off += 4;
  }
  return buf;
}

/**
 * Synthesize a 48 kHz stereo 16-bit PCM WAV containing all `sfxEvents` placed at their exact
 * output timestamps. Pure in-memory, deterministic, zero external assets or dependencies.
 */
export function synthesizeSfxWav(
  sfxEvents: readonly SfxEvent[],
  durationMs: number,
  options: SfxOptions,
): Buffer {
  const numFrames = Math.max(1, Math.round((Math.max(0, durationMs) / 1000) * SFX_SAMPLE_RATE));
  const mix = new Float32Array(numFrames);

  for (let i = 0; i < sfxEvents.length; i++) {
    const ev = sfxEvents[i];
    const start = Math.round((ev.at / 1000) * SFX_SAMPLE_RATE);
    if (start < 0 || start >= numFrames) continue;

    const rng = mulberry32(
      Math.imul(i + 1, 0x9e3779b1) + (ev.kind === "click" ? 0x13579bdf : 0x2468ace1),
    );
    const pitchVar = 1 + (rng() * 2 - 1) * 0.04;
    const ampVar = 1 + (rng() * 2 - 1) * 0.06;

    let grain: Float32Array | null = null;
    if (ev.kind === "click" && options.clicks && options.clicks.volume > 0) {
      grain = synthesizeClickGrain(
        options.clicks.style,
        options.clicks.volume,
        pitchVar,
        ampVar,
        rng,
      );
    } else if (ev.kind === "key" && options.keys && options.keys.volume > 0) {
      grain = synthesizeKeyGrain(
        options.keys.style,
        isDeepKey(ev.key),
        options.keys.volume,
        pitchVar,
        ampVar,
        rng,
      );
    }
    if (!grain) continue;

    const count = Math.min(grain.length, numFrames - start);
    for (let j = 0; j < count; j++) {
      mix[start + j] += grain[j];
    }
  }

  return encodeStereoWav(mix, SFX_SAMPLE_RATE);
}

/** Synthesize `sfxEvents` and write the resulting WAV file to `file`. */
export function writeSfxWav(
  file: string,
  sfxEvents: readonly SfxEvent[],
  durationMs: number,
  options: SfxOptions,
): string {
  writeFileSync(file, synthesizeSfxWav(sfxEvents, durationMs, options));
  return file;
}
