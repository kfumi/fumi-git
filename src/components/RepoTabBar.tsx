// 顶部多仓库标签页栏：快速切换已打开的多个仓库，各自保留滚动位置、筛选条件与提交草稿
import { useState } from "react";
import { FolderGit2, Loader2, Plus, X } from "lucide-react";
import { useRepo } from "../stores/repo";
import { OPEN_TARGET_OPTIONS } from "../lib/openTargets";
import { ContextMenu, type MenuItem } from "./ContextMenu";

export function RepoTabBar() {
  const meta = useRepo((s) => s.meta);
  const summary = useRepo((s) => s.summary);
  const openTabs = useRepo((s) => s.openTabs);
  const busyRepos = useRepo((s) => s.busyRepos);
  const switchTab = useRepo((s) => s.switchTab);
  const closeTab = useRepo((s) => s.closeTab);
  const pickAndOpenRepo = useRepo((s) => s.pickAndOpenRepo);
  const openPathWith = useRepo((s) => s.openPathWith);
  const copyText = useRepo((s) => s.copyText);
  const [tabMenu, setTabMenu] = useState<{ x: number; y: number; path: string } | null>(null);

  if (!meta || openTabs.length === 0) return null;

  const tabMenuItems = (path: string): MenuItem[] => {
    const isCurrent = path === meta.path;
    const others = openTabs.filter((t) => t.path !== path);
    const items: MenuItem[] = [];
    if (!isCurrent) {
      items.push({ label: "切换到此仓库", onSelect: () => void switchTab(path) });
    }
    items.push(
      {
        label: "用外部程序打开",
        submenu: OPEN_TARGET_OPTIONS.map((opt) => ({
          label: opt.label,
          onSelect: () => void openPathWith(path, opt.value),
        })),
      },
      { label: "复制仓库路径", onSelect: () => void copyText(path, "仓库路径") },
      { kind: "separator" },
      { label: "关闭标签页", onSelect: () => void closeTab(path) },
      {
        label: "关闭其他标签页",
        disabled: others.length === 0,
        onSelect: () => {
          void (async () => {
            for (const t of others) await closeTab(t.path);
          })();
        },
      },
    );
    return items;
  };

  return (
    <div className="flex h-9 shrink-0 items-center gap-1 overflow-x-auto border-b border-brd-soft bg-panel px-2">
      {openTabs.map((tab) => {
        const active = tab.path === meta.path;
        const branch = active ? (summary?.branch ?? meta.branch) : tab.branch;
        const busyText = busyRepos[tab.path];
        return (
          <div
            key={tab.path}
            onMouseDown={(e) => {
              // 中键关闭标签页
              if (e.button === 1) {
                e.preventDefault();
                void closeTab(tab.path);
              }
            }}
            onContextMenu={(e) => {
              e.preventDefault();
              setTabMenu({ x: e.clientX, y: e.clientY, path: tab.path });
            }}
            className={
              "group flex h-[26px] max-w-[230px] shrink-0 items-center rounded-md pl-2.5 pr-1 text-xs transition-colors " +
              (active
                ? "bg-panel2 text-ink shadow-[inset_0_0_0_1px_var(--border)]"
                : "text-faint hover:bg-hover hover:text-dim")
            }
          >
            <button
              type="button"
              onClick={() => void switchTab(tab.path)}
              title={
                busyText
                  ? `${tab.name}（${busyText}） — ${tab.path}`
                  : `${tab.name} — ${tab.path}`
              }
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {busyText ? (
                <Loader2
                  size={12}
                  aria-hidden
                  className="shrink-0 animate-spin text-accent-ink"
                />
              ) : (
                <FolderGit2
                  size={12}
                  aria-hidden
                  className={active ? "shrink-0 text-accent-ink" : "shrink-0 text-faint/80"}
                />
              )}
              <span className="truncate font-medium">{tab.name}</span>
              {branch && (
                <span className="max-w-[76px] shrink-0 truncate font-mono text-[0.625rem] text-faint">
                  {branch.startsWith("(HEAD") ? "HEAD" : branch}
                </span>
              )}
            </button>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                void closeTab(tab.path);
              }}
              title="关闭标签页"
              aria-label={`关闭仓库 ${tab.name}`}
              className={
                "ml-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded text-faint transition-colors hover:bg-hover hover:text-ink " +
                (active ? "opacity-65 hover:opacity-100" : "opacity-0 group-hover:opacity-100")
              }
            >
              <X size={10} aria-hidden />
            </button>
          </div>
        );
      })}
      <button
        type="button"
        onClick={() => void pickAndOpenRepo()}
        title="打开另一个仓库到新标签页…"
        aria-label="打开新仓库标签页"
        className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
      >
        <Plus size={13} aria-hidden />
      </button>
      {tabMenu && (
        <ContextMenu
          x={tabMenu.x}
          y={tabMenu.y}
          items={tabMenuItems(tabMenu.path)}
          onClose={() => setTabMenu(null)}
        />
      )}
    </div>
  );
}
