// 图谱筛选（ui-spec §1）：分支 / 提交者 / 日期三块下拉 + 清除筛选。
//
// 渲染在**工具栏搜索框左侧**（与搜索同排），组件本身只是这三个按钮的片段，不带行容器——
// 所以它随工具栏常驻，与中栏 tab 无关（筛选是仓库级状态，改动 tab 下同样有效）。
// 条目、勾选态与文案由 lib/filterMenu.ts 单点定义（同 §4 对右键菜单的要求）。
// 三块筛选一律下推 git（get_log 的 LogFilter），与搜索框的客户端子串过滤正交：
// 搜索过滤「已加载的」，筛选改变「加载什么」。
import { useMemo, useRef, useState } from "react";
import { ChevronDown, ListX } from "lucide-react";
import { ContextMenu } from "./ContextMenu";
import {
  authorPattern,
  filterButtonLabels,
  filterMenuItems,
  logFilterActive,
  type FilterMenuKey,
  type FilterPick,
} from "../lib/filterMenu";
import { useRepo } from "../stores/repo";

export function FilterBar() {
  const logFilter = useRepo((s) => s.logFilter);
  const setLogFilter = useRepo((s) => s.setLogFilter);
  const resetLogFilters = useRepo((s) => s.resetLogFilters);
  const identity = useRepo((s) => s.identity);
  const authorStats = useRepo((s) => s.authorStats);
  const refs = useRepo((s) => s.refs);
  const status = useRepo((s) => s.status);
  const detail = useRepo((s) => s.detail);
  const [open, setOpen] = useState<FilterMenuKey | null>(null);
  const [anchor, setAnchor] = useState({ x: 0, y: 0 });
  const anchorRef = useRef<HTMLElement | null>(null);
  // 提交者 / 路径下拉底部输入框的草稿
  const [draft, setDraft] = useState("");

  // 分支筛选只列本地分支（远程 ref / 标签不作为筛选维度）
  const branches = useMemo(
    () =>
      refs
        .filter((r) => r.kind === "branch")
        .map((r) => r.name)
        .sort((a, b) => a.localeCompare(b)),
    [refs],
  );
  // 快捷路径：从工作区改动与当前选中提交的文件提取常见目录与文件（最多 8 条）
  const recentPaths = useMemo(() => {
    const dirs = new Set<string>();
    const files = new Set<string>();
    const collect = (p: string) => {
      const norm = p.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
      if (!norm) return;
      files.add(norm);
      const slash = norm.lastIndexOf("/");
      if (slash > 0) {
        dirs.add(norm.slice(0, slash));
        const firstSlash = norm.indexOf("/");
        if (firstSlash > 0 && firstSlash < slash) {
          dirs.add(norm.slice(0, firstSlash));
        }
      }
    };
    if (status) {
      for (const f of status.staged) collect(f.path);
      for (const f of status.unstaged) collect(f.path);
      for (const f of status.unmerged) collect(f.path);
    }
    if (detail) {
      for (const f of detail.files) collect(f.path);
    }
    return [...dirs, ...files].slice(0, 8);
  }, [status, detail]);
  const labels = filterButtonLabels(logFilter, identity);
  const mine = authorPattern(identity);

  const toggle = (key: FilterMenuKey, e: React.MouseEvent<HTMLButtonElement>) => {
    if (open === key) {
      setOpen(null);
      return;
    }
    const el = e.currentTarget;
    const r = el.getBoundingClientRect();
    anchorRef.current = el;
    setAnchor({ x: r.left, y: r.bottom + 4 });
    if (key === "author") {
      setDraft(logFilter.author && logFilter.author !== mine ? logFilter.author : "");
    } else if (key === "path") {
      setDraft(logFilter.path ?? "");
    }
    setOpen(key);
  };

  const pick: FilterPick = (patch) => void setLogFilter(patch);

  return (
    <>
      <FilterButton
        label={`分支：${labels.branch}`}
        active={logFilter.branch !== null}
        onClick={(e) => toggle("branch", e)}
      />
      <FilterButton
        label={`提交者：${labels.author}`}
        active={logFilter.author !== null}
        onClick={(e) => toggle("author", e)}
      />
      <FilterButton
        label={`日期：${labels.date}`}
        active={logFilter.since !== null}
        onClick={(e) => toggle("date", e)}
      />
      <FilterButton
        label={`路径：${labels.path}`}
        title={logFilter.path ? `路径：${logFilter.path}` : "按文件或目录过滤图谱"}
        active={Boolean(logFilter.path)}
        onClick={(e) => toggle("path", e)}
      />
      {/* 有筛选在生效才占位：一眼看出「我看的不是全量」并给一键回默认 */}
      {logFilterActive(logFilter) && (
        <button
          title="清除筛选"
          aria-label="清除筛选"
          onClick={() => void resetLogFilters()}
          className="btn-ghost icon-btn"
        >
          <ListX size={13} aria-hidden />
        </button>
      )}
      {open && (
        <ContextMenu
          x={anchor.x}
          y={anchor.y}
          items={filterMenuItems(
            open,
            { logFilter, branches, identity, authorStats, recentPaths },
            pick,
          )}
          onClose={() => setOpen(null)}
          anchor={anchorRef}
          maxListH={open === "date" ? undefined : open === "branch" ? 320 : 264}
          footer={
            open === "author" || open === "path" ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  const v = draft.trim();
                  if (open === "author") {
                    void setLogFilter({ author: v ? v : null });
                  } else {
                    void setLogFilter({ path: v ? v : null });
                  }
                  setOpen(null); // 回车即过滤并收起下拉，让结果立刻可见
                }}
              >
                <input
                  autoFocus
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  placeholder={
                    open === "author"
                      ? "输入姓名或邮箱，回车过滤…"
                      : "输入文件或目录路径，回车过滤…"
                  }
                  aria-label={open === "author" ? "按提交者过滤" : "按路径过滤"}
                  className="w-[210px] bg-transparent font-mono text-xs text-ink outline-none placeholder:font-sans placeholder:text-faint"
                />
              </form>
            ) : undefined
          }
        />
      )}
    </>
  );
}

function FilterButton({
  label,
  title,
  active,
  onClick,
}: {
  label: string;
  title?: string;
  active: boolean;
  onClick: (e: React.MouseEvent<HTMLButtonElement>) => void;
}) {
  return (
    <button
      onClick={onClick}
      title={title ?? label}
      aria-haspopup="menu"
      // 窄窗口下允许收缩：标签截断，不许把搜索框挤出去
      className={
        "flex h-7 min-w-0 shrink items-center gap-1 rounded-md px-2 text-xs transition-colors " +
        (active
          ? "bg-accent-soft font-medium text-accent-ink"
          : "text-dim hover:bg-hover hover:text-ink")
      }
    >
      <span className="max-w-[150px] truncate">{label}</span>
      <ChevronDown size={10} aria-hidden className="shrink-0 opacity-60" />
    </button>
  );
}
