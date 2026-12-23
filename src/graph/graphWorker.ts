// 提交图谱布局 Web Worker：将大仓库的 branch-walk 布局计算移出主线程，避免滚动/翻页卡顿。
import type { CommitEntry } from "../lib/types";
import type { GraphLayoutOptions } from "./layoutAlgorithm";
import { computeGraph, type Graph } from "./lane";

export interface GraphWorkerRequest {
  requestId: number;
  commits: CommitEntry[];
  options?: GraphLayoutOptions;
}

export interface GraphWorkerResponse {
  requestId: number;
  graph: Graph;
}

self.onmessage = (event: MessageEvent<GraphWorkerRequest>) => {
  const { requestId, commits, options } = event.data;
  const graph = computeGraph(commits, options);
  const response: GraphWorkerResponse = { requestId, graph };
  self.postMessage(response);
};
