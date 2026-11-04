// 图谱适配层：把 layoutAlgorithm 的 branch-walk 结果换成 Canvas 需要的
// 节点与逐行 segment 几何。纯函数，规则见 docs/design/ui-spec.md 的图谱条目。
//
// 与 ZCode 的对应关系：
//   - 节点列号 = vertex.getLaneIndex()；节点色按列号取 4 色循环；
//   - 分支线 = branchLines（每段最多一行高）；线色按分支色号取 4 色循环；
//   - lockedFirst 决定一段线在子提交端还是父提交端拐弯。
// 父提交不在可见集（分页/搜索过滤）时不产线——与 ZCode 一致，不再画虚线 stub。

import type { CommitEntry } from "../lib/types";
import { createGraphLayout } from "./layoutAlgorithm";

/** 4 色循环，顺序对齐 ZCode 的 descendant / renamed / added / modified（深色）。 */
export const GRAPH_PALETTE = ["#FF8A30", "#4099FF", "#46BF72", "#FF8A30"];
/** 浅色主题取 ZCode 的 light 值；第 1、4 位同为琥珀是参考实现原样。 */
export const GRAPH_PALETTE_LIGHT = ["#E07B00", "#0B7FFF", "#1E8A3E", "#E07B00"];

export const LANE_STEP = 18;
export const GRAPH_PAD = 16;
/** 连线：2px；深色 55%（ZCode 同参数），浅色 90%（55% 在浅底上会灰得看不清） */
export const LINE_W = 2;
export const LINE_ALPHA = 0.55;
export const LINE_ALPHA_LIGHT = 0.9;
/** 节点半径：实心填充 r=4 + 2px 页面底色描边，外缘 10px */
export const NODE_R = 4;
export const NODE_STROKE = 2;
/** 选中节点：本体略放大 + 同色细环（1px） */
export const SELECTED_NODE_R = 4.25;
export const SELECTED_RING_R = 5.5;
export const SELECTED_RING_ALPHA = 0.85;
export const SELECTED_RING_ALPHA_LIGHT = 1;

export interface GraphNode {
  lane: number;
  /** 该节点所在行（= commits 下标） */
  row: number;
  /** 列号取色：GRAPH_PALETTE[lane % 4] */
  colorIndex: number;
}

export interface GraphPath {
  /** 段起点行（子方向） */
  fromRow: number;
  fromLane: number;
  /** 段终点行（父方向）；branch-walk 的每段都是相邻两行 */
  toRow: number;
  toLane: number;
  /** 分支色号取色，与几何列号无关 */
  colorIndex: number;
  /** 换道肘部贴子提交（true）还是贴父提交（false） */
  lockedFirst: boolean;
}

export interface Graph {
  nodes: Map<string, GraphNode>;
  paths: GraphPath[];
  laneCount: number;
}

export function laneX(lane: number): number {
  return GRAPH_PAD + lane * LANE_STEP;
}

/** 图谱列宽：随列数自适应（下限 96px） */
export function graphWidth(cols: number): number {
  return Math.max(96, (cols + 1) * LANE_STEP);
}

/**
 * 某段行区间内「有墨」的最大列号（返回列数）。
 *
 * 逐行 segment 让窗口内每一行都可能有墨，不能只按节点算；窗口上下各留缓冲
 * 后，列宽只在真实扇出变化时跳变。
 */
export function windowCols(graph: Graph, firstRow: number, lastRow: number): number {
  let max = 0;
  for (const p of graph.paths) {
    if (p.toRow < firstRow || p.fromRow > lastRow) continue;
    if (p.fromLane > max) max = p.fromLane;
    if (p.toLane > max) max = p.toLane;
  }
  for (const n of graph.nodes.values()) {
    if (n.row < firstRow || n.row > lastRow) continue;
    if (n.lane > max) max = n.lane;
  }
  return max + 1;
}

export interface PathCurve {
  move: [number, number];
  c1: [number, number];
  c2: [number, number];
  to: [number, number];
}

/**
 * 一段分支线的贝塞尔控制点（移植 ZCode `buildEdgePath`）：
 *   - 同一列 → 直线；
 *   - lockedFirst !== false → 肘部贴子提交（起点），控制点取 y1 + offset；
 *   - lockedFirst === false → 肘部贴父提交（终点），控制点取 y2 - offset；
 *   - offset = max(14, |dy| * 0.38)。
 *
 * 每段只有一行高，因此这里不需要旧实现的长边拆段（pre/post）。
 */
export function pathCurve(
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  lockedFirst: boolean,
): PathCurve {
  if (x1 === x2) {
    return { move: [x1, y1], c1: [x1, y1], c2: [x1, y2], to: [x1, y2] };
  }

  const offset = Math.max(14, Math.abs(y2 - y1) * 0.38);
  if (lockedFirst === false) {
    return {
      move: [x1, y1],
      c1: [x1, y2 - offset],
      c2: [x2, y2 - offset],
      to: [x2, y2],
    };
  }
  return {
    move: [x1, y1],
    c1: [x1, y1 + offset],
    c2: [x2, y1 + offset],
    to: [x2, y2],
  };
}

export function computeGraph(commits: CommitEntry[]): Graph {
  const model = createGraphLayout(commits);
  const nodes = new Map<string, GraphNode>();

  model.vertices.forEach((vertex) => {
    const lane = vertex.getLaneIndex();
    nodes.set(vertex.commitId, { lane, row: vertex.id, colorIndex: lane % GRAPH_PALETTE.length });
  });

  const paths: GraphPath[] = model.branchLines.map((line) => ({
    fromRow: line.from.rowIndex,
    fromLane: line.from.laneIndex,
    toRow: line.to.rowIndex,
    toLane: line.to.laneIndex,
    colorIndex: line.colorIndex % GRAPH_PALETTE.length,
    lockedFirst: line.lockedFirst,
  }));

  // 列数取节点行、每行连接槽宽度、线段端点的最大值；至少 1 列。
  let maxLane = 0;
  for (const node of nodes.values()) maxLane = Math.max(maxLane, node.lane);
  for (const vertex of model.vertices) {
    maxLane = Math.max(maxLane, vertex.getWidthLaneIndex() - 1);
  }
  for (const path of paths) maxLane = Math.max(maxLane, path.fromLane, path.toLane);

  return { nodes, paths, laneCount: Math.max(1, maxLane + 1) };
}
