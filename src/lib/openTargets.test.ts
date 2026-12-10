import { describe, expect, it } from "vitest";
import {
  DEFAULT_OPEN_TARGET,
  getOpenTargetOption,
  normalizeOpenTarget,
  OPEN_TARGET_OPTIONS,
  OPEN_TARGETS,
} from "./openTargets";

describe("openTargets", () => {
  it("exposes all 5 targets in expected order", () => {
    expect(OPEN_TARGETS).toEqual([
      "vscode",
      "cursor",
      "file_explorer",
      "terminal",
      "git_bash",
    ]);
    expect(OPEN_TARGET_OPTIONS.map((o) => o.label)).toEqual([
      "VS Code",
      "Cursor",
      "File Explorer",
      "Terminal",
      "Git Bash",
    ]);
  });

  it("normalizes valid targets and falls back to file_explorer", () => {
    expect(normalizeOpenTarget("vscode")).toBe("vscode");
    expect(normalizeOpenTarget("cursor")).toBe("cursor");
    expect(normalizeOpenTarget("terminal")).toBe("terminal");
    expect(normalizeOpenTarget("git_bash")).toBe("git_bash");
    expect(normalizeOpenTarget("unknown")).toBe(DEFAULT_OPEN_TARGET);
    expect(normalizeOpenTarget(undefined)).toBe(DEFAULT_OPEN_TARGET);
    expect(normalizeOpenTarget(null)).toBe(DEFAULT_OPEN_TARGET);
  });

  it("resolves option metadata and icon component", () => {
    const opt = getOpenTargetOption("git_bash");
    expect(opt.value).toBe("git_bash");
    expect(opt.label).toBe("Git Bash");
    expect(typeof opt.Icon).toBe("function");

    const fallback = getOpenTargetOption("invalid");
    expect(fallback.value).toBe("file_explorer");
  });
});
