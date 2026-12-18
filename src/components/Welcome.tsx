// 欢迎页：极简黑白灰旗舰启动台（非对称双栏 Bento 布局 + 银灰动态图谱 + 最近仓库即时筛选）
import { useMemo, useState } from "react";
import {
  ArrowRight,
  Command,
  FolderGit2,
  FolderOpen,
  FolderPlus,
  GitBranch,
  GitFork,
  Monitor,
  Moon,
  Search,
  Sparkles,
  Sun,
  X,
} from "lucide-react";
import { useRepo } from "../stores/repo";
import { useTheme } from "../theme";
import type { ThemeMode } from "../lib/types";
import logo from "../assets/logo.png";

const MODES: ThemeMode[] = ["dark", "light", "system"];
const THEME_ICON: Record<ThemeMode, typeof Moon> = {
  dark: Moon,
  light: Sun,
  system: Monitor,
};

export function Welcome() {
  const config = useRepo((s) => s.config);
  const openRepo = useRepo((s) => s.openRepo);
  const removeRecent = useRepo((s) => s.removeRecent);
  const pickAndOpen = useRepo((s) => s.pickAndOpenRepo);
  const openCloneDialog = useRepo((s) => s.openCloneDialog);
  const pickAndInit = useRepo((s) => s.pickAndInitRepo);
  const openCommandPalette = useRepo((s) => s.openCommandPalette);
  const { mode, setMode } = useTheme();
  const [query, setQuery] = useState("");

  const recent = config?.recent_repos ?? [];
  const filteredRecent = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return recent;
    return recent.filter(
      (r) => r.name.toLowerCase().includes(q) || r.path.toLowerCase().includes(q),
    );
  }, [recent, query]);

  const ThemeIcon = THEME_ICON[mode];

  return (
    <main className="relative flex h-full w-full items-center justify-center overflow-hidden bg-bg px-6 py-8 text-ink">
      {/* 氛围背景层：极简精密点阵 + 柔和银白柔光 + 银灰动态提交图谱 */}
      <div
        aria-hidden
        className="bg-dot-grid pointer-events-none absolute inset-0 opacity-45"
        style={{
          WebkitMaskImage:
            "radial-gradient(ellipse 75% 70% at 50% 45%, #000 10%, transparent 78%)",
          maskImage:
            "radial-gradient(ellipse 75% 70% at 50% 45%, #000 10%, transparent 78%)",
        }}
      />
      <div
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-0 h-[420px] w-[720px] -translate-x-1/2 -translate-y-1/3 rounded-full opacity-70 blur-[110px]"
        style={{ background: "radial-gradient(circle, var(--accent-soft), transparent 72%)" }}
      />
      <LiveGraphBackdrop />

      {/* 右上角轻量化快捷工具条 */}
      <div className="absolute right-5 top-4 z-20 flex items-center gap-1.5">
        <button
          type="button"
          onClick={openCommandPalette}
          className="flex h-7 items-center gap-1.5 rounded-lg border border-brd bg-panel/80 px-2.5 text-[0.6875rem] text-dim backdrop-blur-md transition-colors hover:border-brd-strong hover:bg-panel2 hover:text-ink"
          title="打开命令面板（Ctrl+K）"
        >
          <Command size={11} aria-hidden />
          <span>命令面板</span>
          <kbd className="ml-0.5 rounded bg-panel2 px-1 py-0.5 font-mono text-[0.5625rem] text-faint">
            Ctrl K
          </kbd>
        </button>
        <button
          type="button"
          onClick={() => setMode(MODES[(MODES.indexOf(mode) + 1) % MODES.length])}
          title={`切换主题（当前：${mode === "dark" ? "深色" : mode === "light" ? "浅色" : "跟随系统"}）`}
          aria-label="切换主题"
          className="flex h-7 w-7 items-center justify-center rounded-lg border border-brd bg-panel/80 text-dim backdrop-blur-md transition-colors hover:border-brd-strong hover:bg-panel2 hover:text-ink"
        >
          <ThemeIcon size={13} aria-hidden />
        </button>
      </div>

      {/* 主体：旗舰双栏非对称 Bento 布局 */}
      <div className="relative z-10 grid w-full max-w-[980px] grid-cols-1 items-center gap-8 md:grid-cols-[1fr_1.12fr] lg:gap-12">
        {/* 左栏：品牌视觉 + 黑白灰 Bento 动作卡组 + 迷你图谱名片 */}
        <section className="rise-in flex flex-col">
          {/* 顶部微标 */}
          <div className="mb-5 inline-flex w-fit items-center gap-2 rounded-full border border-brd bg-panel/85 px-3 py-1 text-[0.6875rem] text-dim backdrop-blur-md">
            <span className="h-1.5 w-1.5 rounded-full bg-ok" aria-hidden />
            <span>真实 Git CLI 驱动</span>
            <span className="text-brd-strong">·</span>
            <span className="font-mono text-[0.625rem] text-faint">Local-First</span>
          </div>

          {/* Logo + 标题横排组合 */}
          <div className="flex items-center gap-4">
            <img
              src={logo}
              alt=""
              className="h-14 w-14 shrink-0 rounded-2xl shadow-lg ring-1 ring-brd-strong"
            />
            <div>
              <h1 className="text-[2.25rem] font-semibold leading-none tracking-[-0.04em] text-ink">
                FumiGit
              </h1>
              <p className="mt-1.5 text-[0.8125rem] text-dim">
                以提交图谱为主角的极简 Git 工作台
              </p>
            </div>
          </div>

          {/* 动作 Bento 卡组：高对比黑白主卡 + 哑光灰次级卡 */}
          <div
            style={{ animationDelay: "60ms" }}
            className="rise-in mt-7 grid grid-cols-2 gap-2.5"
          >
            {/* 主操作大卡：深色纯白黑字 / 浅色纯黑白字 */}
            <button
              type="button"
              onClick={() => void pickAndOpen()}
              className="group relative col-span-2 flex items-center gap-3.5 overflow-hidden rounded-2xl border border-transparent bg-accent p-4 text-left text-accent-fg shadow-card transition-all duration-150 hover:opacity-92 active:scale-[0.99]"
            >
              <span className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-current/10">
                <FolderOpen size={18} aria-hidden />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block text-[0.875rem] font-semibold leading-tight">
                  打开本地仓库
                </span>
                <span className="mt-1 block text-[0.71875rem] opacity-70">
                  选择项目目录，即刻浏览完整分支图谱与工作区
                </span>
              </span>
              <ArrowRight
                size={16}
                aria-hidden
                className="shrink-0 opacity-75 transition-transform duration-150 group-hover:translate-x-1"
              />
            </button>

            {/* 次级操作卡 1：克隆 */}
            <button
              type="button"
              onClick={openCloneDialog}
              className="group flex flex-col items-start gap-2.5 rounded-2xl border border-brd bg-panel/85 p-3.5 text-left backdrop-blur-md transition-all duration-150 hover:border-brd-strong hover:bg-panel2 active:scale-[0.985]"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-brd-soft bg-panel2 text-ink transition-transform duration-150 group-hover:scale-105">
                <GitFork size={14} aria-hidden />
              </span>
              <div>
                <span className="block text-xs font-semibold text-ink">克隆远程仓库</span>
                <span className="mt-0.5 block font-mono text-[0.625rem] text-faint">
                  git clone URL
                </span>
              </div>
            </button>

            {/* 次级操作卡 2：初始化 */}
            <button
              type="button"
              onClick={() => void pickAndInit()}
              className="group flex flex-col items-start gap-2.5 rounded-2xl border border-brd bg-panel/85 p-3.5 text-left backdrop-blur-md transition-all duration-150 hover:border-brd-strong hover:bg-panel2 active:scale-[0.985]"
            >
              <span className="flex h-8 w-8 items-center justify-center rounded-lg border border-brd-soft bg-panel2 text-ink transition-transform duration-150 group-hover:scale-105">
                <FolderPlus size={14} aria-hidden />
              </span>
              <div>
                <span className="block text-xs font-semibold text-ink">初始化新仓库</span>
                <span className="mt-0.5 block font-mono text-[0.625rem] text-faint">
                  git init
                </span>
              </div>
            </button>
          </div>

          {/* 迷你图谱名片 */}
          <div
            style={{ animationDelay: "120ms" }}
            className="rise-in mt-4 hidden items-center justify-between gap-3 rounded-2xl border border-brd-soft bg-panel/70 px-4 py-3 backdrop-blur-md sm:flex"
          >
            <div className="flex items-center gap-3">
              <MiniGraphArt />
              <div className="space-y-1">
                <div className="flex items-center gap-1.5 text-[0.6875rem] font-medium text-ink">
                  <Sparkles size={11} className="text-dim" aria-hidden />
                  <span>高性能虚拟图谱 + AI 冲突辅助</span>
                </div>
                <p className="text-[0.65625rem] text-faint">
                  零第三方 Git 封装，完整继承本机 gitconfig 与 hooks
                </p>
              </div>
            </div>
          </div>
        </section>

        {/* 右栏：最近仓库工作台卡片（纯净黑白灰毛玻璃） */}
        <section
          style={{ animationDelay: "90ms" }}
          className="rise-in flex h-[min(520px,74vh)] flex-col overflow-hidden rounded-2xl border border-brd bg-panel/85 shadow-card backdrop-blur-xl"
        >
          {/* 卡片顶栏 + 搜索过滤 */}
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-brd-soft px-4 py-3">
            <div className="flex items-center gap-2">
              <FolderGit2 size={14} className="text-dim" aria-hidden />
              <h2 className="text-xs font-semibold text-ink">最近打开</h2>
              {recent.length > 0 && (
                <span className="tnum rounded-full bg-panel2 px-1.5 py-0.5 font-mono text-[0.59375rem] text-faint">
                  {recent.length}
                </span>
              )}
            </div>
            {recent.length > 3 && (
              <div className="flex h-7 w-40 items-center gap-1.5 rounded-lg border border-brd-soft bg-bg/70 px-2 text-xs text-faint transition-all focus-within:w-48 focus-within:border-brd-strong focus-within:bg-bg">
                <Search size={11} className="shrink-0" aria-hidden />
                <input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="筛选仓库…"
                  aria-label="筛选最近仓库"
                  className="min-w-0 flex-1 bg-transparent text-[0.6875rem] text-ink outline-none placeholder:text-faint"
                />
                {query && (
                  <button
                    type="button"
                    onClick={() => setQuery("")}
                    aria-label="清空筛选"
                    className="text-faint hover:text-ink"
                  >
                    <X size={10} aria-hidden />
                  </button>
                )}
              </div>
            )}
          </div>

          {/* 仓库列表 */}
          <div className="min-h-0 flex-1 overflow-y-auto p-2">
            {recent.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
                <span className="flex h-12 w-12 items-center justify-center rounded-2xl border border-brd bg-panel2 text-faint">
                  <GitBranch size={20} strokeWidth={1.5} aria-hidden />
                </span>
                <div>
                  <p className="text-xs font-medium text-dim">还没有最近打开的仓库</p>
                  <p className="mt-1 text-[0.6875rem] text-faint">
                    从左侧打开本地目录或克隆远程仓库开始
                  </p>
                </div>
              </div>
            ) : filteredRecent.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center gap-2 text-center text-faint">
                <p className="text-xs">没有匹配 “{query}” 的仓库</p>
                <button
                  type="button"
                  onClick={() => setQuery("")}
                  className="btn-ghost text-[0.6875rem] text-ink"
                >
                  清除筛选
                </button>
              </div>
            ) : (
              <div className="space-y-1">
                {filteredRecent.map((e) => (
                  <div
                    key={e.path}
                    className="group relative flex items-center rounded-xl border border-transparent transition-all duration-120 hover:border-brd-soft hover:bg-panel2/90"
                  >
                    <button
                      type="button"
                      onClick={() => void openRepo(e.path)}
                      className="flex min-w-0 flex-1 items-center gap-3 px-3 py-2.5 text-left"
                      title={e.path}
                    >
                      <span
                        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-brd-soft bg-panel2 font-mono text-xs font-semibold uppercase text-dim transition-colors duration-150 group-hover:border-transparent group-hover:bg-accent group-hover:text-accent-fg"
                        aria-hidden
                      >
                        {e.name.slice(0, 2)}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-[0.8125rem] font-medium text-ink">
                          {e.name}
                        </span>
                        <span className="mt-0.5 block truncate font-mono text-[0.625rem] text-faint">
                          {e.path}
                        </span>
                      </span>
                      <ArrowRight
                        size={14}
                        aria-hidden
                        className="ml-2 shrink-0 text-ink opacity-0 transition-all duration-150 group-hover:translate-x-0.5 group-hover:opacity-80"
                      />
                    </button>
                    <button
                      type="button"
                      onClick={() => void removeRecent(e.path)}
                      className="mr-2 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint opacity-0 transition-colors hover:bg-bad-soft hover:text-bad group-hover:opacity-100"
                      title="从列表移除"
                      aria-label={`从列表移除 ${e.name}`}
                    >
                      <X size={12} aria-hidden />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 底部提示条 */}
          <div className="flex shrink-0 items-center justify-between border-t border-brd-soft bg-panel2/30 px-4 py-2 text-[0.625rem] text-faint">
            <span>点击仓库直接进入提交图谱</span>
            <span className="font-mono">Ctrl + K 快速跳转</span>
          </div>
        </section>
      </div>
    </main>
  );
}

/* 迷你黑白灰图谱 SVG（左栏底部装饰卡） */
function MiniGraphArt() {
  return (
    <svg width="56" height="36" viewBox="0 0 56 36" fill="none" aria-hidden className="shrink-0 text-ink">
      <path d="M8 18 H48" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" opacity="0.55" />
      <path
        d="M16 18 C21 18 22 8 28 8 H38 C43 8 44 18 48 18"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.32"
      />
      <path
        d="M22 18 C27 18 28 28 34 28 H44"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        opacity="0.22"
      />
      <circle cx="8" cy="18" r="2.8" fill="currentColor" opacity="0.7" />
      <circle cx="28" cy="8" r="2.6" fill="currentColor" opacity="0.45" />
      <circle cx="34" cy="28" r="2.6" fill="currentColor" opacity="0.35" />
      <circle cx="48" cy="18" r="5.5" fill="currentColor" opacity="0.14" />
      <circle cx="48" cy="18" r="2.8" fill="currentColor" />
    </svg>
  );
}

/* 全屏背景动态提交图谱：极简银灰轨道 + 白色微光脉冲沿曲线缓缓流动 */
const BACKDROP_TRACKS = [
  { d: "M160 -20 V820", o: 0.14, pulse: true, slow: false },
  { d: "M160 140 C160 210 260 210 260 280 L260 540 C260 610 160 610 160 680", o: 0.11, pulse: true, slow: true },
  { d: "M1040 -20 V820", o: 0.12, pulse: false, slow: false },
  { d: "M1040 120 C1040 190 930 190 930 260 L930 580 C930 650 1040 650 1040 720", o: 0.11, pulse: true, slow: true },
  { d: "M260 340 C260 400 350 400 350 460 L350 820", o: 0.08, pulse: false, slow: false },
];

const BACKDROP_NODES: Array<[number, number]> = [
  [160, 140],
  [160, 420],
  [160, 680],
  [260, 340],
  [260, 500],
  [1040, 120],
  [930, 320],
  [930, 520],
];

function LiveGraphBackdrop() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 1200 800"
      preserveAspectRatio="xMidYMid slice"
      className="pointer-events-none absolute inset-0 z-0 h-full w-full text-ink"
      style={{
        WebkitMaskImage:
          "radial-gradient(ellipse 85% 75% at 50% 50%, #000 35%, transparent 95%)",
        maskImage:
          "radial-gradient(ellipse 85% 75% at 50% 50%, #000 35%, transparent 95%)",
      }}
    >
      <g fill="none">
        {BACKDROP_TRACKS.map((t, i) => (
          <g key={i}>
            <path d={t.d} stroke="currentColor" strokeWidth="1.4" opacity={t.o} />
            {t.pulse && (
              <path
                d={t.d}
                stroke="currentColor"
                strokeWidth="1.8"
                strokeLinecap="round"
                opacity="0.38"
                className={t.slow ? "graph-pulse-slow" : "graph-pulse"}
              />
            )}
          </g>
        ))}
        {BACKDROP_NODES.map(([x, y], i) => (
          <g key={i}>
            <circle cx={x} cy={y} r="7" fill="currentColor" opacity="0.06" />
            <circle cx={x} cy={y} r="3" fill="var(--bg)" stroke="currentColor" strokeWidth="1.6" opacity="0.36" />
          </g>
        ))}
      </g>
    </svg>
  );
}
