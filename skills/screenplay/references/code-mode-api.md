# Code-mode API

What a rehearsal script can call: the body of `screenplay_run {code}` over MCP, or a file (or stdin) given to `npx screenplay run`. This is the interface `apiInterface()` in `src/code-mode/api.ts` prints, the same text the `screenplay_run` tool description shows. 0.3.0's takes no `{ role, name }` or `{ text }` target and refuses `caption(null)`: pass it an element from `s.find`, and clear a caption with `s.caption()`.

Read it when a script needs a method or option the skill does not show, or the CLI command for an MCP call ([MCP and CLI](#mcp-and-cli)). Keep the rehearsal interface separate from the render settings.

- This `s` is not the `s` of a scenario file. It has only the methods below: no `s.page`, `s.ready`, `s.run`, `s.keep` or step options such as `wpm` or `scale`. A script that names one runs nothing, and the reply lists what `s` has. Those belong in the exported scenario, edited by hand.
- `s.zoom(target)` and `s.zoomOut()` journal manual camera moves. Automatic zooms are off by default. Enable them with `zoom: { auto: true }` in the exported scenario or `--auto-zoom` on `record` or `render`. `s.autoZoom(on)` belongs to scenario files only.
- A target written as in a scenario, `{ role, name }` or `{ text }`, is acted on and journaled as written, so its name is a string. For a RegExp, find the element with `s.find(role, /…/)` and pass that. `s.waitFor` takes text or such a target, and `{ gone: true }` waits for it to disappear.

```ts
/** A PageElement from s.find() or s.look(), a number from the latest view ("12"), plain words ("new project"), role:name ("button:Create"), text=…, css=…, "x,y", or a target as a scenario writes it. */
type Target = string | number | PageElement | IdTarget | RoleTarget | TextTarget;
/** A native app developer id (macOS AXIdentifier or Windows AutomationId). */
type IdTarget = { id: string };
/** As in a scenario, and journaled as written. The name is a string: the element with exactly that name, or else one whose name contains it, in any case. For a RegExp, pass the element s.find(role, /…/) returns. */
type RoleTarget = { role: string; name: string; exact?: boolean; nth?: number; near?: string };
/** Text on the page, as in a scenario, and journaled as written. */
type TextTarget = { text: string; exact?: boolean; nth?: number; near?: string };
/** One numbered element of the page, as s.look(), s.find() and s.findAll() return it. State fields are there when the page says. */
interface PageElement {
  /** The number on the view. It changes from view to view; pass the element itself to a step instead. */
  number: number;
  role: string;
  /** The accessible name. */
  name: string;
  /** Where it sits, as the view groups it: `nav "Project"`, "main", `dialog "Create"`, "page". */
  region: string;
  /** In viewport pixels. */
  box: { x: number; y: number; width: number; height: number };
  disabled: boolean;
  /** A field's value or a select's choice, cut to 30 characters. */
  value?: string;
  checked?: boolean | "mixed";
  expanded?: boolean;
  selected?: boolean;
  pressed?: boolean;
  /** aria-current: the page or tab you are on. */
  current?: boolean;
  /** Where a link goes. */
  href?: string;
  /** What sits on top of it and would take a click. */
  covered?: string;
  /** Scrolled out of view; scrollTo(element) brings it back. */
  offscreen?: "above" | "below" | "left" | "right";
  /** How many options a native select has. value is the one chosen. */
  options?: number;
  /** A file input, or the control that shows for one: s.upload(element, file) takes it. */
  upload?: boolean;
}
/** The page as s.look() returns it. `text` is the numbered view; printing the Look prints it. */
interface Look {
  url: string;
  title: string;
  dialog?: string;
  elements: PageElement[];
  text: string;
}
/** role and nth pick among plain-word matches. */
type Which = { role?: string; nth?: number };
/** region: only that region of the view. within: only the elements inside this one (the buttons of a row). */
type Within = { region?: string | RegExp; within?: PageElement };
/** A value or a label; or by label, by value, or by place from 0. */
type SelectOption = string | { label: string } | { value: string } | { index: number };
/** Each step resolves to what it reported. look, find and findAll only read the page. */
interface S {
  /** Open a URL, or a path on the current site. */
  goto(url: string): Promise<string>;
  /** Click an element. */
  click(target: Target, opts?: Which): Promise<string>;
  /** Type text into an element, or into the focused one when target is null. */
  type(target: Target | null, text: string, opts?: Which): Promise<string>;
  /** Press a key or chord: "Enter", "Control+K". */
  press(key: string): Promise<string>;
  /** Move the cursor onto an element. */
  hover(target: Target, opts?: Which): Promise<string>;
  /** Scroll the page by this many pixels (negative scrolls up). */
  scroll(dy: number): Promise<string>;
  /** Scroll an element into view. */
  scrollTo(target: Target, opts?: Which): Promise<string>;
  /** Wait until text (or a target) shows, or is gone. Default timeout 30000ms. */
  waitFor(
    target: string | IdTarget | RoleTarget | TextTarget,
    opts?: { gone?: boolean; timeout?: number },
  ): Promise<string>;
  /** Wait until the URL matches this regular expression. Default timeout 30000ms. */
  waitUrl(pattern: string, opts?: { timeout?: number }): Promise<string>;
  /** Hold for this many milliseconds. It plays in the video. */
  wait(ms: number): Promise<string>;
  /** Zoom the camera onto an element. Camera only. */
  zoom(target: Target, opts?: Which): Promise<string>;
  /** Zoom the camera back out. */
  zoomOut(): Promise<string>;
  /** Dim everything but an element, until spotlightOff(). */
  spotlight(target: Target, opts?: Which): Promise<string>;
  /** End the spotlight. */
  spotlightOff(): Promise<string>;
  /** Hide an element in the video from now on, following it as it moves: a name, a number, an amount. "css=.customer" or "text=Acme" hides every match, including ones that appear later. */
  redact(target: Target, opts?: Which): Promise<string>;
  /** Show again what redact(target) hid; with no target, everything redact() hid. */
  unredact(target?: Target, opts?: Which): Promise<string>;
  /** Point at an element with a label, until calloutOff(). Several can be on at once. */
  callout(target: Target, text: string, opts?: Which): Promise<string>;
  /** Take the callout on target away; with no target, every callout. */
  calloutOff(target?: Target, opts?: Which): Promise<string>;
  /** Put text over the video. null, or no text, clears it. */
  caption(text?: string | null): Promise<string>;
  /** A line the voiceover speaks from here, with no caption. Silent unless the look turns voiceover on. */
  say(text: string): Promise<string>;
  /** Play a sound file at this point. */
  sound(file: string): Promise<string>;
  /** Double-click an element. */
  dblclick(target: Target, opts?: Which): Promise<string>;
  /** Right-click an element. In an Electron app, the reply lists the native menu it opened; pick from it with menu(). */
  rightClick(target: Target, opts?: Which): Promise<string>;
  /** Pick an item of a desktop app's native menu by its labels: "File > Save", or ["Share", "Copy link"]. From the open context menu if there is one (Electron), else from the app menu bar. */
  menu(labels: string | string[]): Promise<string>;
  /** Set a field's value directly (accessibility setValue on native apps, fill on web). */
  setValue(target: Target, value: string, opts?: Which): Promise<string>;
  /** Select all text in a field (accessibility selectAll on native apps without stealing focus). */
  selectAll(target: Target, opts?: Which): Promise<string>;
  /** Set a slider or range control to a numeric value. */
  setRange(target: Target, value: number, opts?: Which): Promise<string>;
  /** Increment a slider or stepper control by one step. */
  increment(target: Target, opts?: Which): Promise<string>;
  /** Decrement a slider or stepper control by one step. */
  decrement(target: Target, opts?: Which): Promise<string>;
  /** Press on one element, drag to another, and release there. */
  drag(from: Target, to: Target): Promise<string>;
  /** Pick an option of a <select>, a listbox, or a control that opens one: its value or label, { label }, { value } or { index } (from 0). A listbox that is not native is opened with a click and the option clicked. */
  select(target: Target, option: SelectOption): Promise<string>;
  /** Set the files of a file input. target: the input, or the control that shows for it: its label, a dropzone, a button that opens a file chooser. A relative path is from the working directory; the export writes it relative to the scenario. */
  upload(target: Target, files: string | string[]): Promise<string>;
  /** Run the steps inside as one group, whose waits play factor times faster in the video. Journaled and exported as s.lapse(factor, async () => { … }). Resolves to what steps returns. */
  lapse<T>(factor: number, steps: () => Promise<T>): Promise<T>;
  /** Run the steps inside as one group, whose waits are shortened to idleTrim.keep in the video. Journaled and exported as s.trim(async () => { … }). Resolves to what steps returns. */
  trim<T>(steps: () => Promise<T>): Promise<T>;
  /** "start": the recording begins here. "setup": unrecorded preparation begins. Any other name is a beat. */
  mark(name: string): Promise<string>;
  /** The page: its numbered elements as data, and the view as text. Prints as the text. Not journaled. */
  look(opts?: { filter?: string; role?: string; all?: boolean }): Promise<Look>;
  /** The first element with this role whose name matches, or null. name: a string found anywhere in it, any case, or a RegExp. Reads the page now; not journaled. */
  find(role: string, name: string | RegExp, opts?: Within): Promise<PageElement | null>;
  /** Every element with this role, and this name if given, in the order of their numbers, off screen too. Reads the page now; not journaled. */
  findAll(role: string, name?: string | RegExp, opts?: Within): Promise<PageElement[]>;
}
/** A journaled step: its id (the #N of its line), its scenario line, and where the export puts it. group: for a step inside s.lapse or s.trim, the id of the step that opened it. */
interface JournalEntry {
  id: number;
  code: string;
  lands: "explore" | "setup" | "record" | "detour" | "drop" | "failed" | "mark";
  group?: number;
}
/** The file written, its setup and recorded step counts, whether the replay proved it, and what the export said. */
interface Exported {
  file: string;
  setup: number;
  steps: number;
  verified: boolean;
  notes: string[];
}
/** The journal and its export. These calls are not steps and are not journaled. */
interface Journal {
  /** Every step taken, oldest first, and where each lands in the export. */
  entries(): Promise<JournalEntry[]>;
  /** Leave these steps out of the export. Resolves to the journal after. */
  drop(ids: number | number[]): Promise<JournalEntry[]>;
  /** Export these steps though they look like a detour. Before the marks, keep means setup. */
  keep(ids: number | number[]): Promise<JournalEntry[]>;
  /** Replay these before the recording starts, unrecorded (a login, test data). */
  setup(ids: number | number[]): Promise<JournalEntry[]>;
  /** Empty the journal. */
  clear(): Promise<JournalEntry[]>;
  /** Replay the kept steps in a fresh tab to prove them (a failed replay throws), then write the scenario. In an existing file only the steps block is replaced, unless force. from: a scenario whose config and login to inherit. */
  export(
    file?: string,
    opts?: { name?: string; verify?: boolean; from?: string; force?: boolean },
  ): Promise<Exported>;
}
declare const s: S;
declare const journal: Journal;
/** Plain data kept for the next run, until screenplay_stop. `screenplay run` starts each run with {}. */
declare let state: Record<string, any>;
declare function sleep(ms: number): Promise<void>;
```

`console` works in a script, and what it prints comes back in the reply. `console.log(await s.look())` prints the same numbered view `screenplay look` prints.

`JournalEntry.lands`:

| Value     | In the export                                                                                                                                                                                              |
| --------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `explore` | Left out: looking around before the first mark. The export opens the page `start` was marked on. A `redact` or `unredact` before the first mark lands in `setup` instead, so the take still hides the data |
| `setup`   | Replayed before the recording starts, unrecorded                                                                                                                                                           |
| `record`  | A recorded step                                                                                                                                                                                            |
| `detour`  | Left out: it brought the page back to an earlier state. `journal.keep(id)` puts it back                                                                                                                    |
| `drop`    | Left out by `journal.drop`                                                                                                                                                                                 |
| `failed`  | Left out: the step failed                                                                                                                                                                                  |
| `mark`    | The `start` or `setup` mark, or a named beat                                                                                                                                                               |

## MCP and CLI

| Step                                   | MCP                                                                                           | CLI                                                                                                 |
| -------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| Show the page                          | `screenplay_run {}` (no code; `screenshot: false` for text only)                              | `npx screenplay look` (`--filter <text>`, `--all`)                                                  |
| Act, one step or many                  | `screenplay_run {code, screenshot?}`                                                          | `npx screenplay run script.ts`, or `run -` with the script on stdin                                 |
| One step                               | in a script (or `screenplay_do` with `--tools all`)                                           | `npx screenplay do <verb> <target> [text]`                                                          |
| Mark                                   | `await s.mark("start")` in a script                                                           | `npx screenplay mark start`                                                                         |
| Journal                                | `journal.entries()`, `drop`, `keep`, `setup`, `clear` in a script                             | `npx screenplay journal [drop\|keep\|setup\|clear] 3-5`                                             |
| Export                                 | `return journal.export("demo.ts", { verify?: false })` in a script                            | `npx screenplay session export demo.ts` (`--no-verify`)                                             |
| Record (or 1-pass from session)        | `screenplay_record {file?, fromSession?, render?, presets?, chapter?, from?, take?, draft?}`  | `npx screenplay record demo.ts` (`--no-render`, `--preset`, `--chapter`, `--from`, `-o`, `--draft`) |
| Instant ~60ms visual QA sheet          | `screenplay_preview_sheet {dir, config?, count?, timestamps?, width?, columns?, grid?}`       | `npx screenplay preview-sheet <take> [--config …] [--at …] [--grid]`                                |
| List or save post edits (incl. timing) | `screenplay_edits {dir, add?, replace?, removeIndices?, clear?, preview?}`                    | `npx screenplay render <take> --config '{"edits":[…]}'`                                             |
| Inspect exact frame + pixel grid/boxes | `screenplay_frame {dir, at, config?, grid?, boxes?, chapter?}`                                | `npx screenplay frame <take> --at <seconds> [--chapter <n>]`                                        |
| Render / restyle / multi-format export | `screenplay_render {dir, out?, preset?, outputs?, draft?, config?, contactSheet?, saveLook?}` | `npx screenplay render <take> --config '{"frame":{"background":"aurora"}}'`                         |
| Dry run                                | `screenplay_dry_run {file, fast, scale}`                                                      | `npx screenplay dry-run demo.ts`                                                                    |
| Start with a login, a config or a size | `screenplay_start {scenario, url, headed, viewport}`                                          | `--scenario login.ts` on the first command, or `npx screenplay session start --scenario login.ts`   |
| Start on an Electron app               | `screenplay_start {app, appArgs, viewport}`                                                   | `npx screenplay session start --app <path> --app-arg <folder>`                                      |
| Attach to a native window              | `screenplay_start {app: "TextEdit", driver: "native"}`                                        | `npx screenplay session start --app TextEdit --driver native`                                       |
| Edit interactively (Metal or Web)      | CLI                                                                                           | `npx screenplay preview [take]` (or `--web` for browser Web Studio)                                 |
| Promote saved edits back to `.ts`      | CLI                                                                                           | `npx screenplay promote-edits <take> demo.ts [--apply]`                                             |
| Capture human walkthrough to `.ts`     | CLI                                                                                           | `npx screenplay capture-human <url> -o demo.ts`                                                     |
| Watch scenario and fast re-render      | CLI                                                                                           | `npx screenplay dev demo.ts [--draft]`                                                              |
| Self-heal drifted target selectors     | CLI                                                                                           | `npx screenplay heal demo.ts [--take <dir>] [--apply]`                                              |
| Compile Playwright trace or Maestro    | CLI                                                                                           | `npx screenplay import-trace trace.zip -o demo.ts` / `import-maestro flow.yaml`                     |
| Export interactive tour / MDX / player | CLI                                                                                           | `npx screenplay export-tour <take>` / `render <take> --format mdx\|md\|player`                      |
| Compare two takes side by side         | CLI                                                                                           | `npx screenplay compare <takeA> <takeB> --mode split\|wipe\|stack`                                  |
| Lint brand, contrast, and safe zones   | CLI                                                                                           | `npx screenplay lint <take-or-scenario> --strict-brand`                                             |
| Batch render data-bound template       | CLI                                                                                           | `npx screenplay render-batch template.ts --data rows.jsonl`                                         |
| Stop                                   | `screenplay_stop`                                                                             | `npx screenplay session stop`                                                                       |

CLI scripts have `journal` too. For native apps, export skips the replay because it attaches to an existing window. Restore the starting state before verifying with `dry-run`.

Over MCP, pass `screenshot: false` to `screenplay_run` (or `screenplay_do` / `screenplay_look` in `--tools all`) whenever you only need text diffs or returned elements. Fetch take manifests, `steps.jpg`, keyframes, and warnings lazily via MCP Resources (`screenplay://take/<id>/*`) instead of repeating inline images. Tool metadata carries MCP annotations (`readOnlyHint`, `destructiveHint`), structured outputs (`outputSchema` / `structuredContent`), streamed `notifications/progress` during capture/render, and persistent `state` across restarts until `screenplay_stop`. Worktrees hash automatically to separate default session ports so parallel agents never collide. After capture, iterate with `screenplay_preview_sheet` (~60 to 150 ms, zero encoding), `screenplay_edits` (zooms, captions, spotlights, callouts, `cut`, `freeze`, `speed`, `layout`, `lift`), `screenplay_frame`, and `screenplay_render` (any [look config](../../screenplay-look/references/look-config.md), preset, or output format).
