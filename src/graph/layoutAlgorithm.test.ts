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
});
