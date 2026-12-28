# Recording terminals, code and diffs

These steps use the session's Chromium page, viewport and video clock. Switching to a terminal or code view replaces the current document. Use `s.goto()` to return to a web app.

```ts
import { defineScenario } from "screenplay-video";

export default defineScenario(
  {
    terminal: {
      cols: 80,
      rows: 24,
      env: { DEMO_KEY: "example-only" },
      secrets: { env: ["DEMO_KEY"], literals: { project: "private-project" } },
    },
  },
  async (s) => {
    await s.startRecording();
    await s.terminal.run('printf "%s\\n" "$DEMO_KEY"', { delayMs: 35 });
    await s.terminal.waitFor("[secret:DEMO_KEY]");
    const status = await s.terminal.waitForExit();
    if (status !== 0) throw new Error("Demo command failed");
    await s.wait(800);
    await s.code({
      title: "queue.ts",
      lang: "ts",
      diff: "@@ -1 +1 @@\n-const size = 1;\n+const size = 4;",
      highlightLines: [3],
      highlightWords: ["size"],
      reveal: 120,
    });
    await s.wait(1200);
  },
);
```

## Terminal

- `run(command, { delayMs })` starts one command in a fresh shell and returns while it runs. Wait for exit before the next command. A nonzero status is returned by `waitForExit()`. Use `type(text, { delayMs })` and `key("Enter")` for an interactive shell that keeps its working directory, or to answer a running program. Both typing delays default to zero. Named keys include arrows, Escape, Tab, Backspace and Ctrl+letter.
- `waitFor(stringOrRegExp)` searches the masked screen and scrollback, including command echo. Both waits accept `{ timeoutMs }` and default to 15 seconds of wall time.
- `snapshot()` returns masked `lines`, `scrollback`, cursor and a zero-based `cells[row][column]` grid. Each cell has a `box` in viewport CSS pixels. A token occupies its first cell with a `span` and box covering the masked columns on that row. Its continuation cells have empty text.
- The default executable is `/bin/sh` on Unix and the command processor on Windows. Set `shell` to an executable, `cwd` to a directory relative to the scenario file, and `env` to override inherited variables. macOS and Linux use Python 3's standard-library PTY. Windows and hosts without Python use pipes, so programs may omit prompts or colors. The emulator uses one cell per Unicode code point. Complex graphemes and double-width characters may differ from a desktop terminal.
- `playCast(path, { speed: 2, onMarker })` replays a v2 or v3 asciicast at twice normal speed. Paths resolve relative to the scenario. Marker callbacks receive a label and original time in milliseconds. Input events are never executed. Playback returns at EOF. A cast with no exit event defaults to status 0.

## Masking

Use `secrets.env` for the names of variables to hide, `secrets.literals` for named values and `secrets.regex` for named JavaScript regex sources, for example `{ pin: "PIN=\\d{6}" }`. Rules operate on logical lines after escape processing, including soft wraps. Patterns that cross explicit newlines are unsupported. With regex rules, incomplete lines are hidden until a newline or exit. For interactive prompts, prefer named literals or environment variables. The built-in API key, JWT and Stripe detectors are always active.

Only masked cells reach Chromium. Terminal config and command arguments are omitted from take metadata. The shell still receives the original input. Use environment references instead of embedding credentials in command arguments, which can appear in a process listing. The original cast, files written by commands and source text passed to `s.code()` remain the author's responsibility.

## Code

Provide `file` (relative to the scenario), `code` or a unified `diff`. The filename supplies the default title and language. Set `lang` to override inference, including for syntax inside diff hunks. The built-in tokenizer handles common syntax in TypeScript, JavaScript, Rust, Blood, Python, JSON, Bash, HTML and CSS. Both surfaces support `theme: "light"` or `"dark"`. Terminal `fontSize` is capped to fit the viewport.

`highlightLines` and `scrollToLine` count displayed lines starting at 1, including diff headers. `highlightWords` matches exact tokens. Set `reveal` to `true` for 90 ms per line or supply a delay in milliseconds. A requested scroll runs after the reveal.
