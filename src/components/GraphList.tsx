// 中央提交图谱列表：虚拟滚动行 + 视口 Canvas 曲线层（票 02/03）
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { GitCommitHorizontal } from "lucide-react";
import {
  computeGraph,
  graphWidth,
  laneX,
  pathCurve,
  windowCols,
  GRAPH_PALETTE,
  GRAPH_PALETTE_LIGHT,
  LINE_ALPHA,
  LINE_ALPHA_LIGHT,
  LINE_W,
  NODE_R,
  NODE_STROKE,
  SELECTED_NODE_R,
  SELECTED_RING_ALPHA,
  SELECTED_RING_ALPHA_LIGHT,
  SELECTED_RING_R,
  type Graph,
} from "../graph/lane";
import { filterCommits, useRepo } from "../stores/repo";
import { useTheme } from "../theme";
import { logFilterActive } from "../lib/filterMenu";
import { absTime, avatarColor, relTime } from "../lib/format";
import { classifyRef, isRealBranchRef } from "../lib/refs";
import type { CommitEntry } from "../lib/types";
import { RefChips } from "./RefChips";
import { ContextMenu } from "./ContextMenu";
import {
  commitMenu as buildCommitMenu,
  detachedHead,
  type CommitMenuActions,
  type CommitTarget,
} from "../lib/menus";

export const ROW_H = 52;

function CanvasGraph({
  graph,
  rows,
  scrollTop,
  viewportH,
  cols,
  selectedId,
}: {
  graph: Graph;
  rows: CommitEntry[];
  scrollTop: number;
  viewportH: number;
  /** 视口内实际用到的列数（由 GraphList 算好传入，决定画布宽度） */
  cols: number;
  selectedId: string | null;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const resolvedTheme = useTheme((s) => s.resolved);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || viewportH <= 0) return;
    const dpr = window.devicePixelRatio || 1;
    const graphW = graphWidth(cols);
    canvas.width = graphW * dpr;
    canvas.height = Math.max(viewportH, 1) * dpr;
    canvas.style.width = `${graphW}px`;
    canvas.style.height = `${Math.max(viewportH, 1)}px`;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const style = getComputedStyle(document.documentElement);
    const bg = style.getPropertyValue("--bg").trim() || "#0C0D11";
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, graphW, viewportH);

    const rowCount = rows.length;
    const y = (row: number) => row * ROW_H + ROW_H / 2 - scrollTop;
    const firstRow = Math.max(0, Math.floor(scrollTop / ROW_H) - 2);
    const lastRow = Math.min(rowCount - 1, Math.ceil((scrollTop + viewportH) / ROW_H) + 2);

    // 连线：深色 55% / 浅色 90%，2px。branch-walk 的每条分支线最多一行高，
    // 换道在行内完成；lockedFirst 决定肘部贴子提交还是贴父提交。
    // 颜色走主题的 4 色循环：路径按分支色号，节点按列号（ZCode 规则）。
    const light = resolvedTheme === "light";
    const palette = light ? GRAPH_PALETTE_LIGHT : GRAPH_PALETTE;
    ctx.lineWidth = LINE_W;
    ctx.globalAlpha = light ? LINE_ALPHA_LIGHT : LINE_ALPHA;
    for (const p of graph.paths) {
      if (p.fromRow > lastRow || p.toRow < firstRow) continue;
      const c = pathCurve(
        laneX(p.fromLane),
        y(p.fromRow),
        laneX(p.toLane),
        y(p.toRow),
        p.lockedFirst,
      );
      ctx.strokeStyle = palette[p.colorIndex % palette.length];
      ctx.beginPath();
      ctx.moveTo(c.move[0], c.move[1]);
      ctx.bezierCurveTo(c.c1[0], c.c1[1], c.c2[0], c.c2[1], c.to[0], c.to[1]);
      ctx.stroke();
    }
    ctx.globalAlpha = 1;

    // 节点：列色实心 + 2px 页面底色描边，连线干净地止于节点外缘；
    // 选中 = 本体略放大 + 同色细环（ZCode 画法），不改变节点颜色。
    for (let row = firstRow; row <= lastRow; row++) {
      const commit = rows[row];
      if (!commit) continue;
      const node = graph.nodes.get(commit.id);
      if (!node) continue;
      const color = palette[node.colorIndex % palette.length];
      const x = laneX(node.lane);
      const cy = y(row);
      const selected = commit.id === selectedId;

      ctx.beginPath();
      ctx.arc(x, cy, selected ? SELECTED_NODE_R : NODE_R, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
      ctx.strokeStyle = bg;
      ctx.lineWidth = NODE_STROKE;
      ctx.stroke();

      if (selected) {
        ctx.beginPath();
        ctx.arc(x, cy, SELECTED_RING_R, 0, Math.PI * 2);
        ctx.globalAlpha = light ? SELECTED_RING_ALPHA_LIGHT : SELECTED_RING_ALPHA;
        ctx.strokeStyle = color;
        ctx.lineWidth = 1;
        ctx.stroke();
        ctx.globalAlpha = 1;
      }
    }
  }, [graph, rows, scrollTop, viewportH, cols, selectedId, resolvedTheme]);

  return (
    <canvas
      ref={canvasRef}
      style={{
        position: "sticky",
        top: 0,
        left: 0,
        // 画在行底色之上：选中/悬停底色不能把节点和选中环染淡
        zIndex: 2,
        pointerEvents: "none",
        display: "block",
      }}
    />
  );
}

export function GraphList() {
  const commits = useRepo((s) => s.commits);
  const filter = useRepo((s) => s.filter);
  const logFilter = useRepo((s) => s.logFilter);
  const resetLogFilters = useRepo((s) => s.resetLogFilters);
  const selectedId = useRepo((s) => s.selectedId);
  const select = useRepo((s) => s.select);
  const loadMore = useRepo((s) => s.loadMore);
  const mainTab = useRepo((s) => s.mainTab);
  const savedScrollTop = useRepo((s) => s.graphScrollTop);
  const setSavedScrollTop = useRepo((s) => s.setGraphScrollTop);
  const metaPath = useRepo((s) => s.meta?.path ?? null);
  const scrollToId = useRepo((s) => s.scrollToId);
  const scrollNonce = useRepo((s) => s.scrollNonce);
  const checkout = useRepo((s) => s.checkout);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const resetBranchTo = useRepo((s) => s.resetBranchTo);
  const cherryPickFlow = useRepo((s) => s.cherryPickFlow);
  const revertFlow = useRepo((s) => s.revertFlow);
  const mergeBranchFlow = useRepo((s) => s.mergeBranchFlow);
  const summary = useRepo((s) => s.summary);
  const copyText = useRepo((s) => s.copyText);
  const copyCommitMessage = useRepo((s) => s.copyCommitMessage);
  const remotes = useRepo((s) => s.remotes);
  const createTagFlow = useRepo((s) => s.createTagFlow);
  const checkoutCommitFlow = useRepo((s) => s.checkoutCommitFlow);
  const compareWithHead = useRepo((s) => s.compareWithHead);
  const compareCommits = useRepo((s) => s.compareCommits);
  const compare = useRepo((s) => s.compare);
  const openInteractiveRebase = useRepo((s) => s.openInteractiveRebase);
  const amendMessageFlow = useRepo((s) => s.amendMessageFlow);
  const undoCommitFlow = useRepo((s) => s.undoCommitFlow);
  const refs = useRepo((s) => s.refs);
  const renameBranchFlow = useRepo((s) => s.renameBranchFlow);
  const deleteBranchFlow = useRepo((s) => s.deleteBranchFlow);
  const setUpstreamFlow = useRepo((s) => s.setUpstreamFlow);
  const unsetUpstream = useRepo((s) => s.unsetUpstream);
  const pushBranchFlow = useRepo((s) => s.pushBranchFlow);
  const fetchForBranch = useRepo((s) => s.fetchForBranch);
  const rebaseOntoFlow = useRepo((s) => s.rebaseOntoFlow);
  const checkoutRemote = useRepo((s) => s.checkoutRemote);
  const pushToRemote = useRepo((s) => s.pushToRemote);
  const fetchRemoteFlow = useRepo((s) => s.fetchRemoteFlow);
  const deleteRemoteBranchFlow = useRepo((s) => s.deleteRemoteBranchFlow);
  const createWorktreeFlow = useRepo((s) => s.createWorktreeFlow);

  // 分支子菜单要的两份查表：本地分支 → 上游、远程 ref 拆远端名
  const branchUpstreams = useMemo(() => {
    const m: Record<string, string | null> = {};
    for (const r of refs) if (r.kind === "branch") m[r.name] = r.upstream ?? null;
    return m;
  }, [refs]);

  // 提交右键菜单：{ 位置, 目标 }；菜单项由 lib/menus.ts 单点构造（ui-spec §4）
  const [commitMenu, setCommitMenu] = useState<{
    x: number;
    y: number;
    target: CommitTarget;
  } | null>(null);

  // 动作包：菜单项由 lib/menus.ts 单点构造（ui-spec §4）；缺席的动作对应项不出现
  const menuActions: CommitMenuActions = {
    checkout: (b) => void checkout(b),
    mergeBranch: (ref) => void mergeBranchFlow(ref),
    createBranchFrom: (ref, label) => createBranchFlow({ ref, label }),
    copy: (text, label) => void copyText(text, label),
    showDetail: (id) => void select(id),
    copyCommitMessage: (id) => void copyCommitMessage(id),
    cherryPick: (id) => void cherryPickFlow(id),
    revert: (id) => void revertFlow(id),
    resetTo: (id) => resetBranchTo(id),
    createTag: (id) => createTagFlow(id),
    checkoutCommit: (id) => void checkoutCommitFlow(id),
    compareWithHead: (id) => void compareWithHead(id),
    compareWithSelected: (id) => {
      if (selectedId && selectedId !== id) void compareCommits(id, selectedId);
    },
    interactiveRebase: (id) => openInteractiveRebase(id),
    amendMessage: (id) => amendMessageFlow(id),
    undoCommit: (id) => undoCommitFlow(id),
    renameBranch: (b) => renameBranchFlow(b),
    deleteBranch: (b) => void deleteBranchFlow(b),
    setUpstream: (b) => setUpstreamFlow(b),
    unsetUpstream: (b) => void unsetUpstream(b),
    pushBranch: (b) => void pushBranchFlow(b),
    fetchForBranch: (b) => void fetchForBranch(b),
    rebaseOnto: (ref) => void rebaseOntoFlow(ref),
    checkoutRemote: (full, branch) => void checkoutRemote(full, branch),
    pushToRemote: (remote, branch) => void pushToRemote(remote, branch),
    fetch: (remote) => void fetchRemoteFlow(remote),
    deleteRemoteBranch: (remote, branch) => void deleteRemoteBranchFlow(remote, branch),
    worktreeFrom: (b) => createWorktreeFlow(b),
  };

  const openCommitMenu = (e: React.MouseEvent, commit: CommitEntry) => {
    e.preventDefault();
    setCommitMenu({
      x: e.clientX,
      y: e.clientY,
      target: {
        id: commit.id,
        short: commit.short_id.slice(0, 7),
        branches: commit.refs.filter(
          (r) => isRealBranchRef(r, remotes) && classifyRef(r, remotes) === "branch",
        ),
        remoteBranches: commit.refs.filter(
          (r) => isRealBranchRef(r, remotes) && classifyRef(r, remotes) === "remote",
        ),
        branchUpstreams,
        remotes,
        isHead: commit.refs.includes("HEAD"),
        detached: detachedHead(summary) !== null,
        currentBranch: detachedHead(summary) ? null : (summary?.branch ?? null),
        selectedOtherShort:
          selectedId && selectedId !== commit.id ? selectedId.slice(0, 7) : null,
      },
    });
  };

  const rows = useMemo(() => filterCommits(commits, filter), [commits, filter]);
  const graph = useMemo(() => computeGraph(rows), [rows]);

  // 侧栏点击分支/标签/远程 → 将其 tip 提交滚动到列表顶部（行高恒定，直接换算 scrollTop）
  useEffect(() => {
    if (!scrollToId || !scrollNonce) return;
    const idx = rows.findIndex((r) => r.id === scrollToId);
    const el = scrollRef.current;
    if (idx >= 0 && el) el.scrollTop = idx * ROW_H;
    // 只在显式点击引用时触发，不随 rows 变化重滚
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollNonce]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(0);
  const rafRef = useRef(0);

  const virtualizer = useVirtualizer({
    count: rows.length,
    getScrollElement: () => scrollRef.current,
    estimateSize: () => ROW_H,
    overscan: 8,
  });

  // 列宽按**视口内实际用到的列数**算，而不是全局 laneCount：
  // 全局值是整份列表最宽的那处，直接用会在窄的地方留大片空白
  // （实测 20 分支仓库：全局 21 列，单个视口平均只用 13 列）。
  // 两侧各留 4 行缓冲，避免滚动时列宽频繁跳变。
  const viewCols = useMemo(() => {
    const rowCount = rows.length;
    const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 2 - 4);
    const last = Math.min(rowCount - 1, Math.ceil((scrollTop + viewportH) / ROW_H) + 2 + 4);
    if (viewportH <= 0 || last < first) return Math.max(1, graph.laneCount);
    return windowCols(graph, first, last);
  }, [graph, rows, scrollTop, viewportH]);

  const graphW = graphWidth(viewCols);

  // 切换仓库标签页后恢复该仓库上次的图谱滚动位置
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (savedScrollTop > 0 && el.scrollTop !== savedScrollTop) {
      el.scrollTop = savedScrollTop;
      setScrollTop(savedScrollTop);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [metaPath, rows.length > 0]);

  // 键盘导航（↑ / ↓ 或 J / K）：在历史视图且无输入框/弹窗聚焦时快速浏览提交与 diff
  useEffect(() => {
    if (mainTab !== "history") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (document.activeElement as HTMLElement | null)?.tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      const st = useRepo.getState();
      if (
        st.dialog ||
        st.commandPaletteOpen ||
        st.cloneDialog ||
        st.remoteDialogOpen ||
        st.reflogOpen ||
        st.fileHistoryPath ||
        st.interactiveRebaseOnto ||
        st.conflictDialogOpen ||
        st.worktreeDialog
      ) {
        return;
      }
      let delta = 0;
      if (e.key === "ArrowDown" || e.key === "j") delta = 1;
      else if (e.key === "ArrowUp" || e.key === "k") delta = -1;
      else return;
      if (rows.length === 0) return;

      e.preventDefault();
      const curIdx = selectedId ? rows.findIndex((r) => r.id === selectedId) : -1;
      const nextIdx =
        curIdx < 0
          ? 0
          : Math.min(rows.length - 1, Math.max(0, curIdx + delta));
      const target = rows[nextIdx];
      if (!target) return;
      void select(target.id);
      const el = scrollRef.current;
      if (el) {
        const rowTop = nextIdx * ROW_H;
        const rowBottom = rowTop + ROW_H;
        if (rowTop < el.scrollTop) el.scrollTop = rowTop;
        else if (rowBottom > el.scrollTop + el.clientHeight) {
          el.scrollTop = rowBottom - el.clientHeight;
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [mainTab, rows, selectedId, select]);

  const onScroll = useCallback(() => {
    cancelAnimationFrame(rafRef.current);
    rafRef.current = requestAnimationFrame(() => {
      const el = scrollRef.current;
      if (!el) return;
      setScrollTop(el.scrollTop);
      setSavedScrollTop(el.scrollTop);
      setViewportH(el.clientHeight);
      if (el.scrollHeight - el.scrollTop - el.clientHeight < ROW_H * 20) {
        void loadMore();
      }
    });
  }, [loadMore, setSavedScrollTop]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const measure = () => setViewportH(el.clientHeight);
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Enter") return;
    e.preventDefault();
    if (e.key === "Enter") {
      (document.getElementById("detail-panel") as HTMLElement | null)?.focus();
      return;
    }
    const idx = rows.findIndex((c) => c.id === selectedId);
    const next =
      e.key === "ArrowDown"
        ? Math.min(rows.length - 1, idx + 1)
        : Math.max(0, idx <= 0 ? 0 : idx - 1);
    if (rows.length && next !== idx) {
      select(rows[next].id);
      virtualizer.scrollToIndex(next, { align: "auto" });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* 表头：给图谱右侧的三列数据一个「表」的骨架，密度更专业 */}
      <div
        className="relative flex h-7 shrink-0 items-center border-b border-brd-soft bg-panel pr-3.5 text-[0.625rem] tracking-[0.12em] text-faint"
        style={{ paddingLeft: graphW + 16 }}
        aria-hidden
      >
        <span className="absolute left-3 top-1/2 -translate-y-1/2">图谱</span>
        <div className="grid w-full grid-cols-[1fr_76px_112px_56px] items-center gap-[10px]">
          <span>提交</span>
          <span>作者</span>
          <span className="text-right">时间</span>
          <span className="text-right">哈希</span>
        </div>
      </div>
      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-y-auto outline-none"
        tabIndex={0}
        onScroll={onScroll}
        onKeyDown={onKeyDown}
        aria-label="提交图谱"
      >
        <CanvasGraph
          graph={graph}
          rows={rows}
          scrollTop={scrollTop}
          viewportH={viewportH}
          cols={viewCols}
          selectedId={selectedId}
        />
        <div
          style={{
            height: virtualizer.getTotalSize(),
            marginTop: -Math.max(viewportH, 1),
            position: "relative",
            zIndex: 1,
          }}
        >
          {virtualizer.getVirtualItems().map((vi) => (
            <CommitRow
              key={rows[vi.index].id}
              commit={rows[vi.index]}
              selected={rows[vi.index].id === selectedId}
              compared={
                compare !== null &&
                (compare.base === rows[vi.index].id || compare.head === rows[vi.index].id)
              }
              top={vi.start}
              graphW={graphW}
              onSelect={(e) => {
                const targetId = rows[vi.index].id;
                if ((e.ctrlKey || e.metaKey) && selectedId && selectedId !== targetId) {
                  void compareCommits(targetId, selectedId);
                } else {
                  void select(targetId);
                }
              }}
              onContextMenu={(e) => openCommitMenu(e, rows[vi.index])}
            />
          ))}
        </div>
        {commitMenu && (
          <ContextMenu
            x={commitMenu.x}
            y={commitMenu.y}
            items={buildCommitMenu(commitMenu.target, menuActions)}
            onClose={() => setCommitMenu(null)}
          />
        )}
        {rows.length === 0 && (
          <div className="pointer-events-none absolute inset-x-0 top-1/2 flex -translate-y-1/2 flex-col items-center gap-3 text-center text-faint">
            <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2">
              <GitCommitHorizontal size={19} strokeWidth={1.5} aria-hidden />
            </span>
            <span className="text-xs">
              {/* 空态要能区分「筛选筛没了」与「仓库真的空」，前者给一键清除筛选 */}
              {logFilterActive(logFilter)
                ? "当前筛选下没有提交"
                : filter
                  ? "没有匹配的提交"
                  : "这个仓库还没有提交"}
            </span>
            {logFilterActive(logFilter) && (
              <button
                onClick={() => void resetLogFilters()}
                className="pointer-events-auto rounded-md border border-brd bg-panel2 px-2.5 py-1 text-[11.5px] text-dim transition-colors hover:border-brd-strong hover:text-ink"
              >
                清除筛选
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}

function CommitRow({
  commit,
  selected,
  compared,
  top,
  graphW,
  onSelect,
  onContextMenu,
}: {
  commit: CommitEntry;
  selected: boolean;
  compared?: boolean;
  top: number;
  graphW: number;
  onSelect: (e: React.MouseEvent) => void;
  onContextMenu?: (e: React.MouseEvent) => void;
}) {
  const tint = avatarColor(commit.author_name);
  return (
    <div
      onClick={onSelect}
      onContextMenu={onContextMenu}
      style={{ top, height: ROW_H, paddingLeft: graphW + 16 }}
      className={
        "absolute left-0 right-0 grid cursor-pointer grid-cols-[1fr_76px_112px_56px] items-center gap-[10px] overflow-hidden pr-3.5 transition-colors " +
        (selected ? "bg-sel-strong" : compared ? "bg-sel" : "hover:bg-hover")
      }
    >
      {/* 选中行左缘朱砂细条：在图形画布的留白里，不与连线抢空间 */}
      {selected && (
        <span
          aria-hidden
          className="absolute bottom-2 left-0 top-2 w-[2px] rounded-full bg-accent"
        />
      )}
      {/* IDEA 式两行：主题独占一行；ref 徽章固定第二行（无引用时不占位，不再与标题互相挤压） */}
      <div className="min-w-0">
        {/* 行高用无单位比例（≈18px@13px 基准）：字号缩放时随字体等比，固定 px 会裁切 */}
        <div className="truncate text-[0.8125rem] font-medium leading-[1.38] text-ink" title={commit.subject}>
          {commit.subject}
        </div>
        {commit.refs.length > 0 && (
          <div className="mt-1 flex items-center gap-1.5 overflow-hidden whitespace-nowrap">
            <RefChips refs={commit.refs} max={4} />
          </div>
        )}
      </div>
      <div
        className="flex min-w-0 items-center gap-2 text-[0.71875rem] text-dim"
        title={commit.author_name}
      >
        {/* 方角头像：低饱和小方块 + 同色描边，比纯色圆形安静，也更像数据列 */}
        <span
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-[5px] font-mono text-[0.59375rem] font-medium"
          style={{
            background: tint + "1f",
            color: tint,
            boxShadow: `inset 0 0 0 1px ${tint}33`,
          }}
          aria-hidden
        >
          {commit.author_name.slice(0, 1)}
        </span>
        <span className="truncate">{commit.author_name}</span>
      </div>
      <div
        className="tnum truncate text-right font-mono text-[0.65625rem] text-faint"
        title={relTime(commit.time)}
      >
        {absTime(commit.time)}
      </div>
      <div
        className="tnum truncate text-right font-mono text-[0.65625rem] text-faint"
        title={commit.id}
      >
        {commit.short_id.slice(0, 7)}
      </div>
    </div>
  );
}
