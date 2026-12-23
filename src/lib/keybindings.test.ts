import { describe, expect, it } from "vitest";
import {
  defaultBindingsMap,
  eventToShortcut,
  findShortcutConflict,
  formatShortcutParts,
  matchesShortcut,
  normalizeShortcut,
} from "./keybindings";

describe("keybindings", () => {
  it("normalizes modifier order and key casing", () => {
    expect(normalizeShortcut("shift+ctrl+n")).toBe("Ctrl+Shift+N");
    expect(normalizeShortcut("cmd+k")).toBe("Ctrl+K");
    expect(normalizeShortcut("ctrl++")).toBe("Ctrl+=");
    expect(normalizeShortcut("arrowup")).toBe("ArrowUp");
  });

  it("matches KeyboardEvent against bindings including meta as Ctrl", () => {
    expect(
      matchesShortcut(
        { key: "k", ctrlKey: true, metaKey: false, altKey: false, shiftKey: false },
        "Ctrl+K",
      ),
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: "k", ctrlKey: false, metaKey: true, altKey: false, shiftKey: false },
        "Ctrl+K",
      ),
    ).toBe(true);
    expect(
      matchesShortcut(
        { key: "ArrowDown", ctrlKey: false, metaKey: false, altKey: false, shiftKey: false },
        "ArrowDown",
      ),
    ).toBe(true);
    expect(
      eventToShortcut({
        key: "Control",
        ctrlKey: true,
        metaKey: false,
        altKey: false,
        shiftKey: false,
      }),
    ).toBeNull();
  });

  it("detects conflicts across overlapping scopes", () => {
    const bindings = defaultBindingsMap();
    const conflict = findShortcutConflict(bindings, "refreshRepo", "Ctrl+K");
    expect(conflict?.id).toBe("commandPalette");
    expect(findShortcutConflict(bindings, "refreshRepo", "Ctrl+Shift+R")).toBeNull();
  });

  it("formats display keycaps", () => {
    expect(formatShortcutParts("Ctrl+Shift+N")).toEqual(["Ctrl", "Shift", "N"]);
    expect(formatShortcutParts("ArrowUp")).toEqual(["↑"]);
    expect(formatShortcutParts("Enter")).toEqual(["↵"]);
  });
});
