import { test } from "vitest";
import assert from "node:assert/strict";
import { silentKeys, typesCharacter } from "../src/keys.js";

const letters = [..."ABCDEFGHIJKLMNOPQRSTUVWXYZ"].map((c) => `Key${c}`);
const digits = [..."0123456789"].map((d) => `Digit${d}`);
const punctuation = [
  "Minus",
  "Equal",
  "BracketLeft",
  "BracketRight",
  "Semicolon",
  "Quote",
  "Comma",
  "Period",
  "Slash",
  "Backslash",
  "Backquote",
  "IntlBackslash",
];
const numpad = [
  ...[..."0123456789"].map((d) => `Numpad${d}`),
  "NumpadDecimal",
  "NumpadAdd",
  "NumpadSubtract",
  "NumpadMultiply",
  "NumpadDivide",
];

test("a key that types a character counts as typing, by its character or its code, with or without Shift", () => {
  for (const key of [
    ...letters,
    ...digits,
    ...punctuation,
    ...numpad,
    "Space",
    "s",
    "S",
    "1",
    "!",
    " ",
    "+",
  ]) {
    assert.ok(typesCharacter(key), key);
    for (const shift of ["Shift", "ShiftLeft", "ShiftRight"])
      assert.ok(typesCharacter(`${shift}+${key}`), `${shift}+${key}`);
  }
  // Playwright types each key of a chord as it goes down, unless Control, Alt or Meta is held by then.
  for (const key of [
    "Shift++",
    "KeyA+Control",
    "KeyA+KeyB",
    "AltGraph+KeyS",
    "CapsLock+KeyS",
    "Shift+Shift+KeyS",
  ])
    assert.ok(typesCharacter(key), key);
});

test("a chord with Control, Alt or Meta, and a named key, type nothing", () => {
  const held = [
    "Control",
    "ControlLeft",
    "ControlRight",
    "ControlOrMeta",
    "Alt",
    "AltLeft",
    "AltRight",
    "Meta",
    "MetaLeft",
    "MetaRight",
  ];
  for (const modifier of held) {
    for (const key of ["KeyS", "s", "Digit1", "Space", "Numpad7", "+"]) {
      assert.equal(typesCharacter(`${modifier}+${key}`), false, `${modifier}+${key}`);
      assert.equal(typesCharacter(`Shift+${modifier}+${key}`), false, `Shift+${modifier}+${key}`);
    }
  }
  for (const key of [
    "Enter",
    "Tab",
    "Backspace",
    "Delete",
    "Escape",
    "ArrowUp",
    "F5",
    "Shift+Enter",
    "Shift+Tab",
    "Shift",
    "Control+Shift+KeyK",
  ])
    assert.equal(typesCharacter(key), false, key);
  for (const key of silentKeys) assert.equal(typesCharacter(key), false, key);
});
