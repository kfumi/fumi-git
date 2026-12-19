import { describe, expect, it } from "vitest";
import {
  computeGraph,
  graphWidth,
  laneX,
  pathCurve,
  windowCols,
  GRAPH_PALETTE,
  GRAPH_PALETTE_LIGHT,
  LANE_STEP,
  NODE_R,
  NODE_STROKE,
} from "./lane";
import type { CommitEntry } from "../lib/types";

let seq = 0;
const c = (id: string, parents: string[] = [], refs: string[] = []): CommitEntry => ({
  id,
  short_id: id.slice(0, 7),
  parents,
  author_name: "t",
  author_email: "t@t",
  time: seq++,
  subject: id,
  refs,
});

const lanesOf = (g: ReturnType<typeof computeGraph>, ids: string[]) =>
  ids.map((id) => g.nodes.get(id)!.lane);

describe("computeGraph（ZCode 布局适配）", () => {
  it("线性历史：全部占 lane 0，逐行 segment 首尾相接", () => {
    const g = computeGraph([c("c", ["b"]), c("b", ["a"]), c("a")]);
    expect(lanesOf(g, ["a", "b", "c"])).toEqual([0, 0, 0]);
    expect(g.laneCount).toBe(1);
    expect(g.paths.map((p) => [p.fromRow, p.fromLane, p.toRow, p.toLane])).toEqual([
      [0, 0, 1, 0],
      [1, 0, 2, 0],
    ]);
  });

  it("分叉：两个子提交分占两 lane 后汇回父辈", () => {
    const g = computeGraph([c("b", ["base"]), c("c", ["base"]), c("base")]);
    expect(lanesOf(g, ["b", "c", "base"])).toEqual([0, 1, 0]);
    expect(g.laneCount).toBe(2);
    expect(g.paths.map((p) => [p.fromRow, p.fromLane, p.toRow, p.toLane])).toEqual([
      [0, 0, 1, 0],
      [1, 0, 2, 0],
      [1, 1, 2, 0],
    ]);
  });

  it("合并：first parent 接棒，附加 parent 占侧列", () => {
    const g = computeGraph([
      c("merge", ["mainSide", "feat2"]),
      c("mainSide", ["base"]),
      c("feat2", ["feat1"]),
      c("feat1", ["base"]),
      c("base"),
    ]);
    expect(lanesOf(g, ["merge", "mainSide"])).toEqual([0, 0]);
    expect(lanesOf(g, ["feat2", "feat1"])).toEqual([1, 1]);
    expect(g.nodes.get("base")!.lane).toBe(0);
    expect(g.laneCount).toBe(2);
  });

  it("共享祖先由 first-parent 主线定列，不再被侧分支预约到右侧", () => {
    // 旧 lane 表在 root 处会让主线横跳到侧列；branch-walk 应保持 main1/root 在 0 列。
    const g = computeGraph([
      c("merge", ["main1", "feature2"]),
      c("feature2", ["feature1"]),
      c("feature1", ["root"]),
      c("main1", ["root"]),
      c("root"),
    ]);
    expect(lanesOf(g, ["merge", "main1", "root"])).toEqual([0, 0, 0]);
    expect(lanesOf(g, ["feature2", "feature1"])).toEqual([1, 1]);
  });

  it("父提交不在可见集（被过滤/未加载）→ 不画线、不占列", () => {
    const g = computeGraph([c("b", ["a"]), c("c")]);
    expect(g.nodes.get("b")!.lane).toBe(0);
    expect(g.paths).toHaveLength(0);
    expect(g.laneCount).toBe(1);
  });

  it("节点按列号取色、连线按分支色号取色（4 色循环）", () => {
    const g = computeGraph([
      c("merge", ["mainSide", "feat"]),
      c("mainSide", ["base"]),
      c("feat", ["base"]),
      c("base"),
    ]);
    expect(g.nodes.get("merge")!.colorIndex).toBe(0);
    expect(g.nodes.get("feat")!.colorIndex).toBe(1);
    expect(g.nodes.get("base")!.colorIndex).toBe(0);
    // 侧分支线取分支色号 1，而不是它经过的几何列号
    const side = g.paths.find((p) => p.fromRow === 0 && p.fromLane === 0 && p.toLane === 1)!;
    expect(side.colorIndex).toBe(1);
    expect(side.lockedFirst).toBe(true);
    expect(GRAPH_PALETTE).toHaveLength(4);
    expect(GRAPH_PALETTE_LIGHT).toHaveLength(4);
  });

  it("laneX 随 lane 线性递增", () => {
    expect(laneX(0)).toBeLessThan(laneX(1));
    expect(laneX(2) - laneX(1)).toBe(laneX(1) - laneX(0));
  });

  it("节点外缘能塞进列距内（相邻列不粘连）", () => {
    const outer = NODE_R + NODE_STROKE / 2;
    expect(outer).toBeLessThan(LANE_STEP / 2);
    expect(LANE_STEP - outer).toBeGreaterThanOrEqual(5);
  });
});

describe("windowCols / graphWidth", () => {
  it("窄窗口只按窗口内的节点与线段算宽", () => {
    const rows = [c("b", ["base"]), c("c", ["base"]), c("base")];
    const g = computeGraph(rows);
    expect(windowCols(g, 0, 0)).toBe(1);
    expect(windowCols(g, 0, 1)).toBe(2); // 侧分支线跨到 lane 1
    expect(windowCols(g, 1, 2)).toBe(2);

    const linear = [c("a", ["b"]), c("b", ["c"]), c("c")];
    const gl = computeGraph(linear);
    expect(windowCols(gl, 0, 2)).toBe(1);
  });

  it("长边折叠后中间窗口列宽收窄为 1，箭头行保底包含箭头列", () => {
    const rows = [
      c("merge", ["m30", "old-feat"]),
      ...Array.from({ length: 29 }, (_, i) => c(`m${30 - i}`, [`m${29 - i}`])),
      c("m1", ["base"]),
      c("old-feat", ["base"]),
      c("base"),
    ];
    const g = computeGraph(rows);
    expect(g.arrows).toHaveLength(2);
    expect(windowCols(g, 3, 28)).toBe(1);
    expect(windowCols(g, 0, 2)).toBe(2);
    expect(windowCols(g, 29, 32)).toBe(2);
  });

  it("graphWidth 有 96px 下限（覆盖到 4 列），之后线性增长", () => {
    expect(graphWidth(1)).toBe(96);
    expect(graphWidth(4)).toBe(96); // (4+1)*18 = 90，被下限托住
    expect(graphWidth(5)).toBe(6 * LANE_STEP);
    expect(graphWidth(20)).toBe(21 * LANE_STEP);
  });
});

describe("pathCurve", () => {
  it("同一列 → 直线", () => {
    const g = pathCurve(20, 0, 20, 20, true);
    expect(g.move).toEqual([20, 0]);
    expect(g.to).toEqual([20, 20]);
    expect(g.c1).toEqual([20, 0]);
    expect(g.c2).toEqual([20, 20]);
  });

  it("lockedFirst=true：肘部贴子提交（起点）", () => {
    const g = pathCurve(20, 0, 38, 52, true);
    const off = 52 * 0.38;
    expect(g.c1).toEqual([20, off]);
    expect(g.c2).toEqual([38, off]);
    expect(g.to).toEqual([38, 52]);
  });

  it("lockedFirst=false：肘部贴父提交（终点）", () => {
    const g = pathCurve(38, 0, 20, 52, false);
    const off = 52 * 0.38;
    expect(g.c1).toEqual([38, 52 - off]);
    expect(g.c2).toEqual([20, 52 - off]);
    expect(g.to).toEqual([20, 52]);
  });

  it("短边保底 14px 控制点偏移", () => {
    const g = pathCurve(20, 0, 38, 10, true);
    expect(g.c1[1]).toBe(14);
    expect(g.c2[1]).toBe(14);
  });

  it("x 坐标原样透传（切线沿列方向）", () => {
    const g = pathCurve(11, 0, 77, 40, true);
    expect(g.c1[0]).toBe(11);
    expect(g.c2[0]).toBe(77);
  });
});
