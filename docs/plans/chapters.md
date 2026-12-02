# Chapters

A five minute take that fails at minute four is recorded again from the start. Chapters split a scenario into parts that are recorded as takes of their own, so a failure re-records one part, and one render stitches them into one video.

## API

```ts
export default defineScenario({ name: "training", chapters: { transition: "card" } }, async (s) => {
  await s.goto(DASHBOARD); // outside every chapter: runs on every take, off camera
  await s.ready();

  await s.chapter("Open the dashboard", async () => {
    await s.click({ role: "button", name: "Promote dark-mode" });
  });
  await s.chapter(
    "Promote to production",
    {
      setup: async () => {
        await s.goto(DASHBOARD);
        await s.ready();
      }, // off camera, every time
    },
    async () => {
      await s.click({ role: "button", name: "Promote to production" });
    },
  );
});
```

- A chapter's body is on camera from its first line. `pauseRecording()` and `resumeRecording()` cut a stretch as in a single take; `stopRecording()` ends the chapter early; `startRecording()` inside a body does nothing. Outside a chapter, in a scenario that has chapters, `startRecording()` fails: only chapters record.
- **Start state.** `setup` runs off camera before the body every time the chapter is recorded, in a full run and alone, so both are the same take. A setup that throws fails the chapter as "did not reach its start state", which names the setup rather than a step on camera. A chapter without a setup continues from the chapter before it: recorded alone, the chapters before it are replayed off camera, at recording pace, back to the nearest one with a setup or to chapter 1. Which chapters have a setup is read from the take folder, because a scenario's chapters are only known as it runs.
- **After a failure** the run goes on. The next chapter with a setup is recorded; one that continues from a failed or skipped chapter is not, and says why. A 30 minute video does not lose its last ten chapters to the second.
- Names are unique: a chapter is re-recorded by name or by number.
- The typing jitter is seeded per chapter, so a chapter recorded alone types as it did in the full run.

## On disk

```
recordings/training-<time>/
  take.json                         the chapters in order: name, folder, setup, status, error; the latest config; the saved look
  chapters/01-open-the-dashboard/   manifest.json (a one-take manifest on the chapter's own clock), frames/, steps.jpg
  chapters/02-promote-to-production/
  output.mp4  output-keyframes.jpg  chapters.txt
```

Status is `recorded`, `failed` (its partial frames are kept, and `screenplay render <take>/chapters/02-…` renders them) or `pending` (never reached). A folder without `take.json` is a single take, read exactly as before. One screencast runs for the whole run, as for a single take, and is split into chapters when the take is saved, so the save that a failure, Ctrl-C or a second Ctrl-C makes covers chapters too.

## CLI and MCP

- `record demo.ts`: every chapter, into a new take folder.
- `record demo.ts --chapter 3 --chapter "Roll back"`: only those, into the newest take of the scenario (`-o` picks another); the others are kept. `--from 3`: chapter 3 and every one after it.
- A failed chapter fails the record, names the chapter, keeps the chapters recorded, and prints the command that re-records the failed and skipped ones.
- `screenplay_record {file, chapter, from, take}`. `screenplay frame <take> --chapter 2 --at 4.5`.

## Stitching

Each chapter is planned by `planRender` on its own clock, with the take's look: idle trim, lapses, trims, captions, spotlights, sounds and motion blur all stay inside it. The render concatenates the frame lists and offsets each chapter's sounds. The intro card opens chapter 1 and the outro closes the last.

`chapters.transition`:

- `"cut"` (default).
- `"card"`: the title card naming the next chapter. It fades in over one chapter's last frame and out into the next one's first, 2400 ms in all: an outro on one chapter's plan and an intro on the next, so it is the existing card.
- `"fade"`: a 500 ms crossfade between the last frame of one chapter and the first of the next, both held, so neither loses time.

**The cursor.** Recording carries it: a chapter starts with the cursor where the previous chapter's ended, placed again after the setup, and read from that chapter's manifest when recorded alone. A cut whose two sides still differ, because a chapter was re-recorded after the one after it, glides the cursor over the next chapter's first 400 ms, ending before its first click. A card hides it through the switch, and a fade dissolves it.

**Edits** (the look's `edits`) name a chapter, `{ chapter: "Promote to production", zoom: 1, remove: true }` or `chapter: 2`, and are timed in seconds into that chapter, without cards. A chaptered render's `zooms` list gives each zoom its chapter and those times. Numbering by chapter keeps an edit on its zoom when another chapter is re-recorded. An edit without `chapter` in a chaptered take, or with one in a single take, fails naming it.

## Review

`steps.jpg` is written in each chapter's folder, each tile labelled `2.3 click …` (chapter 2, step 3). Warnings start `chapter 2 "Promote to production":`. The record JSON lists each chapter with its status, sheet and warnings.

## YouTube

`chapters.txt` goes next to the first output (`chapters.txt` in the take for `output.mp4`, `<name>-chapters.txt` otherwise): `0:00 Open the dashboard`, one line per chapter, at its start in the final video after lapses and trims (a card belongs to the chapter it names). YouTube shows chapters only when the first starts at 0:00, there are at least 3, and each lasts 10 s or more, so a take that breaks a rule gets no file, a stale one is removed, and the render says which rule. The list is printed and is in the render JSON as `youtube`.

## Rejected

- **Replaying earlier chapters for every chapter.** It costs the time chapters save and creates the same data twice. It is used only for a chapter that has no setup.
- **Running a setup only when the chapter is recorded alone.** A full run would never prove it, and the first re-record would find it broken.
- **A screencast per chapter.** More lifecycle code for the same frames; splitting one capture reuses the save that already survives failures and signals.
- **One combined manifest.** A zoom, spotlight or caption open at a chapter's end would leak into the next, and transitions can't be written as events.
- **Joining per-chapter videos with ffmpeg.** Encodes twice, gives a GIF a palette per chapter, and splits a size limit.
- **Numbering zooms across the whole video.** Every later edit would move to another zoom when an earlier chapter is re-recorded.
- **An overlapping crossfade.** It cuts the end of one chapter and the start of the next, which their authors timed.
