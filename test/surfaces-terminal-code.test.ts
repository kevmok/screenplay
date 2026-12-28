import assert from "node:assert/strict";
import { test } from "vitest";
import { decodeUserConfigSync } from "../src/schema/config.js";
import { VTEmulator } from "../src/surfaces/vt-emulator.js";
import { parseAsciicast } from "../src/surfaces/asciicast.js";
import { codeHtml, highlight } from "../src/surfaces/code-diff.js";
import { StepError } from "../src/errors.js";

test("terminal settings round trip through user config and reject impossible geometry", () => {
  const terminal = {
    cols: 81,
    rows: 12,
    env: { API: "test-value" },
    secrets: { env: ["API"], literals: { foo: "word" }, regex: { pin: "PIN=\\d+" } },
  };
  assert.deepEqual(decodeUserConfigSync({ terminal }), { terminal });
  for (const secrets of [{ literal: { id: "value" } }, { literals: { "bad name": "value" } }])
    assert.throws(() => decodeUserConfigSync({ terminal: { secrets } }));
  for (const cols of [0, -1, 3.14, 999999])
    assert.throws(() => decodeUserConfigSync({ terminal: { cols } }));
});

test("direct scenarios cannot silently discard an unknown masking rule", () => {
  const secrets = { env: [], literal: { key: "private" } };
  assert.throws(() => new VTEmulator({ secrets }), StepError);
});

test("VT keeps split CSI and OSC state and exposes exact CSS cell boxes", () => {
  const vt = new VTEmulator({ rows: 3, cols: 10, fontSize: 20 }, { width: 400, height: 300 });
  vt.write("\x1b]0;untrusted title\x1b");
  vt.write("\\\x1b[1;3;4;38;2;1;");
  vt.write("23;255;48;5;196mA\x1b[0mB\x1b[38;5;235mC");
  const { cells, lines, cursor } = vt.snapshot();
  assert.equal(lines[0], "ABC");
  const [a, b, c] = cells[0];
  assert.equal(a.fg, "rgb(1, 23, 255)");
  assert.equal(a.bg, "rgb(255, 0, 0)");
  assert.ok(a.bold && a.italic && a.underline);
  assert.equal(b.fg, undefined);
  assert.equal(b.bold, undefined);
  assert.equal(c.fg, "rgb(38, 38, 38)");
  assert.equal(cursor.col, 3);
  assert.equal(a.box.x, 138);
  assert.equal(b.box.x, a.box.x + a.box.width);
  assert.equal(cells[1][0].box.y, a.box.y + a.box.height);
  assert.equal(cells[2].length, 10);
});

test("cursor addressing, save/restore, erase, scrollback and alternate buffer are independent", () => {
  const vt = new VTEmulator({ rows: 2, cols: 8 });
  vt.write("one\r\ntwo\r\nthree\x1b[2D\x1b[K!");
  assert.deepEqual(vt.snapshot().scrollback, ["one"]);
  assert.deepEqual(vt.snapshot().lines, ["two", "thr!"]);
  vt.write("\x1b[s\x1b[1;2HX\x1b[u?\x1b[?1049h\x1b[?25ltemp");
  const alternate = vt.snapshot();
  assert.ok(alternate.alternate);
  assert.equal(alternate.cursor.visible, false);
  assert.deepEqual(alternate.lines, ["temp", ""]);
  assert.deepEqual(alternate.scrollback, []);
  vt.write("\x1b[?1049l\x1b[?25h");
  assert.deepEqual(vt.snapshot().lines, ["tXo", "thr!?"]);
  vt.write("\x1b[2K\x1b[1A\x1b[1G\x1b[1K");
  assert.deepEqual(vt.snapshot().lines, [" Xo", ""]);
  vt.resize(4, 3);
  assert.deepEqual(vt.snapshot().lines, [" Xo", "", ""]);
});

test("masking covers ANSI-split, chunked and soft-wrapped env values before every frame", () => {
  const vt = new VTEmulator({
    cols: 8,
    rows: 2,
    env: { TOKEN: "abcd12345678" },
    secrets: { env: ["TOKEN"] },
  });
  vt.write("ok abcd");
  assert.ok(!JSON.stringify(vt.snapshot()).includes("abcd"));
  assert.equal(vt.snapshot().lines[0], "ok [secret:TOKEN]");
  vt.write("\x1b[31m1234\x1b[0m5678");
  const shot = vt.snapshot();
  assert.deepEqual(shot.lines, ["ok [secret:TOKEN]", ""]);
  assert.equal(shot.cells[0][3].span, 5);
  assert.deepEqual(
    shot.cells[1].slice(0, 7).map((c) => c.text),
    Array(7).fill(""),
  );
  vt.write("\r\nnext");
  assert.deepEqual(vt.snapshot().scrollback, ["ok [secret:TOKEN]"]);
  assert.equal(vt.snapshot().lines[1], "next");
});

test("merges overlapping matches, masks repeated secrets and protects overwritten cells", () => {
  const vt = new VTEmulator({ secrets: { literals: { first: "abcde", last: "defgh" } } });
  vt.write("abcdefgh abcdefgh\r\n");
  assert.equal(vt.snapshot().lines[0], "[secret:first] [secret:first]");
  vt.write("\x1b[1;1H!");
  assert.equal(vt.snapshot().lines[0], "![secret:first] [secret:first]");
});
test("custom regex stays closed on partial output and builtin detectors run on VT text", () => {
  const vt = new VTEmulator({ secrets: { regex: { pin: "PIN=\\d{6}" } } });
  vt.write("PIN=12");
  assert.equal(vt.snapshot().lines[0], "[secret:pending]");
  vt.write("3\x1b[3m456\r\nghp_abcd1234 eyJabcde.abcd.abcd cus_abcdefgh");
  assert.deepEqual(vt.snapshot(true).lines.slice(0, 2), [
    "[secret:pin]",
    "[secret:apiKey] [secret:jwt] [secret:stripe]",
  ]);
});
test("invalid rules fail closed without including the offending input", () => {
  for (const secrets of [
    { env: ["MISSING_SCREENPLAY_2A"] },
    { literals: { id: "" } },
    { regex: { id: "[private" } },
    { regex: { id: "a*" } },
  ]) {
    assert.throws(
      () => new VTEmulator({ secrets }),
      (e) => e instanceof StepError && !e.message.includes("private"),
    );
  }
});
test("asciicast converts absolute v2 and relative v3 times, preserving markers, size and status", () => {
  for (const version of [2, 3]) {
    const header =
      version === 2
        ? { version, width: 80, height: 24 }
        : { version, term: { cols: 80, rows: 24, type: "xterm" } };
    const events = [
      [0.1, "o", "hi"],
      [0.2, "i", "unused"],
      [0.3, "m", "intro"],
      [0.4, "r", "120x34"],
      [0.5, "x", "17"],
    ];
    const result = parseAsciicast([header, ...events].map((v) => JSON.stringify(v)).join("\r\n"));
    assert.equal(result.cols, 80);
    assert.deepEqual(
      result.events.map((e) => e.at),
      version === 2 ? [100, 200, 300, 400, 500] : [100, 300, 600, 1000, 1500],
    );
    assert.deepEqual(result.events[2], { type: "m", at: version === 2 ? 300 : 600, data: "intro" });
    assert.deepEqual(result.events[3], {
      type: "r",
      at: version === 2 ? 400 : 1000,
      cols: 120,
      rows: 34,
    });
    assert.equal(result.events[4].type, "x");
    assert.deepEqual(result.events[4], { type: "x", at: version === 2 ? 500 : 1500, code: 17 });
  }
});
test("malformed casts fail without quoting potentially sensitive input", () => {
  const header = '{"version":2,"width":80,"height":24}\n';
  for (const line of [
    "broken private",
    '[0,"o",null]',
    '[1,"r","999999x0"]',
    '[-1,"o","private"]',
    '[1,"i",""]\n[0,"o",""]',
  ]) {
    assert.throws(
      () => parseAsciicast(header + line),
      (e) => e instanceof StepError && !e.message.includes("private"),
    );
  }
  assert.throws(() => parseAsciicast('{"version":3}'), StepError);
});

test("tokenizes source languages, escapes HTML and emphasizes words and unified diff lines", () => {
  for (const [lang, source, kind] of [
    ["ts", "const a = 1", "keyword"],
    ["js", "run(2)", "call"],
    ["rust", "fn main()", "keyword"],
    ["blood", "effect Test", "keyword"],
    ["python", "# secret", "comment"],
    ["json", '"ok":true', "property"],
    ["bash", "echo $HOME", "type"],
    ["html", "<article>", "tag"],
    ["css", "color: #fff", "number"],
  ])
    assert.ok(highlight(source, lang).includes(`class="${kind}"`), lang);
  const { html, count } = codeHtml({
    title: "<img>",
    diff: "--- a/source.ts\n+++ b/source.ts\n@@ -1 +1 @@\n-old\n+const next = '<script>';\n",
    highlightLines: [5],
    highlightWords: ["next"],
    reveal: true,
    theme: "light",
  });
  assert.equal(count, 5);
  assert.ok(html.includes("added focus"));
  assert.ok(html.includes("line removed"));
  assert.ok(html.includes("<mark>next</mark>"));
  assert.ok(html.includes("&lt;script&gt;") && !html.includes("<script>"));
  assert.ok(html.includes("&lt;img&gt;"));
  assert.ok(html.includes("visibility:hidden"));
});
