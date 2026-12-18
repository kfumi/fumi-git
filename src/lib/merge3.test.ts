import { describe, expect, it } from "vitest";
import { buildMergedContent, hasConflictMarkers, merge3, regionResultLines } from "./merge3";

const LF = String.fromCharCode(10);
const CR = String.fromCharCode(13);
const j = (...lines: string[]) => lines.join(LF) + LF;

describe("merge3 自动合并（clean 区）", () => {
  it("三方全一致 → 单个 clean 区，无冲突", () => {
    const r = merge3(j("a", "b"), j("a", "b"), j("a", "b"));
    expect(r.conflictCount).toBe(0);
    expect(r.regions).toHaveLength(1);
    expect(r.regions[0]).toMatchObject({ kind: "clean", lines: ["a", "b"] });
  });

  it("仅我方改一段 → clean（changedBy ours），对方列显示 base 原文", () => {
    const r = merge3(j("a", "b", "c"), j("a", "B", "c"), j("a", "b", "c"));
    expect(r.conflictCount).toBe(0);
    expect(r.regions.map((x) => x.kind)).toEqual(["clean", "clean", "clean"]);
    expect(r.regions[1]).toMatchObject({
      kind: "clean",
      lines: ["B"],
      changedBy: "ours",
      ours: { start: 2, lines: ["B"] },
      theirs: { start: 2, lines: ["b"] },
    });
  });

  it("两侧改不相邻的两段 → 全部自动合并", () => {
    const r = merge3(j("a", "b", "c", "d", "e"), j("a", "B", "c", "d", "e"), j("a", "b", "c", "d", "E"));
    expect(r.conflictCount).toBe(0);
    expect(r.regions.map((x) => x.kind)).toEqual(["clean", "clean", "clean", "clean"]);
    expect(r.regions[1]).toMatchObject({ changedBy: "ours", lines: ["B"] });
    expect(r.regions[3]).toMatchObject({ changedBy: "theirs", lines: ["E"] });
  });

  it("两侧改成相同内容 → clean（changedBy both）", () => {
    const r = merge3(j("a", "b", "c"), j("a", "X", "c"), j("a", "X", "c"));
    expect(r.conflictCount).toBe(0);
    expect(r.regions[1]).toMatchObject({ kind: "clean", lines: ["X"], changedBy: "both" });
  });

  it("我方增行后，后续区域各侧行号各自偏移", () => {
    const r = merge3(j("a", "b", "c", "d", "e"), j("a", "X", "b", "c", "d", "e"), j("a", "b", "c", "d", "E"));
    expect(r.conflictCount).toBe(0);
    // 插入区：我方第 2 行是 X；纯插入在对方/基准侧没有对应行（空视图）
    expect(r.regions[1]).toMatchObject({
      ours: { start: 2, lines: ["X"] },
      theirs: { start: 2, lines: [] },
    });
    // 中段 clean：我方从第 3 行起、对方从第 2 行起
    expect(r.regions[2]).toMatchObject({ lines: ["b", "c", "d"], ours: { start: 3 }, theirs: { start: 2 } });
    // 末段冲突区？不——对方改 e 只有单侧改动，仍是 clean
    expect(r.regions[3]).toMatchObject({ kind: "clean", lines: ["E"], ours: { start: 6 }, theirs: { start: 5 } });
  });
});

describe("merge3 冲突区", () => {
  it("两侧改同一段不同内容 → 一个冲突区，三方内容与行号正确", () => {
    const r = merge3(j("a", "b", "c", "d"), j("a", "B1", "B2", "c", "d"), j("a", "b", "c2", "d"));
    expect(r.conflictCount).toBe(1);
    expect(r.regions[0]).toMatchObject({ kind: "clean", lines: ["a"] });
    expect(r.regions[1]).toMatchObject({
      kind: "conflict",
      index: 0,
      base: { start: 2, lines: ["b", "c"] },
      ours: { start: 2, lines: ["B1", "B2", "c"] },
      theirs: { start: 2, lines: ["b", "c2"] },
    });
    expect(r.regions[2]).toMatchObject({ kind: "clean", lines: ["d"], ours: { start: 5 }, theirs: { start: 4 } });
  });

  it("相接（零间隔）的两侧改动并成一个冲突区", () => {
    const r = merge3(j("a", "b", "c", "d"), j("a", "B", "c", "d"), j("a", "b", "C", "d"));
    expect(r.conflictCount).toBe(1);
    expect(r.regions[1]).toMatchObject({
      kind: "conflict",
      base: { lines: ["b", "c"] },
      ours: { lines: ["B", "c"] },
      theirs: { lines: ["b", "C"] },
    });
  });

  it("add/add：base 缺失按空文件处理，整文件一个冲突区", () => {
    const r = merge3(null, j("x", "y"), j("x", "z"));
    expect(r.conflictCount).toBe(1);
    expect(r.regions[0]).toMatchObject({
      kind: "conflict",
      base: { lines: [] },
      ours: { start: 1, lines: ["x", "y"] },
      theirs: { start: 1, lines: ["x", "z"] },
    });
  });

  it("modify/delete：对方 null → 冲突区对方为空并置 missing 标记", () => {
    const r = merge3(j("a", "b"), j("a", "B"), null);
    expect(r.conflictCount).toBe(1);
    expect(r.theirsMissing).toBe(true);
    expect(r.oursMissing).toBe(false);
    expect(r.regions[0]).toMatchObject({
      kind: "conflict",
      base: { lines: ["a", "b"] },
      ours: { lines: ["a", "B"] },
      theirs: { lines: [] },
    });
  });

  it("CRLF 与 LF 混用不影响比较，输出保留原行文本", () => {
    const base = j("a" + CR, "b" + CR);
    const r = merge3(base, j("a" + CR, "B" + CR), "a\nb2\n");
    expect(r.conflictCount).toBe(1);
    expect(r.regions[1]).toMatchObject({
      kind: "conflict",
      ours: { lines: ["B" + CR] },
      theirs: { lines: ["b2"] },
    });
  });

  it("超行数上限走整文件回退：相同则 clean，不同则一个大冲突区", () => {
    const big = (tag: string) => j(...Array.from({ length: 4200 }, (_, i) => `${tag} ${i}`));
    const same = merge3(big("b"), big("x"), big("x"));
    expect(same.conflictCount).toBe(0);
    expect(same.regions).toHaveLength(1);
    const diff = merge3(big("b"), big("x"), big("y"));
    expect(diff.conflictCount).toBe(1);
    expect(diff.regions[0]).toMatchObject({ kind: "conflict", ours: { start: 1 }, theirs: { start: 1 } });
  });

  it("三方全空 → 无区域无冲突", () => {
    const r = merge3("", "", "");
    expect(r.regions).toHaveLength(0);
    expect(r.conflictCount).toBe(0);
  });
});

describe("buildMergedContent / regionResultLines", () => {
  const file = merge3(
    j("header", "b", "footer"),
    j("header", "B1", "footer"),
    j("header", "B2", "footer"),
  );

  it("未决冲突区写回标准标记，结尾换行保持", () => {
    expect(buildMergedContent(file, {})).toBe(
      j("header", "<<<<<<<", "B1", "=======", "B2", ">>>>>>>", "footer"),
    );
    expect(buildMergedContent(file, {}).endsWith(LF)).toBe(true);
  });

  it("逐区选择 ours / theirs / both", () => {
    expect(buildMergedContent(file, { 0: "ours" })).toBe(j("header", "B1", "footer"));
    expect(buildMergedContent(file, { 0: "theirs" })).toBe(j("header", "B2", "footer"));
    expect(buildMergedContent(file, { 0: "both" })).toBe(j("header", "B1", "B2", "footer"));
    expect(regionResultLines(file.regions[1], "both")).toEqual(["B1", "B2"]);
  });

  it("我方无结尾换行时结果也不补", () => {
    const noNl = merge3("a\nb", "a\nB", "a\nC");
    expect(buildMergedContent(noNl, { 0: "ours" })).toBe("a\nB");
    expect(buildMergedContent(noNl, {})).toBe("a\n<<<<<<<\nB\n=======\nC\n>>>>>>>");
  });

  it("clean 区直出；全空输入拼出空串", () => {
    const clean = merge3(j("a"), j("a"), j("a"));
    expect(buildMergedContent(clean, {})).toBe(j("a"));
    expect(buildMergedContent(merge3("", "", ""), {})).toBe("");
  });
});

describe("hasConflictMarkers", () => {
  it("识别完整冲突块、CRLF 行尾与残缺起始标记", () => {
    expect(hasConflictMarkers("clean\nfile\n")).toBe(false);
    expect(hasConflictMarkers("a\n<<<<<<< HEAD\nx\n=======\ny\n>>>>>>> b\nc")).toBe(true);
    expect(hasConflictMarkers("<<<<<<< HEAD\r\nx\r\n=======\r\ny\r\n>>>>>>> b\r\n")).toBe(true);
    expect(hasConflictMarkers("<<<<<<< HEAD\nno closing marker")).toBe(true);
  });
});
