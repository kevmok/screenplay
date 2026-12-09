/**
 * Electron's fuses: switches baked into the binary at package time. screenplay needs one,
 * `EnableNodeCliInspectArguments`, on: the hook that keeps an app's windows off screen goes in
 * through `--inspect-brk`, before any of the app's code runs.
 *
 * The fuse wire is a sentinel string, then a version byte, a length byte, and one byte per fuse:
 * `0x31` on, `0x30` off, `r` removed. A binary can hold several wires (a universal macOS build has
 * one per architecture), and is hundreds of MB, so it is read in chunks.
 */
import { createReadStream } from "node:fs";
import { Effect } from "effect";
import { BrowserError, messageOf } from "../errors.js";

export const FUSE_SENTINEL = "dL7pKGdnNz796PbbjQWNKmHXBZaB9tsX";
const SENTINEL = Buffer.from(FUSE_SENTINEL, "latin1");

/** The fuses in wire order, as `@electron/fuses` names them. A wire may be longer: the rest are listed by number. */
export const FUSE_NAMES = [
  "RunAsNode",
  "EnableCookieEncryption",
  "EnableNodeOptionsEnvironmentVariable",
  "EnableNodeCliInspectArguments",
  "EnableEmbeddedAsarIntegrityValidation",
  "OnlyLoadAppFromAsar",
  "LoadBrowserProcessSpecificV8Snapshot",
  "GrantFileProtocolExtraPrivileges",
] as const;

/** Where `EnableNodeCliInspectArguments` sits in the wire. */
export const INSPECT_FUSE = 3;

export type FuseState = "on" | "off" | "removed" | "unknown";

/** One fuse wire found in a file. */
export interface FuseWire {
  /** Byte offset of the sentinel in the file. */
  offset: number;
  version: number;
  fuses: FuseState[];
}

const stateOf = (byte: number): FuseState =>
  byte === 0x31 ? "on" : byte === 0x30 ? "off" : byte === 0x72 ? "removed" : "unknown";

/**
 * Finds fuse wires in bytes pushed in order, however the chunks split them. It keeps only the bytes
 * a wire still being read needs, and the tail that could start a sentinel.
 */
export class FuseScanner {
  private carry: Buffer = Buffer.alloc(0);
  /** The file offset of `carry[0]`. */
  private base = 0;
  readonly wires: FuseWire[] = [];

  push(chunk: Buffer) {
    const buf = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    // What a sentinel cut off at the end could start with.
    const tail = () => Math.max(0, buf.length - (SENTINEL.length - 1));
    let from = 0;
    let keep = tail();
    for (;;) {
      const at = buf.indexOf(SENTINEL, from);
      if (at < 0) break;
      const head = at + SENTINEL.length;
      // The wire is not all here yet: keep it whole for the next chunk.
      if (buf.length < head + 2 || buf.length < head + 2 + buf[head + 1]) {
        keep = at;
        break;
      }
      const length = buf[head + 1];
      const fuses: FuseState[] = [];
      for (let i = 0; i < length; i++) fuses.push(stateOf(buf[head + 2 + i]));
      this.wires.push({ offset: this.base + at, version: buf[head], fuses });
      from = head + 2 + length;
      keep = Math.max(from, tail());
    }
    // A copy, so the chunk it came from is not held for the sake of a few bytes.
    this.carry = Buffer.from(buf.subarray(keep));
    this.base += keep;
  }
}

/** What a binary's fuses say, for `doctor` and the check before a launch. */
export interface FuseReport {
  /** The file the wire was read from. */
  file: string;
  /** How many wires it holds. */
  wires: number;
  /** Each fuse by name, as the first wire has it. */
  fuses: Record<string, FuseState>;
  /**
   * `EnableNodeCliInspectArguments`, from every wire: `on` only when each has it on. `none` when the
   * binary has no wire at all, which an Electron from before fuses doesn't, and then it is on.
   */
  inspect: FuseState | "none";
}

/** The fuses as a report: a fuse that differs between wires counts as its most restrictive state. */
export function fuseReport(file: string, wires: ReadonlyArray<FuseWire>): FuseReport {
  const fuses: Record<string, FuseState> = {};
  wires[0]?.fuses.forEach((state, i) => {
    fuses[FUSE_NAMES[i] ?? `fuse${i}`] = state;
  });
  const inspect: FuseReport["inspect"] = !wires.length
    ? "none"
    : wires.every((w) => w.fuses[INSPECT_FUSE] === "on")
      ? "on"
      : (wires.map((w) => w.fuses[INSPECT_FUSE] ?? "unknown").find((s) => s !== "on") ?? "unknown");
  return { file, wires: wires.length, fuses, inspect };
}

/** Read every fuse wire in `file`, 4 MB at a time. */
export const readFuses = Effect.fn("Electron.readFuses")(function* (file: string) {
  const scanner = new FuseScanner();
  yield* Effect.tryPromise({
    try: async () => {
      for await (const chunk of createReadStream(file, { highWaterMark: 4 << 20 }))
        scanner.push(chunk as Buffer);
    },
    catch: (cause) =>
      new BrowserError({
        message: `Could not read the Electron fuses in ${file}: ${messageOf(cause)}`,
        cause,
      }),
  });
  return fuseReport(file, scanner.wires);
});
