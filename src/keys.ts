/**
 * Which key strings type a character, read as Playwright's `keyboard.press` reads them. The session
 * hides those while anything is redacted, and the render leaves them off an older take's key
 * overlay, so both ask here and cannot disagree.
 */

/**
 * The keys that type nothing, by the names `keyboard.press` takes for them: the codes of
 * Playwright's US layout (`usKeyboardLayout.ts`) whose key has no character, and the modifiers'
 * aliases in its `input.ts`. Every other name types: a letter, digit, punctuation or `Space` code,
 * a numpad digit or operator (`Numpad7` types 7 only with Shift, and is hidden all the same), or a
 * character. A name missing here counts as typing, so a key a later layout adds is hidden until it
 * is listed: the list can only over-cover.
 */
export const silentKeys: ReadonlySet<string> = new Set([
  "Escape",
  "F1",
  "F2",
  "F3",
  "F4",
  "F5",
  "F6",
  "F7",
  "F8",
  "F9",
  "F10",
  "F11",
  "F12",
  "Backspace",
  "Tab",
  "CapsLock",
  "Enter",
  "NumpadEnter",
  "NumLock",
  "Shift",
  "ShiftLeft",
  "ShiftRight",
  "Control",
  "ControlLeft",
  "ControlRight",
  "ControlOrMeta",
  "Alt",
  "AltLeft",
  "AltRight",
  "AltGraph",
  "Meta",
  "MetaLeft",
  "MetaRight",
  "ContextMenu",
  "PrintScreen",
  "ScrollLock",
  "Pause",
  "PageUp",
  "PageDown",
  "Insert",
  "Delete",
  "Home",
  "End",
  "ArrowLeft",
  "ArrowUp",
  "ArrowRight",
  "ArrowDown",
  "AudioVolumeMute",
  "AudioVolumeDown",
  "AudioVolumeUp",
  "MediaTrackNext",
  "MediaTrackPrevious",
  "MediaPlayPause",
]);

/**
 * The modifiers Playwright holds down for the rest of a chord, by every name it takes for them.
 * AltGraph is not one of them, so a key pressed with it still types.
 */
const modifiers: Record<string, "Shift" | "Control" | "Alt" | "Meta"> = {
  Shift: "Shift",
  ShiftLeft: "Shift",
  ShiftRight: "Shift",
  Control: "Control",
  ControlLeft: "Control",
  ControlRight: "Control",
  ControlOrMeta: "Control",
  Alt: "Alt",
  AltLeft: "Alt",
  AltRight: "Alt",
  Meta: "Meta",
  MetaLeft: "Meta",
  MetaRight: "Meta",
};

/**
 * Whether pressing `key` types a character: `"s"`, `"KeyS"`, `"Shift+KeyS"`, `"Shift+Digit1"`,
 * `"Space"`. Playwright presses a chord's keys down in order, and each types as it goes down unless
 * Control, Alt or Meta is held by then. So `"Control+KeyS"` and `"Meta+Shift+KeyZ"` type nothing,
 * but `"KeyA+Control"` types the a, and `"AltGraph+KeyS"` the s.
 */
export function typesCharacter(key: string): boolean {
  let held = false;
  for (const name of chordKeys(key)) {
    const modifier = modifiers[name];
    if (modifier) held ||= modifier !== "Shift";
    else if (!held && !silentKeys.has(name)) return true;
  }
  return false;
}

/** A key string's keys, split on "+" as Playwright splits it, so `"Shift++"` is Shift and the plus key. */
function chordKeys(key: string): string[] {
  const keys: string[] = [];
  let building = "";
  for (const ch of key) {
    if (ch === "+" && building) {
      keys.push(building);
      building = "";
    } else building += ch;
  }
  keys.push(building);
  return keys;
}
