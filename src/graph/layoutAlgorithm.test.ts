import { describe, expect, it } from "vitest";
import { createGraphLayout } from "./layoutAlgorithm";

const c = (id: string, parents: string[] = []) => ({ id, parents });

const lanes = (commits: ReturnType<typeof c>[]) =>
  createGraphLayout(commits).vertices.map((v) => [v.commitId, v.getLaneIndex()]);

describe("createGraphLayout（ZCode branch-walk 移植）", () => {
  it("线性历史全部在 lane 0", () => {
    const { vertices, branchLines } = createGraphLayout([
      c("c", ["b"]),
      c("b", ["a"]),
      c("a"),
    ]);
    expect(vertices.map((v) => v.getLaneIndex())).toEqual([0, 0, 0]);
    expect(branchLines).toHaveLength(2);
  });

  it("merge 的附加 parent 占侧列", () => {
    expect(
      lanes([
        c("m", ["left", "right"]),
        c("left", ["base"]),
        c("right", ["base"]),
        c("base", ["root"]),
        c("root"),
      ]),
    ).toEqual([
      ["m", 0],
      ["left", 0],
      ["right", 1],
      ["base", 0],
      ["root", 0],
    ]);
  });

  it("多个侧分支各占一列", () => {
    const { vertices } = createGraphLayout([
      c("m", ["left", "right", "docs"]),
      c("left", ["base"]),
      c("right", ["base"]),
      c("docs", ["base"]),
      c("base"),
    ]);
    expect(vertices.map((v) => [v.commitId, v.getLaneIndex()])).toEqual([
      ["m", 0],
      ["left", 0],
      ["right", 1],
      ["docs", 2],
      ["base", 0],
    ]);
  });

  it("共享祖先留在 first-parent 低位：main1 保持 lane 0，侧分支并回", () => {
    const { vertices, branchLines } = createGraphLayout([
      c("merge", ["main1", "feature2"]),
      c("feature2", ["feature1"]),
      c("feature1", ["root"]),
      c("main1", ["root"]),
      c("root"),
    ]);
    expect(vertices.map((v) => [v.commitId, v.getLaneIndex()])).toEqual([
      ["merge", 0],
      ["feature2", 1],
      ["feature1", 1],
      ["main1", 0],
      ["root", 0],
    ]);
    // 侧分支与主线都汇到 root 的 lane 0
    expect(
      branchLines.some(
        (line) => line.sourceId === "feature1" && line.targetId === "root" && line.to.laneIndex === 0,
      ),
    ).toBe(true);
    expect(
      branchLines.some(
        (line) => line.sourceId === "main1" && line.targetId === "root" && line.to.laneIndex === 0,
      ),
    ).toBe(true);
  });

  it("父提交不在可见集：不产线、不占额外列", () => {
    const { vertices, branchLines } = createGraphLayout([
      c("head", ["outside", "outside-side"]),
    ]);
    expect(vertices[0]!.getLaneIndex()).toBe(0);
    expect(branchLines).toHaveLength(0);
  });

  it("分页补上父提交后，分支线自然出现", () => {
    const page = [c("m", ["left", "right"]), c("left", ["base"]), c("right", ["base"])];
    expect(createGraphLayout(page).branchLines.some((l) => l.targetId === "base")).toBe(false);

    const full = [...page, c("base")];
    expect(
      createGraphLayout(full).branchLines.some(
        (line) => line.sourceId === "right" && line.targetId === "base" && line.to.laneIndex === 0,
      ),
    ).toBe(true);
  });

  it("按时间倒序交错的合并历史：主线笔直占 lane 0、侧分支占 lane 1 并汇回", () => {
    const { vertices, branchLines } = createGraphLayout([
      c("merge", ["main2", "feat2"]),
      c("feat2", ["feat1"]),
      c("main2", ["main1"]),
      c("feat1", ["base"]),
      c("main1", ["base"]),
      c("base"),
    ]);
    expect(vertices.map((v) => [v.commitId, v.getLaneIndex()])).toEqual([
      ["merge", 0],
      ["feat2", 1],
      ["main2", 0],
      ["feat1", 1],
      ["main1", 0],
      ["base", 0],
    ]);
    expect(
      branchLines.some(
        (line) => line.sourceId === "feat1" && line.targetId === "base" && line.to.laneIndex === 0,
      ),
    ).toBe(true);
  });

  it("长边折叠：跨度达到阈值(30)时生成成对 ↓/↑ 箭头并释放中间列槽", () => {
    // merge(row 0) 合并了远在 row 31 的 old-feat；中间 row 1..30 是线性主干
    const commits = [
      c("merge", ["m30", "old-feat"]),
      ...Array.from({ length: 29 }, (_, i) => c(`m${30 - i}`, [`m${29 - i}`])),
      c("m1", ["base"]),
      c("old-feat", ["base"]),
      c("base"),
    ];
    const { vertices, branchLines, arrows } = createGraphLayout(commits);
    // 恰好一对箭头：子端 row 1 向下跳往 old-feat(row 31)，父端 row 30 向上跳往 merge(row 0)
    expect(arrows).toHaveLength(2);
    const down = arrows.find((a) => a.direction === "down")!;
    const up = arrows.find((a) => a.direction === "up")!;
    expect(down).toMatchObject({
      rowIndex: 1,
      laneIndex: 1,
      jumpCommitId: "old-feat",
      jumpRowIndex: 31,
      span: 31,
    });
    expect(up).toMatchObject({
      rowIndex: 30,
      laneIndex: 1,
      jumpCommitId: "merge",
      jumpRowIndex: 0,
      span: 31,
    });
    expect(down.colorIndex).toBe(up.colorIndex);
    // 中间行（row 2..29）不再被长边占槽，列宽收窄回 1 列
    for (let r = 2; r <= 29; r++) {
      expect(vertices[r]!.getWidthLaneIndex()).toBe(1);
    }
    // 中间行不产生该长边的线段
    expect(
      branchLines.some(
        (l) => l.sourceId === "merge" && l.targetId === "old-feat" && l.from.rowIndex >= 1 && l.to.rowIndex <= 30,
      ),
    ).toBe(false);
  });

  it("短边不折叠：跨度小于阈值(29 行)时不产生箭头", () => {
    const commits = [
      c("merge", ["m28", "feat"]),
      ...Array.from({ length: 27 }, (_, i) => c(`m${28 - i}`, [`m${27 - i}`])),
      c("m1", ["base"]),
      c("feat", ["base"]),
      c("base"),
    ];
    const { arrows } = createGraphLayout(commits);
    expect(arrows).toHaveLength(0);
  });

  it("未加载父提交：hasMore=true 且距末尾 >= 阈值时预先画 ↓ 箭头，距末尾 < 阈值时不画", () => {
    // tip(row 0) -> mid(row 1) -> unloaded-parent（未加载）；后面还有 30 条主干提交，共 32 行
    const commits = [
      c("tip", ["mid"]),
      c("mid", ["unloaded-parent"]),
      ...Array.from({ length: 30 }, (_, i) => c(`m${30 - i}`, i < 29 ? [`m${29 - i}`] : ["tail-unloaded"])),
    ];
    // hasMore=true：mid 距末尾 31 >= 30，提前出 ↓ 箭头；末尾 m1 距末尾 1 < 30，不出箭头
    const withMore = createGraphLayout(commits, { hasMore: true });
    expect(withMore.arrows).toHaveLength(1);
    expect(withMore.arrows[0]).toMatchObject({
      direction: "down",
      rowIndex: 2,
      jumpCommitId: "unloaded-parent",
      jumpRowIndex: null,
      span: null,
    });
    // hasMore=false（已见底/搜索过滤）：不画未加载箭头
    const withoutMore = createGraphLayout(commits, { hasMore: false });
    expect(withoutMore.arrows).toHaveLength(0);
  });

  it("近程 merge 边不得穿过/汇入远程长边的 ↑ 箭头槽位", () => {
    // 顶部 far-child(row 0) 通过长边指向 shared(row 32)，在 row 31 放 ↑ 箭头；
    // 近处 near-merge(row 29) 也合并了 shared(row 32)，它的边必须走独立槽位，不能压到 ↑ 箭头上。
    const commits = [
      c("far-child", ["m30", "shared"]),
      ...Array.from({ length: 27 }, (_, i) => c(`m${30 - i}`, [`m${29 - i}`])),
      c("m3", ["near-merge"]),
      c("near-merge", ["m2", "shared"]),
      c("m2", ["m1"]),
      c("m1", ["base"]),
      c("shared", ["base"]),
      c("base"),
    ];
    const { branchLines, arrows } = createGraphLayout(commits);
    const up = arrows.find((a) => a.direction === "up")!;
    expect(up).toBeDefined();
    // 没有任何其他线段以 ↑ 箭头的 (row, lane) 作为终点（从上方穿入箭头）
    const piercing = branchLines.filter(
      (l) => l.to.rowIndex === up.rowIndex && l.to.laneIndex === up.laneIndex,
    );
    expect(piercing).toHaveLength(0);
  });
});
