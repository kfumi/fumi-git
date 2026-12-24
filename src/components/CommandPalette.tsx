// 快速命令面板（Ctrl+K）：切仓库、切分支、触发同步/贮藏/外部打开/设置
import { useEffect, useMemo, useRef, useState } from "react";
import { Command, Search } from "lucide-react";
import { useRepo } from "../stores/repo";
import { useTheme } from "../theme";
import { useAppearance } from "../appearance";
import { useUpdater } from "../stores/updater";
import { OPEN_TARGET_OPTIONS } from "../lib/openTargets";
import { detachedHead } from "../lib/menus";

interface PaletteItem {
  id: string;
  group: string;
  label: string;
  hint?: string;
  keywords: string;
  run: () => void;
}

export function CommandPalette() {
  const open = useRepo((s) => s.commandPaletteOpen);
  const close = useRepo((s) => s.closeCommandPalette);
  const meta = useRepo((s) => s.meta);
  const config = useRepo((s) => s.config);
  const refs = useRepo((s) => s.refs);
  const summary = useRepo((s) => s.summary);
  const openRepo = useRepo((s) => s.openRepo);
  const pickAndOpenRepo = useRepo((s) => s.pickAndOpenRepo);
  const openCloneDialog = useRepo((s) => s.openCloneDialog);
  const pickAndInitRepo = useRepo((s) => s.pickAndInitRepo);
  const checkout = useRepo((s) => s.checkout);
  const remote = useRepo((s) => s.remote);
  const refresh = useRepo((s) => s.refresh);
  const stashFlow = useRepo((s) => s.stashFlow);
  const createBranchFlow = useRepo((s) => s.createBranchFlow);
  const openBranchPrune = useRepo((s) => s.openBranchPrune);
  const createWorktreeFlow = useRepo((s) => s.createWorktreeFlow);
  const openRemoteDialog = useRepo((s) => s.openRemoteDialog);
  const openReflog = useRepo((s) => s.openReflog);
  const openRepoWith = useRepo((s) => s.openRepoWith);
  const setMainTab = useRepo((s) => s.setMainTab);
  const { setMode } = useTheme();
  const openSettings = useAppearance((s) => s.openSettings);
  const checkForUpdates = useUpdater((s) => s.checkForUpdates);

  const [query, setQuery] = useState("");
  const [activeIdx, setActiveIdx] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActiveIdx(0);
    setTimeout(() => inputRef.current?.focus(), 0);
  }, [open]);

  const items = useMemo<PaletteItem[]>(() => {
    const out: PaletteItem[] = [];

    if (meta) {
      const detached = detachedHead(summary) !== null;
      // 1) Git 常用操作（分离 HEAD 下不提供 pull / push，与工具栏守卫保持一致）
      if (!detached) {
        out.push(
          {
            id: "op:pull",
            group: "Git 操作",
            label: "拉取（Pull）",
            hint: "git pull",
            keywords: "pull laqu 拉取 同步",
            run: () => void remote("pull"),
          },
          {
            id: "op:push",
            group: "Git 操作",
            label: "推送（Push）",
            hint: "git push",
            keywords: "push tuisong 推送 同步",
            run: () => void remote("push"),
          },
        );
      }
      out.push(
        {
          id: "op:fetch",
          group: "Git 操作",
          label: "抓取（Fetch）",
          hint: "git fetch",
          keywords: "fetch zhuaqu 抓取 同步",
          run: () => void remote("fetch"),
        },
        {
          id: "op:refresh",
          group: "Git 操作",
          label: "刷新仓库状态",
          hint: "refresh",
          keywords: "refresh shuaxin 刷新",
          run: () => void refresh(),
        },
        {
          id: "op:stash",
          group: "Git 操作",
          label: "贮藏当前改动…",
          hint: "git stash",
          keywords: "stash zhucang 贮藏 暂存",
          run: () => stashFlow(),
        },
        {
          id: "op:branch",
          group: "Git 操作",
          label: "新建分支…",
          hint: "git branch",
          keywords: "branch fenzhi 新建分支",
          run: () => createBranchFlow(),
        },
        {
          id: "op:prune-branches",
          group: "Git 操作",
          label: "清理废弃分支…",
          hint: "gone / merged",
          keywords: "prune clean branch qingli 清理 废弃 分支 gone merged",
          run: () => openBranchPrune(),
        },
        {
          id: "op:worktree",
          group: "Git 操作",
          label: "新建工作树…",
          hint: "git worktree",
          keywords: "worktree gongzuoshu 工作树",
          run: () => createWorktreeFlow(),
        },
        {
          id: "op:remote",
          group: "Git 操作",
          label: "添加远程仓库…",
          hint: "git remote add",
          keywords: "remote yuancheng 远程 添加",
          run: () => openRemoteDialog(),
        },
        {
          id: "op:reflog",
          group: "Git 操作",
          label: "打开操作记录（Reflog 后悔药）",
          hint: "git reflog",
          keywords: "reflog houhuiyao 后悔药 操作记录 恢复",
          run: () => openReflog(),
        },
        {
          id: "view:changes",
          group: "视图切换",
          label: "切换到「改动」工作区",
          keywords: "changes gaidong 改动 工作区",
          run: () => setMainTab("changes"),
        },
        {
          id: "view:history",
          group: "视图切换",
          label: "切换到「历史」提交图谱",
          keywords: "history lishi 历史 图谱 graph",
          run: () => setMainTab("history"),
        },
      );

      // 2) 本地分支切换
      const branches = refs
        .filter((r) => r.kind === "branch")
        .sort((a, b) => a.name.localeCompare(b.name));
      for (const b of branches) {
        const isCurrent = summary?.branch === b.name;
        out.push({
          id: `branch:${b.name}`,
          group: "切换分支",
          label: `检出分支 ${b.name}`,
          hint: isCurrent ? "当前分支" : b.tip.slice(0, 7),
          keywords: `checkout switch branch ${b.name} 分支 检出`,
          run: () => {
            if (!isCurrent) void checkout(b.name);
          },
        });
      }

      // 3) 外部打开
      for (const opt of OPEN_TARGET_OPTIONS) {
        out.push({
          id: `open:${opt.value}`,
          group: "外部打开",
          label: `用 ${opt.label} 打开当前仓库`,
          hint: opt.value,
          keywords: `open external ${opt.label} ${opt.value} 打开 外部`,
          run: () => void openRepoWith(opt.value),
        });
      }
    }

    // 4) 仓库切换与入口
    for (const r of config?.recent_repos ?? []) {
      const current = r.path === meta?.path;
      out.push({
        id: `repo:${r.path}`,
        group: "切换仓库",
        label: r.name,
        hint: current ? "当前仓库" : r.path,
        keywords: `repo open ${r.name} ${r.path} 仓库 切换`,
        run: () => {
          if (!current) void openRepo(r.path);
        },
      });
    }
    out.push(
      {
        id: "repo:pick",
        group: "切换仓库",
        label: "打开本地仓库目录…",
        keywords: "open folder repo 打开 仓库 目录",
        run: () => void pickAndOpenRepo(),
      },
      {
        id: "repo:clone",
        group: "切换仓库",
        label: "从 URL 克隆仓库…",
        hint: "git clone",
        keywords: "clone kelong 克隆 仓库",
        run: () => openCloneDialog(),
      },
      {
        id: "repo:init",
        group: "切换仓库",
        label: "初始化为 Git 仓库…",
        hint: "git init",
        keywords: "init chushihua 初始化 仓库",
        run: () => void pickAndInitRepo(),
      },
    );

    // 5) 界面与设置
    out.push(
      {
        id: "ui:dark",
        group: "外观与设置",
        label: "切换主题：深色",
        keywords: "theme dark 深色 主题",
        run: () => setMode("dark"),
      },
      {
        id: "ui:light",
        group: "外观与设置",
        label: "切换主题：浅色",
        keywords: "theme light 浅色 主题",
        run: () => setMode("light"),
      },
      {
        id: "ui:system",
        group: "外观与设置",
        label: "切换主题：跟随系统",
        keywords: "theme system 跟随系统 主题",
        run: () => setMode("system"),
      },
      {
        id: "ui:settings",
        group: "外观与设置",
        label: "打开设置…",
        keywords: "settings shezhi 设置 字体 缩放 AI",
        run: () => openSettings(),
      },
      {
        id: "ui:update",
        group: "外观与设置",
        label: "检查应用更新…",
        hint: "updater",
        keywords: "update gengxin 更新 检查版本 upgrade",
        run: () => {
          openSettings("about");
          void checkForUpdates();
        },
      },
    );

    return out;
  }, [
    meta,
    config,
    refs,
    summary,
    remote,
    refresh,
    stashFlow,
    createBranchFlow,
    createWorktreeFlow,
    openRemoteDialog,
    openReflog,
    setMainTab,
    checkout,
    openRepoWith,
    openRepo,
    pickAndOpenRepo,
    openCloneDialog,
    pickAndInitRepo,
    setMode,
    openSettings,
    checkForUpdates,
  ]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return items;
    const parts = q.split(/\s+/);
    return items.filter((item) => {
      const hay = `${item.group} ${item.label} ${item.hint ?? ""} ${item.keywords}`.toLowerCase();
      return parts.every((p) => hay.includes(p));
    });
  }, [items, query]);

  useEffect(() => {
    setActiveIdx(0);
  }, [query]);

  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-idx="${activeIdx}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [activeIdx]);

  if (!open) return null;

  const exec = (item: PaletteItem | undefined) => {
    if (!item) return;
    close();
    item.run();
  };

  return (
    <div
      className="overlay-in fixed inset-0 z-[80] flex items-start justify-center bg-[var(--overlay)] pt-[12vh] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="命令面板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex max-h-[64vh] w-[min(560px,92vw)] flex-col overflow-hidden rounded-2xl border border-brd bg-panel/95 shadow-card backdrop-blur-xl">
        <div className="flex h-11 shrink-0 items-center gap-2.5 border-b border-brd-soft px-4">
          <Search size={14} className="shrink-0 text-faint" aria-hidden />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                close();
              } else if (e.key === "ArrowDown") {
                e.preventDefault();
                setActiveIdx((i) => (filtered.length > 0 ? (i + 1) % filtered.length : 0));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setActiveIdx((i) =>
                  filtered.length > 0 ? (i - 1 + filtered.length) % filtered.length : 0,
                );
              } else if (e.key === "Enter") {
                e.preventDefault();
                exec(filtered[activeIdx]);
              }
            }}
            placeholder="输入命令、分支名或仓库名…"
            className="min-w-0 flex-1 bg-transparent text-xs text-ink outline-none placeholder:text-faint"
          />
          <kbd className="rounded-md bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
            ESC
          </kbd>
        </div>

        <div ref={listRef} className="min-h-0 flex-1 overflow-y-auto p-1.5">
          {filtered.length === 0 ? (
            <div className="px-4 py-6 text-center text-xs text-faint">没有匹配的命令</div>
          ) : (
            filtered.map((item, idx) => {
              const showGroup = idx === 0 || filtered[idx - 1].group !== item.group;
              const active = idx === activeIdx;
              return (
                <div key={item.id}>
                  {showGroup && (
                    <div className="px-2.5 pb-1 pt-2 text-[0.625rem] font-medium text-faint">
                      {item.group}
                    </div>
                  )}
                  <button
                    data-idx={idx}
                    onMouseEnter={() => setActiveIdx(idx)}
                    onClick={() => exec(item)}
                    className={
                      "flex h-8 w-full items-center justify-between gap-3 rounded-lg px-2.5 text-left text-xs transition-colors " +
                      (active ? "bg-accent-soft font-medium text-ink" : "text-dim hover:bg-hover")
                    }
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      <Command size={11} className="shrink-0 text-faint opacity-70" aria-hidden />
                      <span className="truncate">{item.label}</span>
                    </span>
                    {item.hint && (
                      <span className="max-w-[200px] shrink-0 truncate font-mono text-[0.625rem] text-faint">
                        {item.hint}
                      </span>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
}
