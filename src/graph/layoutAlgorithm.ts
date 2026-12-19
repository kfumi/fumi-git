// SPDX-License-Identifier: Apache-2.0
// 图谱 lane 布局 —— 移植自 ZCode Git Graph（Apache-2.0）
// 源文件：D:\project\ZCode\packages\ui\src\git-graph\layoutAlgorithm.ts
//
// 与旧实现（oil-git 等待 lane 表）的根本区别：
//   - 以「分支线」为单位向下行走，而不是给 parent 哈希预约固定列；
//   - 每一行用连接槽（nextLaneIndex）从左到右紧凑分配，因此同一条线可以在
//     不同行换列；
//   - 共享祖先由先走到的分支线定列，first-parent 主线因此能保持低位。
//
// 这是为了与参考实现逐像素一致而做的忠实移植：**不要**用「更优」写法改写
// determineMergePath / determineNormalPath / reservePoint 的控制流，输出会变。

export interface GraphCommit {
  id: string;
  parents: readonly string[];
}

export interface GraphPoint {
  laneIndex: number;
  rowIndex: number;
}

export interface BranchLineSeed {
  from: GraphPoint;
  to: GraphPoint;
  /** 分支色号（不是几何列号；几何列号在 from/to 里） */
  colorIndex: number;
  sourceId: string;
  targetId: string;
  /** 换道肘部贴子提交（true）还是贴父提交（false） */
  lockedFirst: boolean;
}

/** 父子边跨度达到此行数时折叠为 IDEA 式上下箭头，释放中间列槽 */
export const LONG_EDGE_THRESHOLD = 30;

export interface LongEdgeArrowSeed {
  /** down = 子提交端（点击跳往父提交）；up = 父提交端（点击跳往子提交） */
  direction: "down" | "up";
  rowIndex: number;
  laneIndex: number;
  colorIndex: number;
  /** 箭头所属边的子提交 id */
  sourceId: string;
  /** 箭头所属边的父提交 id */
  targetId: string;
  /** 点击后跳转的目标提交 id（down → parent，up → child） */
  jumpCommitId: string;
  /** 点击后跳转的目标行下标；父提交尚未分页加载时为 null（点击后自动翻页定位） */
  jumpRowIndex: number | null;
  /** 跨越的行数（parentRow - childRow）；父提交尚未加载时为 null */
  span: number | null;
}

export interface GraphLayoutOptions {
  /** 长边折叠阈值（行数）；默认 LONG_EDGE_THRESHOLD，传 Infinity 可关闭折叠 */
  longEdgeThreshold?: number;
  /** 是否还有未加载的更早历史（!logDone && 无前端搜索过滤）；为 true 时，距末尾 >= 阈值的缺失父提交也展示 ↓ 箭头 */
  hasMore?: boolean;
}

interface LaneConnection {
  target: LayoutVertex;
  branch: LayoutBranch;
  /** 折叠箭头端点独占槽位，不可被其他 merge 边经 getPointConnectingTo 汇入 */
  isArrow?: boolean;
}

const MISSING_PARENT_ID = -1;

class LayoutBranch {
  readonly colorIndex: number;
  readonly lines: BranchLineSeed[] = [];
  endRowIndex = 0;

  constructor(colorIndex: number) {
    this.colorIndex = colorIndex;
  }

  addLine(
    from: GraphPoint,
    to: GraphPoint,
    sourceId: string,
    targetId: string,
    lockedFirst: boolean,
  ) {
    this.lines.push({ from, to, colorIndex: this.colorIndex, sourceId, targetId, lockedFirst });
  }
}

export class LayoutVertex {
  readonly id: number;
  readonly commitId: string;
  private readonly parents: LayoutVertex[] = [];
  private readonly parentCommitIds: string[] = [];
  private nextParentIndex = 0;
  private laneIndex: number | null = null;
  private branch: LayoutBranch | null = null;
  private nextLaneIndex = 0;
  private readonly connections: Array<LaneConnection | undefined> = [];

  constructor(id: number, commitId: string) {
    this.id = id;
    this.commitId = commitId;
  }

  addParent(vertex: LayoutVertex, commitId: string) {
    this.parents.push(vertex);
    this.parentCommitIds.push(commitId);
  }

  getNextParent() {
    return this.nextParentIndex < this.parents.length
      ? this.parents[this.nextParentIndex]!
      : null;
  }

  getNextParentCommitId() {
    return this.nextParentIndex < this.parentCommitIds.length
      ? this.parentCommitIds[this.nextParentIndex]!
      : null;
  }

  registerParentProcessed() {
    this.nextParentIndex++;
  }

  isMerge() {
    return this.parents.length > 1;
  }

  isNotOnBranch() {
    return this.branch === null || this.laneIndex === null;
  }

  addToBranch(branch: LayoutBranch, laneIndex: number) {
    if (this.branch === null) {
      this.branch = branch;
      this.laneIndex = laneIndex;
    }
  }

  getBranch() {
    return this.branch;
  }

  getLaneIndex() {
    return this.laneIndex ?? 0;
  }

  getPoint(): GraphPoint {
    return { laneIndex: this.getLaneIndex(), rowIndex: this.id };
  }

  getNextPoint(): GraphPoint {
    return { laneIndex: this.nextLaneIndex, rowIndex: this.id };
  }

  getPointConnectingTo(target: LayoutVertex, branch: LayoutBranch) {
    const connectionIndex = this.connections.findIndex(
      (connection) =>
        connection &&
        !connection.isArrow &&
        connection.target === target &&
        connection.branch === branch,
    );

    return connectionIndex >= 0
      ? { laneIndex: connectionIndex, rowIndex: this.id }
      : null;
  }

  reservePoint(
    laneIndex: number,
    target: LayoutVertex,
    branch: LayoutBranch,
    isArrow = false,
  ) {
    if (laneIndex === this.nextLaneIndex) {
      this.connections[laneIndex] = { target, branch, isArrow };
      this.nextLaneIndex = laneIndex + 1;
    }
  }

  getWidthLaneIndex() {
    return this.nextLaneIndex;
  }
}

function createVertices(commits: readonly GraphCommit[]) {
  const missingParent = new LayoutVertex(MISSING_PARENT_ID, "__fumigit_missing_parent__");
  const vertices = commits.map((commit, index) => new LayoutVertex(index, commit.id));
  const vertexById = new Map(vertices.map((vertex) => [vertex.commitId, vertex]));

  for (const [index, commit] of commits.entries()) {
    const vertex = vertices[index]!;
    for (const parentId of commit.parents) {
      const parent = vertexById.get(parentId) ?? missingParent;
      vertex.addParent(parent, parentId);
    }
  }

  return { missingParent, vertices, vertexById };
}

function getAvailableColor(startAt: number, availableColors: number[]) {
  const reusableColor = availableColors.findIndex((endAt) => startAt > endAt);
  if (reusableColor >= 0) return reusableColor;
  availableColors.push(0);
  return availableColors.length - 1;
}

function determineMergePath(
  startAt: number,
  vertices: LayoutVertex[],
  vertex: LayoutVertex,
  parentVertex: LayoutVertex,
  arrows: LongEdgeArrowSeed[],
  longEdgeThreshold: number,
) {
  const parentBranch = parentVertex.getBranch()!;
  let lastPoint = vertex.getPoint();
  const span = parentVertex.id - startAt;

  // 若跨度达到长边阈值，且在阈值距离内找不到可汇入的既有连接，则折叠为上下箭头
  if (span >= longEdgeThreshold) {
    let nearJoin = false;
    const scanLimit = Math.min(vertices.length, startAt + longEdgeThreshold);
    for (let r = startAt + 1; r < scanLimit; r++) {
      if (vertices[r]!.getPointConnectingTo(parentVertex, parentBranch) !== null) {
        nearJoin = true;
        break;
      }
    }
    if (!nearJoin) {
      const downRow = startAt + 1;
      const downVertex = vertices[downRow]!;
      const downPoint = downVertex.getNextPoint();
      parentBranch.addLine(
        lastPoint,
        downPoint,
        vertex.commitId,
        parentVertex.commitId,
        lastPoint.laneIndex < downPoint.laneIndex,
      );
      downVertex.reservePoint(downPoint.laneIndex, parentVertex, parentBranch, true);
      arrows.push({
        direction: "down",
        rowIndex: downRow,
        laneIndex: downPoint.laneIndex,
        colorIndex: parentBranch.colorIndex,
        sourceId: vertex.commitId,
        targetId: parentVertex.commitId,
        jumpCommitId: parentVertex.commitId,
        jumpRowIndex: parentVertex.id,
        span,
      });

      const upRow = parentVertex.id - 1;
      const upVertex = vertices[upRow]!;
      const upPoint = upVertex.getNextPoint();
      const parentPoint = parentVertex.getPoint();
      upVertex.reservePoint(upPoint.laneIndex, parentVertex, parentBranch, true);
      parentBranch.addLine(
        upPoint,
        parentPoint,
        vertex.commitId,
        parentVertex.commitId,
        upPoint.laneIndex < parentPoint.laneIndex,
      );
      arrows.push({
        direction: "up",
        rowIndex: upRow,
        laneIndex: upPoint.laneIndex,
        colorIndex: parentBranch.colorIndex,
        sourceId: vertex.commitId,
        targetId: parentVertex.commitId,
        jumpCommitId: vertex.commitId,
        jumpRowIndex: vertex.id,
        span,
      });

      vertex.registerParentProcessed();
      return;
    }
  }

  let foundConnectionToParent = false;

  for (let rowIndex = startAt + 1; rowIndex < vertices.length; rowIndex++) {
    const currentVertex = vertices[rowIndex]!;
    const existingPoint = currentVertex.getPointConnectingTo(parentVertex, parentBranch);
    const currentPoint = existingPoint ?? currentVertex.getNextPoint();
    foundConnectionToParent = existingPoint !== null;
    parentBranch.addLine(
      lastPoint,
      currentPoint,
      vertex.commitId,
      parentVertex.commitId,
      !foundConnectionToParent && currentVertex !== parentVertex
        ? lastPoint.laneIndex < currentPoint.laneIndex
        : true,
    );
    currentVertex.reservePoint(currentPoint.laneIndex, parentVertex, parentBranch);
    lastPoint = currentPoint;
    if (foundConnectionToParent) {
      vertex.registerParentProcessed();
      break;
    }
  }
}

function appendUnloadedDownArrow(params: {
  vertex: LayoutVertex;
  lastPoint: GraphPoint;
  parentId: string;
  vertices: LayoutVertex[];
  branch: LayoutBranch;
  arrows: LongEdgeArrowSeed[];
  missingParent: LayoutVertex;
}) {
  const { vertex, lastPoint, parentId, vertices, branch, arrows, missingParent } = params;
  const downRow = vertex.id + 1;
  const downVertex = vertices[downRow];
  if (!downVertex) return downRow;
  const downPoint = downVertex.getNextPoint();
  branch.addLine(
    lastPoint,
    downPoint,
    vertex.commitId,
    parentId,
    lastPoint.laneIndex < downPoint.laneIndex,
  );
  downVertex.reservePoint(downPoint.laneIndex, missingParent, branch, true);
  arrows.push({
    direction: "down",
    rowIndex: downRow,
    laneIndex: downPoint.laneIndex,
    colorIndex: branch.colorIndex,
    sourceId: vertex.commitId,
    targetId: parentId,
    jumpCommitId: parentId,
    jumpRowIndex: null,
    span: null,
  });
  return downRow;
}

function determineNormalPath(params: {
  startAt: number;
  vertices: LayoutVertex[];
  branches: LayoutBranch[];
  arrows: LongEdgeArrowSeed[];
  availableColors: number[];
  missingParent: LayoutVertex;
  longEdgeThreshold: number;
  hasMore: boolean;
}) {
  const {
    startAt,
    vertices,
    branches,
    arrows,
    availableColors,
    missingParent,
    longEdgeThreshold,
    hasMore,
  } = params;
  let rowIndex = startAt;
  let vertex = vertices[rowIndex]!;
  let parentVertex = vertex.getNextParent();
  let lastPoint = vertex.isNotOnBranch() ? vertex.getNextPoint() : vertex.getPoint();
  const branch = new LayoutBranch(getAvailableColor(startAt, availableColors));
  vertex.addToBranch(branch, lastPoint.laneIndex);
  vertex.reservePoint(lastPoint.laneIndex, vertex, branch);

  // 起点自身指向尚未分页加载的远端父提交（距当前列表末尾 >= 阈值）：直接画 ↓ 箭头
  if (parentVertex === missingParent) {
    const parentId = vertex.getNextParentCommitId();
    if (hasMore && parentId && vertices.length - vertex.id >= longEdgeThreshold) {
      rowIndex = appendUnloadedDownArrow({
        vertex,
        lastPoint,
        parentId,
        vertices,
        branch,
        arrows,
        missingParent,
      });
    }
    vertex.registerParentProcessed();
    branch.endRowIndex = rowIndex;
    branches.push(branch);
    availableColors[branch.colorIndex] = rowIndex;
    return;
  }

  for (rowIndex = startAt + 1; rowIndex < vertices.length; rowIndex++) {
    if (parentVertex === null || parentVertex === missingParent) break;

    // 长边折叠：在当前子提交刚起步（rowIndex === vertex.id + 1）且到父提交跨度 >= 阈值时，
    // 在子端下一行放 ↓、父端上一行放 ↑，中间行不 reservePoint，释放列槽。
    const span = parentVertex.id - vertex.id;
    if (rowIndex === vertex.id + 1 && span >= longEdgeThreshold) {
      const downRow = vertex.id + 1;
      const downVertex = vertices[downRow]!;
      const downPoint = downVertex.getNextPoint();
      branch.addLine(
        lastPoint,
        downPoint,
        vertex.commitId,
        parentVertex.commitId,
        lastPoint.laneIndex < downPoint.laneIndex,
      );
      downVertex.reservePoint(downPoint.laneIndex, parentVertex, branch, true);
      arrows.push({
        direction: "down",
        rowIndex: downRow,
        laneIndex: downPoint.laneIndex,
        colorIndex: branch.colorIndex,
        sourceId: vertex.commitId,
        targetId: parentVertex.commitId,
        jumpCommitId: parentVertex.commitId,
        jumpRowIndex: parentVertex.id,
        span,
      });

      const upRow = parentVertex.id - 1;
      const upVertex = vertices[upRow]!;
      const upPoint = upVertex.getNextPoint();
      upVertex.reservePoint(upPoint.laneIndex, parentVertex, branch, true);
      arrows.push({
        direction: "up",
        rowIndex: upRow,
        laneIndex: upPoint.laneIndex,
        colorIndex: branch.colorIndex,
        sourceId: vertex.commitId,
        targetId: parentVertex.commitId,
        jumpCommitId: vertex.commitId,
        jumpRowIndex: vertex.id,
        span,
      });

      const parentPoint = !parentVertex.isNotOnBranch()
        ? parentVertex.getPoint()
        : parentVertex.getNextPoint();
      branch.addLine(
        upPoint,
        parentPoint,
        vertex.commitId,
        parentVertex.commitId,
        upPoint.laneIndex < parentPoint.laneIndex,
      );
      parentVertex.reservePoint(parentPoint.laneIndex, parentVertex, branch);
      lastPoint = parentPoint;
      rowIndex = parentVertex.id;

      vertex.registerParentProcessed();
      const parentWasAlreadyOnBranch = !parentVertex.isNotOnBranch();
      parentVertex.addToBranch(branch, parentPoint.laneIndex);
      vertex = parentVertex;
      parentVertex = vertex.getNextParent();
      if (parentVertex === missingParent) {
        const missingId = vertex.getNextParentCommitId();
        if (hasMore && missingId && vertices.length - vertex.id >= longEdgeThreshold) {
          rowIndex = appendUnloadedDownArrow({
            vertex,
            lastPoint,
            parentId: missingId,
            vertices,
            branch,
            arrows,
            missingParent,
          });
        }
        vertex.registerParentProcessed();
        break;
      }
      if (parentVertex === null || parentWasAlreadyOnBranch) break;
      continue;
    }

    const currentVertex = vertices[rowIndex]!;
    const currentPoint =
      parentVertex === currentVertex && !parentVertex.isNotOnBranch()
        ? currentVertex.getPoint()
        : currentVertex.getNextPoint();
    branch.addLine(
      lastPoint,
      currentPoint,
      vertex.commitId,
      parentVertex.commitId,
      lastPoint.laneIndex < currentPoint.laneIndex,
    );
    currentVertex.reservePoint(currentPoint.laneIndex, parentVertex, branch);
    lastPoint = currentPoint;
    if (parentVertex === currentVertex) {
      vertex.registerParentProcessed();
      const parentWasAlreadyOnBranch = !parentVertex.isNotOnBranch();
      parentVertex.addToBranch(branch, currentPoint.laneIndex);
      vertex = parentVertex;
      parentVertex = vertex.getNextParent();
      if (parentVertex === missingParent) {
        // 分页窗口外的 parent 尚无可见节点；若距末尾已达长边阈值且后面还有历史，
        // 预先画 ↓ 箭头（未来加载后必然折叠），点击可自动翻页定位。
        const missingId = vertex.getNextParentCommitId();
        if (hasMore && missingId && vertices.length - vertex.id >= longEdgeThreshold) {
          rowIndex = appendUnloadedDownArrow({
            vertex,
            lastPoint,
            parentId: missingId,
            vertices,
            branch,
            arrows,
            missingParent,
          });
        }
        vertex.registerParentProcessed();
        break;
      }
      if (parentVertex === null || parentWasAlreadyOnBranch) break;
    }
  }

  branch.endRowIndex = rowIndex;
  branches.push(branch);
  availableColors[branch.colorIndex] = rowIndex;
}

function determinePath(params: {
  startAt: number;
  vertices: LayoutVertex[];
  branches: LayoutBranch[];
  arrows: LongEdgeArrowSeed[];
  availableColors: number[];
  missingParent: LayoutVertex;
  longEdgeThreshold: number;
  hasMore: boolean;
}) {
  const vertex = params.vertices[params.startAt]!;
  const parentVertex = vertex.getNextParent();
  if (parentVertex === params.missingParent) {
    if (params.hasMore && params.vertices.length - vertex.id >= params.longEdgeThreshold) {
      determineNormalPath(params);
      return;
    }
    vertex.registerParentProcessed();
    return;
  }

  if (
    parentVertex !== null &&
    vertex.isMerge() &&
    !vertex.isNotOnBranch() &&
    !parentVertex.isNotOnBranch()
  ) {
    determineMergePath(
      params.startAt,
      params.vertices,
      vertex,
      parentVertex,
      params.arrows,
      params.longEdgeThreshold,
    );
    return;
  }

  determineNormalPath(params);
}

/**
 * 布局入口。返回每个提交的几何列号、逐行分支线段与长边折叠箭头；缺父提交（分页/过滤）不产线
 * （当 hasMore 为 true 且距当前列表末尾 >= 阈值时，提前在子端画 ↓ 箭头供点击翻页跳转）。
 */
export function createGraphLayout(
  commits: readonly GraphCommit[],
  options?: GraphLayoutOptions,
) {
  const longEdgeThreshold = options?.longEdgeThreshold ?? LONG_EDGE_THRESHOLD;
  const hasMore = options?.hasMore ?? false;
  const { missingParent, vertices, vertexById } = createVertices(commits);
  const branches: LayoutBranch[] = [];
  const arrows: LongEdgeArrowSeed[] = [];
  const availableColors: number[] = [];
  let index = 0;

  while (index < vertices.length) {
    const vertex = vertices[index]!;
    if (vertex.getNextParent() !== null || vertex.isNotOnBranch()) {
      determinePath({
        startAt: index,
        vertices,
        branches,
        arrows,
        availableColors,
        missingParent,
        longEdgeThreshold,
        hasMore,
      });
    } else {
      index++;
    }
  }

  return {
    vertices,
    vertexById,
    branchLines: branches.flatMap((branch) => branch.lines),
    arrows,
  };
}
