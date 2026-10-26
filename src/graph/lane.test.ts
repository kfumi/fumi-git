import { describe, expect, it } from "vitest";
import {
  computeGraph,
  edgeCurve,
  graphWidth,
  laneX,
  windowCols,
  BRANCH_PALETTE,
  BEND_MAX,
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

describe("computeGraph", () => {
  it("线性历史：全部占 lane 0", () => {
    const g = computeGraph([c("c", ["b"]), c("b", ["a"]), c("a")]);
    expect(lanesOf(g, ["a", "b", "c"])).toEqual([0, 0, 0]);
    expect(g.laneCount).toBe(1);
    expect(g.edges.map((e) => [e.r1, e.l1, e.r2, e.l2])).toEqual([
      [0, 0, 1, 0],
      [1, 0, 2, 0],
    ]);
  });

  it("分叉：两个子提交分占两 lane 后汇回父辈", () => {
    // 拓扑序（最新在前）: b、c 是 base 的两个子提交，各占一 lane，边汇回 base
    const g = computeGraph([c("b", ["base"]), c("c", ["base"]), c("base")]);
    expect(lanesOf(g, ["b", "c", "base"])).toEqual([0, 1, 0]);
    expect(g.laneCount).toBe(2);
    // b（row0，lane0）的边续在 lane0；c（row1，lane1）的边弯回 lane0
    expect(g.edges.find((e) => e.r1 === 0)).toMatchObject({ r2: 2, l2: 0 });
    expect(g.edges.find((e) => e.r1 === 1)).toMatchObject({ r2: 2, l2: 0 });
  });

  it("合并：first parent 原地接棒，其余 parent 另开 lane", () => {
    // 拓扑序（children 先）: merge → main 侧 → feat2 → feat1 → base
    const g = computeGraph([
      c("merge", ["mainSide", "feat2"]),
      c("mainSide", ["base"]),
      c("feat2", ["feat1"]),
      c("feat1", ["base"]),
      c("base"),
    ]);
    expect(lanesOf(g, ["merge", "mainSide"])).toEqual([0, 0]);
    // feat 支线稳定占 lane 1，全程不横移
    expect(lanesOf(g, ["feat2", "feat1"])).toEqual([1, 1]);
    expect(g.nodes.get("base")!.lane).toBe(0);
    expect(g.laneCount).toBe(2);
    expect(g.edges.find((e) => e.r1 === 0 && e.r2 === 2)).toMatchObject({ l1: 0, l2: 1 });
  });

  it("空槽复用：列号终身稳定，后续线不再被挤到新列（旧实现 splice 压缩会一路膨胀）", () => {
    // 真实 codeMUX 案例的形状：m 预留 p 与 tip，z 线又预留 p
    const g = computeGraph([
      c("m", ["p", "tip"]),
      c("z1", ["z2"]),
      c("z2", ["z3"]),
      c("z3", ["p"]),
      c("p", ["base"]),
      c("base"),
      c("u1", ["u2"]),
      c("u2"),
    ]);
    expect(lanesOf(g, ["m", "p", "base", "u1", "u2"])).toEqual([0, 0, 0, 0, 0]);
    // z 线避开被占的 0，稳定占 lane 1
    expect(lanesOf(g, ["z1", "z3"])).toEqual([1, 1]);
    expect(g.laneCount).toBe(2);
  });

  it("父提交不在可见集（被过滤）→ 沿本列画虚线 stub，不新开列", () => {
    const g = computeGraph([c("b", ["a"]), c("c")]); // a 被过滤掉
    expect(g.nodes.get("b")!.lane).toBe(0);
    const e = g.edges.find((x) => x.r1 === 0)!;
    expect(e.pending).toBe(true);
    expect(e.r2).toBe(2); // commits.length（列表底部之下）
    expect(e.l2).toBe(e.l1); // 不新开列
    // 空槽可复用 → c 落回 lane 0
    expect(g.nodes.get("c")!.lane).toBe(0);
    expect(g.laneCount).toBe(1);
  });

  it("lane 泄漏回归：不可见的父提交不得钉住槽位（搜索过滤会把列数炸开）", () => {
    // 主干 s0→s4，每个提交的父提交都被过滤掉（模拟搜索命中稀疏）
    const spine = Array.from({ length: 5 }, (_, i) => c(`s${i}`, i + 1 < 5 ? [`s${i + 1}`] : []));
    const g = computeGraph(spine);
    // 若不可见 parent 占列，这里会退化成每提交一列（5 列）
    expect(g.laneCount).toBe(1);
    expect(lanesOf(g, ["s0", "s1", "s2", "s3", "s4"])).toEqual([0, 0, 0, 0, 0]);
  });

  it("混合：可见与不可见父提交混排时，可见的仍能正常分列", () => {
    const g = computeGraph([
      c("m", ["a", "gone"]), // gone 不可见 → 不占列
      c("a", ["base"]),
      c("base"),
    ]);
    expect(g.nodes.get("m")!.lane).toBe(0);
    expect(g.nodes.get("a")!.lane).toBe(0);
    expect(g.laneCount).toBe(1);
    expect(g.edges.filter((e) => e.pending)).toHaveLength(1);
  });

  it("laneX 随 lane 线性递增", () => {
    expect(laneX(0)).toBeLessThan(laneX(1));
    expect(laneX(2) - laneX(1)).toBe(laneX(1) - laneX(0));
  });

  it("节点外缘能塞进列距内（相邻列不粘连）", () => {
    const outer = NODE_R + NODE_STROKE / 2;
    expect(outer).toBeLessThan(LANE_STEP / 2);
    // 同时要留出呼吸感：列距明显大于节点外缘，避免密集成一片
    expect(LANE_STEP - outer).toBeGreaterThanOrEqual(5);
  });

  it("颜色按列号取：同一列同色，不同列不同色", () => {
    const g = computeGraph([c("b", ["base"]), c("c", ["base"]), c("base")]);
    const [b, c2] = [g.nodes.get("b")!, g.nodes.get("c")!];
    expect(b.color).toBe(BRANCH_PALETTE[0]);
    expect(c2.color).toBe(BRANCH_PALETTE[1]);
    expect(g.nodes.get("base")!.color).toBe(b.color); // 同列同色
  });

  it("连线取父提交列色：merge 的第二 parent 从父节点颜色开始", () => {
    const g = computeGraph([
      c("merge", ["base", "feat"]),
      c("feat", ["base"]),
      c("base"),
    ]);
    const toBase = g.edges.find((e) => e.r1 === 0 && e.r2 === 2)!;
    const toFeat = g.edges.find((e) => e.r1 === 0 && e.r2 === 1)!;
    expect(toBase.color).toBe(g.nodes.get("base")!.color);
    expect(toFeat.color).toBe(g.nodes.get("feat")!.color);
    expect(toFeat.color).not.toBe(g.nodes.get("merge")!.color);
  });
});

describe("windowCols / graphWidth", () => {
  const ids = (rows: CommitEntry[]) => (r: number) => rows[r]?.id;

  it("窄窗口只按窗口内的列算宽度，不被全局最宽处撑开", () => {
    // 前 3 行都在 lane 0（当前分支），深层才扇出到 lane 4
    const rows = [
      c("a", ["b"]),
      c("b", ["c"]),
      c("c", ["d"]),
      c("d", ["e"]),
      c("e", ["f"]),
      c("f"),
    ];
    const g = computeGraph(rows);
    expect(g.laneCount).toBe(1);

    // 人为造一条深层分叉，让全局 laneCount 变大
    const wide = [
      c("a", ["b"]),
      c("b", ["c"]),
      c("c", ["d"]),
      c("x1", ["x2"]),
      c("x2", ["d"]),
      c("d", ["e"]),
      c("y1", ["y2"]),
      c("y2", ["y3"]),
      c("y3", ["d"]),
      c("e"),
    ];
    const gw = computeGraph(wide);
    expect(gw.laneCount).toBe(2);

    // 窗口 [0,2] 只覆盖 lane 0 → 1 列；窗口含深层分叉 → 2 列
    expect(windowCols(gw, 0, 2, ids(wide))).toBe(1);
    expect(windowCols(gw, 3, 4, ids(wide))).toBe(2);
  });

  it("跨列的边在其跨越的每一行都计入两端列（曲线连续扫过中间 x）", () => {
    const rows = [c("m", ["base", "f"]), c("f", ["base"]), c("base")];
    const g = computeGraph(rows);
    // m 在 lane 0、f 在 lane 1，边 m→f 跨越 row1 → 该行有墨到 lane 1
    expect(windowCols(g, 1, 1, ids(rows))).toBe(2);
  });

  it("graphWidth 有 96px 下限（覆盖到 4 列），之后线性增长", () => {
    expect(graphWidth(1)).toBe(96);
    expect(graphWidth(4)).toBe(96); // (4+1)*18 = 90，被下限托住
    expect(graphWidth(5)).toBe(6 * LANE_STEP);
    expect(graphWidth(20)).toBe(21 * LANE_STEP);
  });
});

describe("edgeCurve", () => {
  it("同一列 → 直线", () => {
    const g = edgeCurve(20, 0, 20, 20);
    expect(g.move).toEqual([20, 0]);
    expect(g.to).toEqual([20, 20]);
    expect(g.pre).toBeUndefined();
    expect(g.post).toBeUndefined();
  });

  it("向右换道：肘部贴子提交，之后沿目标列垂直走到父提交", () => {
    const g = edgeCurve(20, 0, 38, 52);
    expect(g.c1[0]).toBe(20);
    expect(g.c2[0]).toBe(38);
    expect(g.c1[1]).toBeCloseTo(38 * 0.38);
    expect(g.to[1]).toBe(38); // 肘部在起点 38px 内完成
    expect(g.post).toEqual([38, 52]); // 剩余路程是直线
  });

  it("向左并回：先垂直走，最后在父提交附近拐回目标列", () => {
    const g = edgeCurve(38, 0, 20, 52);
    expect(g.pre).toEqual([38, 14]); // 52 - 38
    expect(g.c1[1]).toBeCloseTo(14 + 38 * 0.38);
    expect(g.c2[1]).toBeCloseTo(14 + 38 * 0.38);
    expect(g.to).toEqual([20, 52]);
    expect(g.post).toBeUndefined();
  });

  it("短边：整条边就是一段贝塞尔，没有多余直线段", () => {
    const g = edgeCurve(20, 0, 38, 20);
    expect(g.c1[1]).toBe(14); // 保底 14px，但不超过边高
    expect(g.c2[1]).toBe(14);
    expect(g.pre).toBeUndefined();
    expect(g.post).toBeUndefined();
  });

  it("长边：横向位移只在起点 38px 内完成，不会斜贯整屏", () => {
    const long = edgeCurve(20, 0, 64, 600);
    expect(long.c1[1]).toBeCloseTo(38 * 0.38);
    expect(long.c2[1]).toBeCloseTo(38 * 0.38);
    expect(long.to).toEqual([64, 38]);
    expect(long.post).toEqual([64, 600]);
    // 若不拆段，单段贝塞尔的横移会摊到整条 600px 边上——实测参考图里就是这样跑偏的
    expect(600).toBeGreaterThan(BEND_MAX * 10);
  });

  it("向上绘制（Δy 为负）时肘部方向相应翻转", () => {
    const g = edgeCurve(20, 100, 38, 0);
    expect(g.to).toEqual([38, 62]);
    expect(g.post).toEqual([38, 0]);
    expect(g.c1[1]).toBeCloseTo(100 - 38 * 0.38);
  });

  it("x 坐标原样透传（切线沿列方向）", () => {
    const g = edgeCurve(11, 0, 77, 40);
    expect(g.c1[0]).toBe(11);
    expect(g.c2[0]).toBe(77);
  });
});
