// 图谱布局异步 Hook：小批量提交同步直算（零延迟），大批量提交交由单实例 Web Worker 计算，
// 通过 requestId 丢弃过时结果，避免数万提交翻页或筛选时阻塞主线程。
import { useEffect, useMemo, useRef, useState } from "react";
import type { CommitEntry } from "../lib/types";
import type { GraphLayoutOptions } from "./layoutAlgorithm";
import { computeGraph, type Graph } from "./lane";
import type { GraphWorkerRequest, GraphWorkerResponse } from "./graphWorker";

/** 超过该提交数时启用 Web Worker 异步计算；低于等于该阈值直接主线程同步算 */
export const WORKER_THRESHOLD = 300;

const EMPTY_GRAPH: Graph = {
  nodes: new Map(),
  paths: [],
  arrows: [],
  laneCount: 1,
};

let sharedWorker: Worker | null = null;
let workerFailed = false;

function getSharedWorker(): Worker | null {
  if (workerFailed || typeof Worker === "undefined") return null;
  if (!sharedWorker) {
    try {
      sharedWorker = new Worker(new URL("./graphWorker.ts", import.meta.url), {
        type: "module",
      });
    } catch {
      workerFailed = true;
      return null;
    }
  }
  return sharedWorker;
}

export function shouldUseGraphWorker(commitCount: number): boolean {
  return commitCount > WORKER_THRESHOLD && typeof Worker !== "undefined" && !workerFailed;
}

export function useGraphLayout(
  commits: CommitEntry[],
  options?: GraphLayoutOptions,
): Graph {
  const hasMore = Boolean(options?.hasMore);
  const useWorker = shouldUseGraphWorker(commits.length);

  // 小批量或无 Worker 环境：同步计算，保持零帧延迟
  const syncGraph = useMemo(() => {
    if (commits.length === 0) return EMPTY_GRAPH;
    if (useWorker) return null;
    return computeGraph(commits, { hasMore });
  }, [commits, hasMore, useWorker]);

  const [asyncGraph, setAsyncGraph] = useState<Graph>(EMPTY_GRAPH);
  const requestIdRef = useRef(0);

  useEffect(() => {
    if (!useWorker || commits.length === 0) return;

    const worker = getSharedWorker();
    if (!worker) {
      // Worker 初始化失败时优雅退回同步计算
      setAsyncGraph(computeGraph(commits, { hasMore }));
      return;
    }

    const requestId = ++requestIdRef.current;

    const onMessage = (event: MessageEvent<GraphWorkerResponse>) => {
      if (event.data.requestId !== requestId) return;
      setAsyncGraph(event.data.graph);
    };

    const onError = () => {
      if (requestIdRef.current !== requestId) return;
      workerFailed = true;
      setAsyncGraph(computeGraph(commits, { hasMore }));
    };

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    const req: GraphWorkerRequest = {
      requestId,
      commits,
      options: { hasMore },
    };
    worker.postMessage(req);

    return () => {
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
    };
  }, [commits, hasMore, useWorker]);

  return syncGraph ?? asyncGraph;
}
