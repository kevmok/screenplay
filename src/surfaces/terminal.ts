import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import type { Page } from "playwright";
import { Effect, Exit, Scope } from "effect";
import { StepError } from "../errors.js";
import { parseAsciicast } from "./asciicast.js";
import type { TerminalConfig } from "./config.js";
import { secretMask } from "./secret-mask.js";
import { launch } from "./pty.js";
import { VTEmulator, type TerminalSnapshot } from "./vt-emulator.js";
import { mountTerminal, paintTerminal } from "./vt-page.js";

export interface SurfaceHost {
  page: Page;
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
  private async start(command?: string) {
    if (this.scope) await Effect.runPromise(Scope.close(this.scope, Exit.void));
    if (this.closed) throw error("The terminal is closed.");
    this.exit = undefined;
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
        },
        async (code) => {
          this.exit = code;
          await this.paint();
        },
        (e) => {
          this.failure = e;
          this.notify();
        },
      ).pipe(Scope.provide(this.scope)),
    );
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
    const re =
      typeof pattern === "string"
        ? undefined
        : new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ""));
    await this.until(() => {
      const s = this.snapshot();
      const text = [...s.scrollback, ...s.lines].join("\n");
      return typeof pattern === "string" ? text.includes(pattern) : re!.test(text);
    }, opts);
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
    const maskMarker = secretMask(this.config);
    let last = 0;
    for (const event of cast.events) {
      if (event.at > last) await this.host.wait((event.at - last) / speed);
      last = event.at;
      switch (event.type) {
        case "i":
          continue;
        case "m": {
          let name = event.data;
          for (const hit of maskMarker(name, false).reverse()) {
            name =
              name.slice(0, hit.index) +
              `[secret:${hit.id}]` +
              name.slice(hit.index + hit.value.length);
          }
          onMarker?.(name, event.at);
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
    await this.host.step("terminal.playCast");
  }
}
