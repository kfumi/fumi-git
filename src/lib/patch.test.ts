import { describe, expect, it } from "vitest";
import { buildHunkPatch, buildLinesPatch, buildSplitRows, parseUnifiedPatch } from "./patch";
import { computeWordDiff } from "./wordDiff";
import { detectLanguage, tokenizeLine } from "./syntax";

const SAMPLE_PATCH = [
  "diff --git a/demo.ts b/demo.ts",
  "index 1111111..2222222 100644",
  "--- a/demo.ts",
  "+++ b/demo.ts",
  "@@ -1,4 +1,5 @@",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 20;",
  "+const c = 3;",
  " const d = 4;",
  "@@ -10,3 +11,3 @@",
  " function end() {",
  "-  return false;",
  "+  return true;",
  " }",
  "",
].join("\n");

describe("patch parsing and partial patch building", () => {
  it("parses hunks and builds single-hunk patches", () => {
    const parsed = parseUnifiedPatch(SAMPLE_PATCH);
    expect(parsed.hunks).toHaveLength(2);
    expect(parsed.hunks[0].oldStart).toBe(1);
    expect(parsed.hunks[1].oldStart).toBe(10);

    const hunk2 = buildHunkPatch(parsed, 1);
    expect(hunk2).toContain("--- a/demo.ts");
    expect(hunk2).toContain("@@ -10,3 +11,3 @@");
    expect(hunk2).not.toContain("const b = 20");
  });

  it("builds forward line-level patch (staging only one + line)", () => {
    const parsed = parseUnifiedPatch(SAMPLE_PATCH);
    // Hunk 0 lines: 0=ctx(a), 1=del(b=2), 2=add(b=20), 3=add(c=3), 4=ctx(d)
    // Select only index 3 (+const c = 3;): del(b=2) becomes context, add(b=20) is dropped
    const patch = buildLinesPatch(parsed, 0, new Set([3]), false);
    expect(patch).not.toBeNull();
    expect(patch).toContain("@@ -1,3 +1,4 @@");
    expect(patch).toContain(" const b = 2;");
    expect(patch).not.toContain("const b = 20;");
    expect(patch).toContain("+const c = 3;");
  });

  it("builds reverse line-level patch (unstaging/discarding only one + line)", () => {
    const parsed = parseUnifiedPatch(SAMPLE_PATCH);
    // Reverse select index 3 (+const c = 3;): add(b=20) becomes context, del(b=2) is dropped
    const patch = buildLinesPatch(parsed, 0, new Set([3]), true);
    expect(patch).not.toBeNull();
    expect(patch).toContain("@@ -1,3 +1,4 @@");
    expect(patch).toContain(" const b = 20;");
    expect(patch).not.toContain("const b = 2;");
    expect(patch).toContain("+const c = 3;");
  });

  it("pairs del and add blocks into side-by-side split rows", () => {
    const parsed = parseUnifiedPatch(SAMPLE_PATCH);
    const rows = buildSplitRows(parsed.hunks[0].lines);
    expect(rows).toHaveLength(4);
    expect(rows[0].left?.kind).toBe("ctx");
    expect(rows[1].left?.kind).toBe("del");
    expect(rows[1].right?.kind).toBe("add");
    expect(rows[2].left).toBeNull();
    expect(rows[2].right?.content).toBe("const c = 3;");
  });
});

describe("wordDiff", () => {
  it("highlights only changed tokens between paired lines", () => {
    const { oldSegs, newSegs } = computeWordDiff("const count = 1;", "const total = 1;");
    expect(oldSegs.filter((s) => s.changed).map((s) => s.text)).toEqual(["count"]);
    expect(newSegs.filter((s) => s.changed).map((s) => s.text)).toEqual(["total"]);
  });
});

describe("syntax highlighter", () => {
  it("detects language from file extension and tokenizes keywords/strings/comments", () => {
    expect(detectLanguage("src/app.tsx")).toBe("js");
    expect(detectLanguage("src-tauri/src/git.rs")).toBe("rust");
    expect(detectLanguage("README")).toBe("plain");

    const tokens = tokenizeLine('const msg = "hi"; // note', "js");
    expect(tokens.some((t) => t.kind === "keyword" && t.text === "const")).toBe(true);
    expect(tokens.some((t) => t.kind === "string" && t.text === '"hi"')).toBe(true);
    expect(tokens.some((t) => t.kind === "comment" && t.text === "// note")).toBe(true);
  });
});
