// A stand-in for a local text-to-speech command, such as Piper: `fake-tts.mjs <log> <out> [words…]`.
// It writes a WAV of a 440 Hz tone to <out>, 50 ms for each character of the line, and appends the
// arguments and stdin it got to <log> as a JSON line. With no words, the line is its stdin.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const [log, out, ...words] = process.argv.slice(2);
const stdin = readFileSync(0, "utf8");
appendFileSync(log, JSON.stringify({ argv: process.argv.slice(2), stdin }) + "\n");
const text = words.length ? words.join(" ") : stdin;

const rate = 16000;
const samples = Math.round((text.length * 50 * rate) / 1000);
const wav = Buffer.alloc(44 + samples * 2);
wav.write("RIFF", 0);
wav.writeUInt32LE(36 + samples * 2, 4);
wav.write("WAVEfmt ", 8);
wav.writeUInt32LE(16, 16);
wav.writeUInt16LE(1, 20);
wav.writeUInt16LE(1, 22);
wav.writeUInt32LE(rate, 24);
wav.writeUInt32LE(rate * 2, 28);
wav.writeUInt16LE(2, 32);
wav.writeUInt16LE(16, 34);
wav.write("data", 36);
wav.writeUInt32LE(samples * 2, 40);
for (let i = 0; i < samples; i++)
  wav.writeInt16LE(Math.round(Math.sin((2 * Math.PI * 440 * i) / rate) * 0.3 * 32767), 44 + i * 2);
writeFileSync(out, wav);
