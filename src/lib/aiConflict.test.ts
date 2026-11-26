import { describe, expect, it } from "vitest";
import { merge3, type MergedFile } from "./merge3";
import {
  aiConflictEligibility,
  batchRegions,
  choiceLabel,
  mergeSuggestions,
  regionsToInput,
  suggestionCoverage,
  suggestionsToChoices,
} from "./aiConflict";
import type { ConflictSuggestion } from "./types";

const j = (...lines: string[]) => lines.join("\n") + "\n";

/** 两个冲突区夹一段 clean 上下文 */
function twoConflictFile(): MergedFile {
  return merge3(
    j("h1", "h2", "a", "mid", "b", "t1", "t2"),
    j("h1", "h2", "A", "mid", "B", "t1", "t2"),
    j("h1", "h2", "X", "mid", "Y", "t1", "t2"),
  );
}

describe("aiConflictEligibility", () => {
  it("正常冲突文件可处理", () => {
    expect(aiConflictEligibility(twoConflictFile())).toEqual({ ok: true });
  });

  it("无冲突区时拒绝", () => {
    const clean = merge3(j("a"), j("a"), j("a"));
    const r = aiConflictEligibility(clean);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("没有需要裁决");
  });

  it("modify/delete 类冲突拒绝（MergeChoice 表达不了删除）", () => {
    const f = merge3(j("a"), null, j("b"));
    const r = aiConflictEligibility(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("文件级");
  });

  it("冲突行数超过上限时拒绝而不是悄悄截断", () => {
    const big = Array.from({ length: 700 }, (_, i) => `line${i}`);
    const f = merge3(j(...big), j(...big.map((l) => l + "-ours")), j(...big.map((l) => l + "-theirs")));
    const r = aiConflictEligibility(f);
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain("过大");
  });
});

describe("regionsToInput", () => {
  it("只取冲突区，并带上相邻 clean 区的上下文", () => {
    const file = twoConflictFile();
    const input = regionsToInput(file, 6);
    expect(input.map((r) => r.index)).toEqual([0, 1]);
    // 第一个冲突区的上文是开头的 clean 区
    expect(input[0].context_before).toEqual(["h1", "h2"]);
    // 中间那段 clean 既是第一个的下文，也是第二个的上文
    expect(input[0].context_after).toEqual(["mid"]);
    expect(input[1].context_before).toEqual(["mid"]);
    expect(input[1].context_after).toEqual(["t1", "t2"]);
    expect(input[0].ours).toEqual(["A"]);
    expect(input[0].theirs).toEqual(["X"]);
  });

  it("上下文按行数截断：上文取尾部、下文取头部", () => {
    const before = Array.from({ length: 20 }, (_, i) => `b${i}`);
    const after = Array.from({ length: 20 }, (_, i) => `a${i}`);
    const f = merge3(
      j(...before, "x", ...after),
      j(...before, "O", ...after),
      j(...before, "T", ...after),
    );
    const [input] = regionsToInput(f, 3);
    expect(input.context_before).toEqual(["b17", "b18", "b19"]);
    expect(input.context_after).toEqual(["a0", "a1", "a2"]);
  });

  it("相邻冲突区之间没有上下文（不跨越另一个冲突区去取）", () => {
    const f = merge3(j("a", "b"), j("A", "B"), j("X", "Y"));
    const input = regionsToInput(f);
    expect(input.length).toBeGreaterThan(0);
    for (const r of input) {
      expect(r.context_before).not.toContain("a");
      expect(r.context_after).not.toContain("b");
    }
  });
});

describe("batchRegions", () => {
  it("不超过上限时只有一批", () => {
    const regions = regionsToInput(twoConflictFile());
    expect(batchRegions(regions, 20)).toHaveLength(1);
  });

  it("超过上限时按顺序切批且不丢条目", () => {
    const regions = regionsToInput(twoConflictFile());
    const batches = batchRegions(regions, 1);
    expect(batches).toHaveLength(2);
    expect(batches.flat().map((r) => r.index)).toEqual([0, 1]);
  });
});

describe("suggestionsToChoices / mergeSuggestions / suggestionCoverage", () => {
  const s = (index: number, choice: ConflictSuggestion["choice"]): ConflictSuggestion => ({
    index,
    choice,
    reason: "",
  });

  it("丢弃 index 不在有效集合里的建议", () => {
    const choices = suggestionsToChoices([s(0, "ours"), s(9, "theirs")], [0, 1]);
    expect(choices).toEqual({ 0: "ours" });
  });

  it("多批合并时同 index 以先到的为准", () => {
    const merged = mergeSuggestions([[s(0, "ours")], [s(0, "theirs"), s(1, "both")]]);
    expect(merged.map((x) => [x.index, x.choice])).toEqual([
      [0, "ours"],
      [1, "both"],
    ]);
  });

  it("覆盖统计列出漏掉的区（漏的区保持未决）", () => {
    const file = twoConflictFile();
    const regions = file.regions.filter((r) => r.kind === "conflict");
    const cov = suggestionCoverage([s(0, "ours")], regions);
    expect(cov).toEqual({ covered: 1, missing: [1] });
  });
});

describe("choiceLabel", () => {
  it("与三栏视图按钮文案一致", () => {
    expect(choiceLabel("ours")).toBe("我方");
    expect(choiceLabel("theirs")).toBe("对方");
    expect(choiceLabel("both")).toBe("两者");
  });
});
