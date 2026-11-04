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

interface LaneConnection {
  target: LayoutVertex;
  branch: LayoutBranch;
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
  private nextParentIndex = 0;
  private laneIndex: number | null = null;
  private branch: LayoutBranch | null = null;
  private nextLaneIndex = 0;
  private readonly connections: Array<LaneConnection | undefined> = [];

  constructor(id: number, commitId: string) {
    this.id = id;
    this.commitId = commitId;
  }

  addParent(vertex: LayoutVertex) {
    this.parents.push(vertex);
  }

  getNextParent() {
    return this.nextParentIndex < this.parents.length
      ? this.parents[this.nextParentIndex]!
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
      (connection) => connection?.target === target && connection.branch === branch,
    );

    return connectionIndex >= 0
      ? { laneIndex: connectionIndex, rowIndex: this.id }
      : null;
  }

  reservePoint(laneIndex: number, target: LayoutVertex, branch: LayoutBranch) {
    if (laneIndex === this.nextLaneIndex) {
      this.connections[laneIndex] = { target, branch };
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
      vertex.addParent(parent);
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
) {
  const parentBranch = parentVertex.getBranch()!;
  let lastPoint = vertex.getPoint();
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

function determineNormalPath(params: {
  startAt: number;
  vertices: LayoutVertex[];
  branches: LayoutBranch[];
  availableColors: number[];
  missingParent: LayoutVertex;
}) {
  const { startAt, vertices, branches, availableColors, missingParent } = params;
  let rowIndex = startAt;
  let vertex = vertices[rowIndex]!;
  let parentVertex = vertex.getNextParent();
  let lastPoint = vertex.isNotOnBranch() ? vertex.getNextPoint() : vertex.getPoint();
  const branch = new LayoutBranch(getAvailableColor(startAt, availableColors));
  vertex.addToBranch(branch, lastPoint.laneIndex);
  vertex.reservePoint(lastPoint.laneIndex, vertex, branch);

  for (rowIndex = startAt + 1; rowIndex < vertices.length; rowIndex++) {
    if (parentVertex === null || parentVertex === missingParent) break;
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
        // 分页窗口外的 parent 没有可见节点，不能继续把线画到窗口底部。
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
  availableColors: number[];
  missingParent: LayoutVertex;
}) {
  const vertex = params.vertices[params.startAt]!;
  const parentVertex = vertex.getNextParent();
  if (parentVertex === params.missingParent) {
    vertex.registerParentProcessed();
    return;
  }

  if (
    parentVertex !== null &&
    vertex.isMerge() &&
    !vertex.isNotOnBranch() &&
    !parentVertex.isNotOnBranch()
  ) {
    determineMergePath(params.startAt, params.vertices, vertex, parentVertex);
    return;
  }

  determineNormalPath(params);
}

/**
 * 布局入口。返回每个提交的几何列号与逐行分支线段；缺父提交（分页/过滤）不产线。
 */
export function createGraphLayout(commits: readonly GraphCommit[]) {
  const { missingParent, vertices, vertexById } = createVertices(commits);
  const branches: LayoutBranch[] = [];
  const availableColors: number[] = [];
  let index = 0;

  while (index < vertices.length) {
    const vertex = vertices[index]!;
    if (vertex.getNextParent() !== null || vertex.isNotOnBranch()) {
      determinePath({ startAt: index, vertices, branches, availableColors, missingParent });
    } else {
      index++;
    }
  }

  return {
    vertices,
    vertexById,
    branchLines: branches.flatMap((branch) => branch.lines),
  };
}
