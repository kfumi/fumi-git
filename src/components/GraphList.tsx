// 中央提交图谱列表：虚拟滚动行 + 视口 Canvas 曲线层（票 02/03）
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useVirtualizer } from "@tanstack/react-virtual";
import { GitCommitHorizontal } from "lucide-react";
import {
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
  type GraphArrow,
} from "../graph/lane";
import { useGraphLayout } from "../graph/useGraphLayout";
import { filterCommits, useRepo } from "../stores/repo";
import { useTheme } from "../theme";
import { useAppearance } from "../appearance";
import { useKeybindings } from "../stores/keybindings";
import { isEditableTarget, matchesShortcut } from "../lib/keybindings";
import { logFilterActive } from "../lib/filterMenu";
import { absTime, avatarColor, relTime } from "../lib/format";
import { classifyRef, isRealBranchRef } from "../lib/refs";
import type { CommitEntry } from "../lib/types";
import { RefChips } from "./RefChips";
import { ContextMenu } from "./ContextMenu";
import {
  bindRepoMenuActions,
  commitMenu as buildCommitMenu,
  detachedHead,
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
  hoveredArrowKey,
}: {
  graph: Graph;
  rows: CommitEntry[];
  scrollTop: number;
  viewportH: number;
  /** 视口内实际用到的列数（由 GraphList 算好传入，决定画布宽度） */
  cols: number;
  selectedId: string | null;
  hoveredArrowKey: string | null;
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

    // 长边折叠箭头（IDEA 风格 ↓ / ↑）：悬停时加柔和底晕并提亮，提示可点击跳转
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    for (const a of graph.arrows) {
      if (a.row < firstRow || a.row > lastRow) continue;
      const x = laneX(a.lane);
      const cy = y(a.row);
      const color = palette[a.colorIndex % palette.length];
      const hovered = a.key === hoveredArrowKey;

      if (hovered) {
        ctx.beginPath();
        ctx.arc(x, cy, 8.5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.globalAlpha = light ? 0.16 : 0.22;
        ctx.fill();
      }

      ctx.beginPath();
      if (a.direction === "down") {
        ctx.moveTo(x - 4, cy - 2.5);
        ctx.lineTo(x, cy + 2.5);
        ctx.lineTo(x + 4, cy - 2.5);
      } else {
        ctx.moveTo(x - 4, cy + 2.5);
        ctx.lineTo(x, cy - 2.5);
        ctx.lineTo(x + 4, cy + 2.5);
      }
      ctx.strokeStyle = color;
      ctx.lineWidth = hovered ? 2.2 : 1.8;
      ctx.globalAlpha = hovered ? 1 : light ? 0.95 : 0.88;
      ctx.stroke();
    }
    ctx.globalAlpha = 1;
    ctx.lineCap = "butt";
    ctx.lineJoin = "miter";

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
  }, [graph, rows, scrollTop, viewportH, cols, selectedId, hoveredArrowKey, resolvedTheme]);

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
  const selectRefTip = useRepo((s) => s.selectRefTip);
  const loadMore = useRepo((s) => s.loadMore);
  const logDone = useRepo((s) => s.logDone);
  const mainTab = useRepo((s) => s.mainTab);
  const savedScrollTop = useRepo((s) => s.graphScrollTop);
  const setSavedScrollTop = useRepo((s) => s.setGraphScrollTop);
  const metaPath = useRepo((s) => s.meta?.path ?? null);
  const scrollToId = useRepo((s) => s.scrollToId);
  const scrollNonce = useRepo((s) => s.scrollNonce);
  const summary = useRepo((s) => s.summary);
  const status = useRepo((s) => s.status);
  const setMainTab = useRepo((s) => s.setMainTab);
  const remotes = useRepo((s) => s.remotes);
  const compare = useRepo((s) => s.compare);
  const compareCommits = useRepo((s) => s.compareCommits);
  const refs = useRepo((s) => s.refs);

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

  // 动作包：由 lib/menus 单点绑定 store
  const menuActions = bindRepoMenuActions(useRepo.getState).commit;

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
  const hasMoreUnloaded = !logDone && filter.trim().length === 0;
  const graph = useGraphLayout(rows, { hasMore: hasMoreUnloaded });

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
  const [hoveredArrowKey, setHoveredArrowKey] = useState<string | null>(null);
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

  // 当前视口内可见的长边折叠箭头：仅挂载可见项的透明按钮热区，零额外开销
  const visibleArrows = useMemo(() => {
    if (graph.arrows.length === 0 || viewportH <= 0) return [];
    const first = Math.max(0, Math.floor(scrollTop / ROW_H) - 2);
    const last = Math.min(rows.length - 1, Math.ceil((scrollTop + viewportH) / ROW_H) + 2);
    return graph.arrows.filter((a) => a.row >= first && a.row <= last);
  }, [graph.arrows, rows.length, scrollTop, viewportH]);

  const jumpToArrow = useCallback(
    (arrow: GraphArrow) => {
      setHoveredArrowKey(null);
      if (arrow.targetRow === null) {
        // 父提交尚未加载到当前分页窗口：自动翻页加载并滚动定位
        void selectRefTip(arrow.targetCommitId);
        return;
      }
      void select(arrow.targetCommitId);
      const el = scrollRef.current;
      if (!el) return;
      const targetTop = Math.max(0, arrow.targetRow * ROW_H - Math.floor(el.clientHeight / 3));
      el.scrollTop = targetTop;
      setScrollTop(targetTop);
      setSavedScrollTop(targetTop);
    },
    [select, selectRefTip, setSavedScrollTop],
  );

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

  // 键盘导航：统一接入 useKeybindings（支持在设置中自定义），并保留 j/k 与 Home/End/PageUp/PageDown
  useEffect(() => {
    if (mainTab !== "history") return;
    const onKey = (e: KeyboardEvent) => {
      if (isEditableTarget(e.target)) return;
      const st = useRepo.getState();
      if (
        st.dialog ||
        st.commandPaletteOpen ||
        st.cloneDialog ||
        st.remoteDialogOpen ||
        st.reflogOpen ||
        st.fileHistoryPath ||
        st.fileBlameTarget ||
        st.branchPruneOpen ||
        st.interactiveRebaseOnto ||
        st.conflictDialogOpen ||
        st.worktreeDialog ||
        useAppearance.getState().settingsOpen
      ) {
        return;
      }

      const b = useKeybindings.getState().bindings;

      if (matchesShortcut(e, b.graphQuickSearch)) {
        e.preventDefault();
        const input = document.getElementById("fumigit-graph-search") as HTMLInputElement | null;
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }

      if (matchesShortcut(e, b.graphJumpHead)) {
        e.preventDefault();
        const head = rows.find((r) => r.refs.includes("HEAD"));
        if (head) {
          void selectRefTip(head.id);
        } else if (rows[0]) {
          void select(rows[0].id);
        }
        return;
      }

      if (matchesShortcut(e, b.graphToggleDetail)) {
        e.preventDefault();
        if (!selectedId && rows[0]) {
          void select(rows[0].id);
        } else {
          (document.getElementById("detail-panel") as HTMLElement | null)?.focus();
        }
        return;
      }

      if (rows.length === 0) return;

      const curIdx = selectedId ? rows.findIndex((r) => r.id === selectedId) : -1;
      let nextIdx: number | null = null;
      if (matchesShortcut(e, b.graphNext) || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "j")) {
        nextIdx = curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + 1);
      } else if (matchesShortcut(e, b.graphPrev) || (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "k")) {
        nextIdx = curIdx < 0 ? 0 : Math.max(0, curIdx - 1);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "Home") {
        nextIdx = 0;
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "End") {
        nextIdx = rows.length - 1;
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "PageDown") {
        const step = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? ROW_H * 10) / ROW_H) - 1);
        nextIdx = curIdx < 0 ? 0 : Math.min(rows.length - 1, curIdx + step);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && e.key === "PageUp") {
        const step = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? ROW_H * 10) / ROW_H) - 1);
        nextIdx = curIdx < 0 ? 0 : Math.max(0, curIdx - step);
      }

      if (nextIdx === null) return;
      e.preventDefault();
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
  }, [mainTab, rows, selectedId, select, selectRefTip]);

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

  // 图谱 WIP 虚拟节点：存在未提交改动且处于默认无筛选视图时，在提交图谱顶部连向 HEAD
  const wipCounts = useMemo(() => {
    if (!status) return { total: 0, staged: 0, unstaged: 0, unmerged: 0 };
    const staged = status.staged.length;
    const unstaged = status.unstaged.length;
    const unmerged = status.unmerged.length;
    return { total: staged + unstaged + unmerged, staged, unstaged, unmerged };
  }, [status]);

  const showWipNode =
    wipCounts.total > 0 && !logFilterActive(logFilter) && filter.trim().length === 0;

  const headLane = useMemo(() => {
    const head = rows.find((r) => r.refs.includes("HEAD"));
    if (!head) return 0;
    return graph.nodes.get(head.id)?.lane ?? 0;
  }, [rows, graph]);

  return (
    <div className="flex h-full min-h-0 flex-col bg-bg">
      {/* 表头：极简低对比列标题，让提交图谱成为绝对主角 */}
      <div
        className="relative flex h-7 shrink-0 items-center border-b border-brd-soft bg-bg pr-4 text-[0.6875rem] font-medium text-faint"
        style={{ paddingLeft: graphW + 16 }}
        aria-hidden
      >
        <span className="absolute left-3.5 top-1/2 -translate-y-1/2">图谱</span>
        <div className="grid w-full grid-cols-[1fr_84px_112px_58px] items-center gap-3">
          <span>提交</span>
          <span>作者</span>
          <span className="text-right">时间</span>
          <span className="text-right">哈希</span>
        </div>
      </div>
      {showWipNode && (
        <button
          type="button"
          onClick={() => setMainTab("changes")}
          style={{ paddingLeft: graphW + 16 }}
          title="点击切换到「改动」工作区查看或提交这些未提交改动"
          className="group relative flex h-11 w-full shrink-0 items-center border-b border-dashed border-brd bg-panel2/35 pr-4 text-left transition-colors hover:bg-hover"
        >
          {/* 虚拟 WIP 虚线圆环 + 向下虚线连向 HEAD 轨道 */}
          <span
            aria-hidden
            style={{ left: laneX(headLane) }}
            className="pointer-events-none absolute top-1/2 flex -translate-x-1/2 -translate-y-1/2 flex-col items-center"
          >
            <span
              className={
                "h-2.5 w-2.5 rounded-full border-[1.5px] border-dashed " +
                (wipCounts.unmerged > 0
                  ? "border-bad bg-bad-soft"
                  : "border-warn bg-warn-soft")
              }
            />
          </span>
          <span
            aria-hidden
            style={{ left: laneX(headLane) - 0.5 }}
            className="pointer-events-none absolute bottom-0 top-[calc(50%+5px)] w-[1px] border-l border-dashed border-warn/60"
          />
          <div className="grid w-full grid-cols-[1fr_84px_112px_58px] items-center gap-3">
            <div className="flex min-w-0 items-center gap-2">
              <span className="truncate text-[0.8125rem] font-medium text-ink group-hover:text-accent-ink">
                未提交改动（WIP）
              </span>
              {wipCounts.unmerged > 0 && (
                <span className="tnum shrink-0 rounded bg-bad-soft px-1.5 py-0.5 font-mono text-[0.59375rem] font-medium text-bad">
                  冲突 {wipCounts.unmerged}
                </span>
              )}
              {wipCounts.staged > 0 && (
                <span className="tnum shrink-0 rounded bg-ok-soft px-1.5 py-0.5 font-mono text-[0.59375rem] font-medium text-ok">
                  已暂存 {wipCounts.staged}
                </span>
              )}
              {wipCounts.unstaged > 0 && (
                <span className="tnum shrink-0 rounded bg-warn-soft px-1.5 py-0.5 font-mono text-[0.59375rem] font-medium text-warn">
                  未暂存 {wipCounts.unstaged}
                </span>
              )}
            </div>
            <span className="truncate text-[0.71875rem] text-faint">工作区</span>
            <span className="truncate text-right font-mono text-[0.65625rem] text-faint">
              当前
            </span>
            <span className="truncate text-right font-mono text-[0.65625rem] text-warn">
              WIP
            </span>
          </div>
        </button>
      )}
      <div
        ref={scrollRef}
        className="relative min-h-0 flex-1 overflow-y-auto outline-none"
        tabIndex={0}
        onScroll={onScroll}
        aria-label="提交图谱"
      >
        <CanvasGraph
          graph={graph}
          rows={rows}
          scrollTop={scrollTop}
          viewportH={viewportH}
          cols={viewCols}
          selectedId={selectedId}
          hoveredArrowKey={hoveredArrowKey}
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
          {visibleArrows.map((arrow) => {
            const target = arrow.targetRow !== null ? rows[arrow.targetRow] : undefined;
            const label = target
              ? arrow.direction === "down"
                ? `跳转到父提交 ${target.short_id.slice(0, 7)}：${target.subject}（向下 ${arrow.span} 行）`
                : `跳转到子提交 ${target.short_id.slice(0, 7)}：${target.subject}（向上 ${arrow.span} 行）`
              : `跳转到父提交 ${arrow.targetCommitId.slice(0, 7)}（点击加载并定位）`;
            return (
              <button
                key={arrow.key}
                type="button"
                title={label}
                aria-label={label}
                onMouseEnter={() => setHoveredArrowKey(arrow.key)}
                onMouseLeave={() => setHoveredArrowKey((k) => (k === arrow.key ? null : k))}
                onClick={(e) => {
                  e.stopPropagation();
                  jumpToArrow(arrow);
                }}
                style={{
                  position: "absolute",
                  left: laneX(arrow.lane),
                  top: arrow.row * ROW_H + ROW_H / 2,
                  width: 18,
                  height: 22,
                  transform: "translate(-50%, -50%)",
                  zIndex: 3,
                }}
                className="rounded-full bg-transparent focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent"
              />
            );
          })}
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
        "absolute left-0 right-0 grid cursor-pointer grid-cols-[1fr_84px_112px_58px] items-center gap-3 overflow-hidden pr-4 transition-colors " +
        (selected ? "bg-sel-strong" : compared ? "bg-sel" : "hover:bg-hover")
      }
    >
      {/* 选中行左缘指示条 */}
      {selected && (
        <span
          aria-hidden
          className="absolute bottom-2 left-0 top-2 w-[2.5px] rounded-r-full bg-accent"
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
        className="flex min-w-0 items-center gap-1.5 text-[0.71875rem] text-dim"
        title={commit.author_name}
      >
        {/* 柔和圆形首字母徽章 */}
        <span
          className="flex h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full font-mono text-[0.59375rem] font-medium"
          style={{
            background: tint + "22",
            color: tint,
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
