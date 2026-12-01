import type { CDPSession, Page } from "playwright";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CaptureConfig, FrameIndexEntry } from "../types.js";
import { sendCommand, type SessionInfo } from "./session-store.js";

/** What a take needs from its frame source: a local screencast, or one the session daemon runs. */
export interface Capture {
  readonly frameSize: { width: number; height: number } | null;
  start(): Promise<void>;
  now(): number;
  setWriting(on: boolean): void;
  written(): FrameIndexEntry[] | Promise<FrameIndexEntry[]>;
  stop(): Promise<FrameIndexEntry[]>;
}

/**
 * Captures frames from a page using the DevTools screencast. Frames only arrive when
 * the page repaints, each tagged with a wall-clock timestamp, so the compositor can
 * reconstruct a constant frame rate without the runner having to hit a deadline.
 */
export class FrameCapture implements Capture {
  private cdp!: CDPSession;
  private frames: FrameIndexEntry[] = [];
  private index = 0;
  private origin = 0;
  private active = false;
  private writing = true;
  /** The newest frame that arrived while not writing: what is on screen when writing resumes. */
  private held: { data: string; t: number } | null = null;
  private pending: Promise<void>[] = [];
  frameSize: { width: number; height: number } | null = null;

  constructor(
    private page: Page,
    private dir: string,
    private cfg: CaptureConfig,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  /** Wall-clock ms of capture origin. Event timestamps are relative to this. */
  get originTime() {
    return this.origin;
  }

  now() {
    return Date.now() - this.origin;
  }

  async start() {
    if (this.active) return;
    this.origin = Date.now();
    this.cdp = await this.page.context().newCDPSession(this.page);
    this.cdp.on("Page.screencastFrame", (ev) => this.onFrame(ev));
    await this.cdp.send("Page.startScreencast", {
      format: this.cfg.format,
      quality: this.cfg.format === "jpeg" ? this.cfg.quality : undefined,
      everyNthFrame: 1,
    });
    this.active = true;
  }

  /** Skip writing frames to disk (used while recording is paused). */
  setWriting(on: boolean) {
    // A page that changed while paused may not repaint again for a while, so write the frame
    // on screen now rather than leave the last one from before the pause in its place.
    if (on && !this.writing && this.held) this.write(this.held.data, this.held.t);
    this.held = null;
    this.writing = on;
  }

  private onFrame(ev: { data: string; metadata: { timestamp?: number; deviceWidth: number; deviceHeight: number }; sessionId: number }) {
    const t = (ev.metadata.timestamp ?? Date.now() / 1000) * 1000 - this.origin;
    // Ack immediately so Chrome keeps producing frames.
    this.cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId }).catch(() => {});
    if (this.writing) this.write(ev.data, t);
    else this.held = { data: ev.data, t };
  }

  private write(data: string, t: number) {
    const buf = Buffer.from(data, "base64");
    if (!this.frameSize) this.frameSize = readImageSize(buf, this.cfg.format);
    const file = `f${String(this.index++).padStart(6, "0")}.${this.cfg.format === "jpeg" ? "jpg" : "png"}`;
    this.frames.push({ t: Math.round(t), file });
    // Write synchronously in order; frames are a few hundred KB so this is cheap relative to the paint.
    writeFileSync(join(this.dir, file), buf);
  }

  /** Frames written so far, in time order, without stopping the screencast. */
  written(): FrameIndexEntry[] {
    return [...this.frames].sort((a, b) => a.t - b.t);
  }

  async stop(): Promise<FrameIndexEntry[]> {
    if (!this.active) return this.frames;
    this.active = false;
    await this.cdp.send("Page.stopScreencast").catch(() => {});
    await Promise.all(this.pending);
    await this.cdp.detach().catch(() => {});
    return this.frames.sort((a, b) => a.t - b.t);
  }
}

function readImageSize(buf: Buffer, format: "jpeg" | "png"): { width: number; height: number } {
  if (format === "png") {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // JPEG: walk markers until SOF0/SOF2
  let i = 2;
  while (i < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    const len = buf.readUInt16BE(i + 2);
    i += 2 + len;
  }
  throw new Error("Could not read JPEG size");
}

/**
 * The screencast of a tab in the session's browser, run by the session daemon. Its pipe to
 * Chromium carries a 4K frame every 16ms; the WebSocket a second client attaches over does not
 * keep up, and drops a 2x scroll to under 50 fps. The daemon writes the frames to `dir` and the
 * take reads them from there, on the same clock (both are Date.now() on this machine).
 */
export class SessionCapture implements Capture {
  private id = "";
  private origin = 0;
  frameSize: { width: number; height: number } | null = null;

  constructor(
    private info: SessionInfo,
    private page: Page,
    private dir: string,
    private cfg: CaptureConfig,
  ) {
    mkdirSync(dir, { recursive: true });
  }

  private async send(body: Record<string, unknown>): Promise<any> {
    const reply = (await sendCommand(this.info, "/capture", body)) as any;
    if (!reply.ok) throw new Error(`Session capture failed: ${(reply.lines ?? []).join(" ")}`);
    return reply;
  }

  async start() {
    const cdp = await this.page.context().newCDPSession(this.page);
    const { targetInfo } = await cdp.send("Target.getTargetInfo");
    await cdp.detach().catch(() => {});
    const r = await this.send({ action: "start", target: targetInfo.targetId, dir: this.dir, cfg: this.cfg });
    this.id = r.id;
    this.origin = r.origin;
  }

  now() {
    return Date.now() - this.origin;
  }

  /**
   * Every frame is written; the take trims to its recording segments when it saves, keeping the
   * frame on screen as each one starts. Skipping the paused ones only saved disk writes.
   */
  setWriting() {}

  async written(): Promise<FrameIndexEntry[]> {
    return (await this.send({ action: "written", id: this.id })).frames;
  }

  async stop(): Promise<FrameIndexEntry[]> {
    const r = await this.send({ action: "stop", id: this.id });
    this.frameSize = r.frameSize;
    return r.frames;
  }
}
