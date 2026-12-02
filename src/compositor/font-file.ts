/**
 * Reads which characters a font file has, from its character map, so a theme's font is checked
 * against the take's text before a frame is drawn. Skia draws a missing character from the next
 * font in the list without a word, so drawing is no test of it.
 */
import { brotliDecompressSync, inflateSync } from "node:zlib";

/** The characters a font file maps to a glyph. */
export interface CharacterMap {
  has(codePoint: number): boolean;
}

/** The font's character map, or why the file is not a font this can read. */
export function readCharacterMap(data: Buffer): CharacterMap | { error: string } {
  try {
    const cmap = findCmap(data);
    return cmap ? parseCmap(cmap) : { error: "it has no character map" };
  } catch (e) {
    return {
      error: e instanceof RangeError ? "it ends early" : e instanceof Error ? e.message : String(e),
    };
  }
}

const tag = (b: Buffer, at: number) => b.toString("latin1", at, at + 4);

/** The raw `cmap` table of an sfnt, WOFF or WOFF2 file, or of the first font of a collection. */
function findCmap(b: Buffer): Buffer | null {
  const sig = tag(b, 0);
  if (sig === "wOFF") return woffTable(b, "cmap");
  if (sig === "wOF2") return woff2Table(b, "cmap");
  if (sig === "ttcf") return sfntTable(b, b.readUInt32BE(12), "cmap");
  if (sig === "\0\x01\0\0" || sig === "OTTO" || sig === "true") return sfntTable(b, 0, "cmap");
  throw new Error("it is not a TrueType, OpenType, WOFF or WOFF2 font");
}

function sfntTable(b: Buffer, at: number, want: string): Buffer | null {
  const n = b.readUInt16BE(at + 4);
  for (let i = 0; i < n; i++) {
    const rec = at + 12 + i * 16;
    if (tag(b, rec) !== want) continue;
    const offset = b.readUInt32BE(rec + 8),
      length = b.readUInt32BE(rec + 12);
    return b.subarray(offset, offset + length);
  }
  return null;
}

function woffTable(b: Buffer, want: string): Buffer | null {
  const n = b.readUInt16BE(12);
  for (let i = 0; i < n; i++) {
    const rec = 44 + i * 20;
    if (tag(b, rec) !== want) continue;
    const offset = b.readUInt32BE(rec + 4),
      compressed = b.readUInt32BE(rec + 8),
      length = b.readUInt32BE(rec + 12);
    const raw = b.subarray(offset, offset + compressed);
    return compressed < length ? inflateSync(raw) : raw;
  }
  return null;
}

/**
 * WOFF2 keeps every table in one Brotli stream, in the order of its directory. A table is
 * found by adding up the lengths before it: a transformed table's stored length is its
 * transformed one. `cmap` is never transformed.
 */
function woff2Table(b: Buffer, want: string): Buffer | null {
  const n = b.readUInt16BE(12);
  const compressedSize = b.readUInt32BE(20);
  let at = 48;
  const base128 = () => {
    let v = 0;
    for (let i = 0; i < 5; i++) {
      const byte = b.readUInt8(at++);
      v = v * 128 + (byte & 0x7f);
      if (!(byte & 0x80)) return v;
    }
    throw new Error("its WOFF2 table directory is damaged");
  };
  // The tags the format numbers, as far as the ones that change how a length is read.
  const known = [
    "cmap",
    "head",
    "hhea",
    "hmtx",
    "maxp",
    "name",
    "OS/2",
    "post",
    "cvt ",
    "fpgm",
    "glyf",
    "loca",
  ];
  let start = 0,
    found: { start: number; length: number } | null = null;
  for (let i = 0; i < n; i++) {
    const flags = b.readUInt8(at++);
    const index = flags & 0x3f;
    let name = known[index] ?? `#${index}`;
    if (index === 0x3f) {
      name = tag(b, at);
      at += 4;
    }
    let length = base128();
    const version = flags >> 6;
    // glyf and loca are transformed at version 0, every other table at any other version.
    const transformed = name === "glyf" || name === "loca" ? version === 0 : version !== 0;
    if (transformed) length = base128();
    if (name === want && !found) found = { start, length };
    start += length;
  }
  if (tag(b, 4) === "ttcf")
    throw new Error(
      "it is a WOFF2 collection, which is not read: use the font's own .woff2 or .ttf",
    );
  if (!found) return null;
  const tables = brotliDecompressSync(b.subarray(at, at + compressedSize));
  return tables.subarray(found.start, found.start + found.length);
}

/** A Unicode subtable of the map: format 12 for every plane, else format 4 for the first. */
function parseCmap(t: Buffer): CharacterMap | { error: string } {
  const n = t.readUInt16BE(2);
  const subtables: { platform: number; encoding: number; at: number; format: number }[] = [];
  for (let i = 0; i < n; i++) {
    const rec = 4 + i * 8;
    const at = t.readUInt32BE(rec + 4);
    subtables.push({
      platform: t.readUInt16BE(rec),
      encoding: t.readUInt16BE(rec + 2),
      at,
      format: t.readUInt16BE(at),
    });
  }
  const unicode = (s: (typeof subtables)[number]) =>
    s.platform === 0 || (s.platform === 3 && (s.encoding === 1 || s.encoding === 10));
  const full = subtables.find((s) => unicode(s) && s.format === 12);
  if (full) return format12(t, full.at);
  const bmp = subtables.find((s) => unicode(s) && s.format === 4);
  if (bmp) return format4(t, bmp.at);
  return { error: "its character map has no Unicode table" };
}

function format12(t: Buffer, at: number): CharacterMap {
  const groups = t.readUInt32BE(at + 12);
  const ranges: [number, number, number][] = [];
  for (let i = 0; i < groups; i++) {
    const g = at + 16 + i * 12;
    ranges.push([t.readUInt32BE(g), t.readUInt32BE(g + 4), t.readUInt32BE(g + 8)]);
  }
  return {
    has: (c) =>
      ranges.some(([from, to, glyph]) => c >= from && c <= to && glyph + (c - from) !== 0),
  };
}

function format4(t: Buffer, at: number): CharacterMap {
  const segs = t.readUInt16BE(at + 6) / 2;
  const ends = at + 14,
    starts = ends + segs * 2 + 2,
    deltas = starts + segs * 2,
    offsets = deltas + segs * 2;
  return {
    has: (c) => {
      if (c > 0xffff) return false;
      for (let i = 0; i < segs; i++) {
        if (c > t.readUInt16BE(ends + i * 2)) continue;
        const from = t.readUInt16BE(starts + i * 2);
        if (c < from) return false;
        const delta = t.readUInt16BE(deltas + i * 2),
          offset = t.readUInt16BE(offsets + i * 2);
        if (!offset) return ((c + delta) & 0xffff) !== 0;
        const glyph = t.readUInt16BE(offsets + i * 2 + offset + (c - from) * 2);
        return glyph !== 0 && ((glyph + delta) & 0xffff) !== 0;
      }
      return false;
    },
  };
}
