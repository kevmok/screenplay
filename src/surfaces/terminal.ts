import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import { Effect, Exit, Scope } from "effect";
import { StepError } from "../errors.js";
import { parseAsciicast } from "./asciicast.js";
import type { TerminalConfig } from "./config.js";
import type { Emit } from "../director/signals.js";
import { maskText } from "./secret-mask.js";
import { launch } from "./pty.js";
import { VTEmulator, type TerminalSnapshot } from "./vt-emulator.js";
import { mountTerminal, paintTerminal } from "./vt-page.js";

export interface SurfaceHost {
  page: Page;
  emit?: Emit;
  mask?: (text: string) => string;
  match?: RegExp;
  baseDir?: string;
  wait: (ms: number) => Promise<void>;
  step: (name: string) => Promise<void>;
}
export interface TerminalTypeOptions {
  delayMs?: number;
}
export interface TerminalWaitOptions {
  timeoutMs?: number;
}
export interface CastOptions {
  speed?: number;
  onMarker?: (name: string, atMs: number) => void;
}
const keys: Record<string, string> = {
  Enter: "\n",
  Backspace: "\x7f",
  Escape: "\x1b",
  Tab: "\t",
  Space: " ",
  ArrowUp: "\x1b[A",
  ArrowDown: "\x1b[B",
  ArrowRight: "\x1b[C",
  ArrowLeft: "\x1b[D",
  Home: "\x1b[H",
  End: "\x1b[F",
  Delete: "\x1b[3~",
};
const error = (message: string) => new StepError({ step: "terminal", message });

export class Terminal {
  private grid;
  private mounted = false;
  private scope?: Scope.Closeable;
  private input?: (data: string) => Effect.Effect<void, StepError>;
  private exit?: number;
  private failure?: StepError;
  private listeners = new Set<() => void>();
  private closed = false;
  private matched = false;
  private outputStart = 0;
  constructor(
    private host: SurfaceHost,
    private config: TerminalConfig,
    private viewport: { width: number; height: number },
  ) {
    this.grid = new VTEmulator(config, viewport);
    // Pin inherited secret values to those scanned, even if scenario code
    // changes the parent environment before starting a later command.
    this.config = structuredClone(config);
    for (const name of this.config.secrets?.env ?? []) {
      (this.config.env ??= {})[name] ??= process.env[name]!;
    }
    host.page?.once("close", () => void Effect.runPromise(this.close));
  }
  readonly close = Effect.suspend(() => {
    this.closed = true;
    this.hide();
    this.notify();
    return this.scope ? Scope.close(this.scope, Exit.void) : Effect.void;
  });
  hide() {
    this.mounted = false;
  }
  private notify() {
    for (const fn of this.listeners) fn();
  }
  private async show() {
    if (!this.host.page || this.closed)
      throw error("Terminal steps require an open Chromium page.");
    if (!this.mounted) {
      await mountTerminal(this.host.page, this.config.theme);
      this.mounted = true;
      await this.paint();
    }
  }
  private async paint() {
    const frame = this.snapshot();
    if (this.mounted) await paintTerminal(this.host.page, frame);
    this.notify();
  }
  snapshot(): TerminalSnapshot {
    if (this.failure) throw this.failure;
    return this.grid.snapshot(this.exit !== undefined);
  }
  private signal(name: string, detail?: number) {
    if (!this.host.emit) return;
    const { cells, cursor } = this.snapshot();
    const rect = cells[cursor.row][cursor.col].box;
    this.host.emit(name, { rect, detail });
  }
  private async start(command?: string) {
    if (this.scope) await Effect.runPromise(Scope.close(this.scope, Exit.void));
    if (this.closed) throw error("The terminal is closed.");
    this.exit = undefined;
    this.matched = false;
    if (this.host.match) {
      // Don't re-trigger a command on the previous command's output or its own prompt.
      const { scrollback, cursor } = this.snapshot();
      this.outputStart = scrollback.length + cursor.row;
    }
    this.scope = Scope.makeUnsafe();
    const config = {
      ...this.config,
      cwd: this.config.cwd && resolve(this.host.baseDir ?? "", this.config.cwd),
    };
    this.input = await Effect.runPromise(
      launch(
        config,
        command,
        async (chunk) => {
          this.grid.write(chunk);
          await this.paint();
          this.checkMatch();
        },
        async (code) => {
          this.exit = code;
          await this.paint();
          this.checkMatch();
          this.signal("terminal.exit", code);
        },
        (e) => {
          this.failure = e;
          this.notify();
        },
      ).pipe(Scope.provide(this.scope)),
    );
  }

  private checkMatch() {
    const pattern = this.host.match;
    if (pattern && !this.matched && this.matches(pattern, this.outputStart)) {
      this.matched = true;
      this.signal("terminal.match");
    }
  }
  private matches(pattern: string | RegExp, start = 0) {
    const s = this.snapshot();
    const text = [...s.scrollback, ...s.lines].slice(start).join("\n");
    return typeof pattern === "string"
      ? text.includes(pattern)
      : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, "")).test(text);
  }
  private async send(text: string) {
    await this.show();
    if (!this.input || this.exit !== undefined) await this.start();
    await Effect.runPromise(this.input!(text));
  }
  async type(text: string, { delayMs = 0 }: TerminalTypeOptions = {}) {
    if (delayMs > 0)
      for (const ch of text) {
        await this.send(ch);
        await this.host.wait(delayMs);
      }
    else await this.send(text);
    await this.host.step("terminal.type");
  }
  async key(key: string) {
    const data = /^(?:ctrl|control)\+[a-z]$/i.test(key)
      ? String.fromCharCode(key.toUpperCase().charCodeAt(key.length - 1) - 64)
      : Object.hasOwn(keys, key)
        ? keys[key]
        : key.length === 1
          ? key
          : undefined;
    if (!data) throw error("Unknown terminal key. Use a character, Ctrl+letter or a named key.");
    await this.send(data);
    await this.host.step("terminal.key");
  }

  /** Start an independent shell command. Its PTY stays interactive until it exits. */
  async run(command: string, { delayMs = 0 }: TerminalTypeOptions = {}) {
    if (this.input && this.exit === undefined)
      throw error("A terminal process is still running. Wait for exit before starting another.");
    await this.show();
    this.exit = undefined;
    this.grid.write("$ ");
    if (delayMs > 0)
      for (const ch of command) {
        this.grid.write(ch);
        await this.paint();
        await this.host.wait(delayMs);
      }
    else this.grid.write(command);
    this.grid.write("\r\n");
    await this.paint();
    this.signal("terminal.run");
    await this.start(command);
    await this.host.step("terminal.run");
  }

  private until(match: () => boolean, { timeoutMs = 15000 }: TerminalWaitOptions) {
    return new Promise<void>((accept, reject) => {
      const finish = (e?: StepError) => {
        clearTimeout(timer);
        this.listeners.delete(check);
        if (e) reject(e);
        else accept();
      };
      const timer = setTimeout(
        () => finish(error("Timed out waiting for the terminal.")),
        timeoutMs,
      );
      const check = () => {
        if (this.failure) finish(this.failure);
        else if (this.closed) finish(error("The terminal closed while waiting."));
        else if (match()) finish();
        else if (this.exit !== undefined)
          finish(error("The terminal exited before the expected output appeared."));
      };
      this.listeners.add(check);
      check();
    });
  }

  async waitFor(pattern: string | RegExp, opts: TerminalWaitOptions = {}) {
    await this.until(() => this.matches(pattern), opts);
    if (!this.host.match || String(pattern) !== String(this.host.match))
      this.signal("terminal.match");
    await this.host.step("terminal.waitFor");
  }
  async waitForExit(opts: TerminalWaitOptions = {}) {
    await this.until(() => this.exit !== undefined, opts);
    await this.host.step("terminal.waitForExit");
    return this.exit!;
  }
  async playCast(path: string, { speed = 1, onMarker }: CastOptions = {}) {
    if (!Number.isFinite(speed) || speed <= 0) throw error("Cast speed must be a positive number.");
    if (this.input && this.exit === undefined)
      throw error("Wait for the terminal process to exit before playing a cast.");
    const cast = parseAsciicast(
      await Effect.runPromise(
        Effect.tryPromise({
          try: () => readFile(resolve(this.host.baseDir ?? "", path), "utf8"),
          catch: () => error("Cannot read the asciicast. Check the recording path."),
        }),
      ),
    );
    this.grid = new VTEmulator({ ...this.config, cols: cast.cols, rows: cast.rows }, this.viewport);
    this.exit = undefined;
    this.input = undefined;
    await this.show();
    await this.paint();
    const maskMarker = maskText(this.config);
    let last = 0;
    for (const event of cast.events) {
      if (event.at > last) await this.host.wait((event.at - last) / speed);
      last = event.at;
      switch (event.type) {
        case "i":
          continue;
        case "m": {
          onMarker?.(maskMarker(event.data), event.at);
          continue;
        }
        case "r":
          this.grid.resize(event.cols, event.rows);
          break;
        case "o":
          this.grid.write(event.data);
          break;
        case "x":
          this.exit = event.code;
          break;
      }
      await this.paint();
    }
    this.exit ??= 0;
    await this.paint();
    this.signal("terminal.exit", this.exit);
    await this.host.step("terminal.playCast");
  }
}
