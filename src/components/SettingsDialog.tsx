// 设置对话框：宽敞双栏桌面级设置中心（常规 / 外观 / AI 助手 / 关于）
// 常规与外观项即时生效；AI 助手配置与密钥走显式保存。
import { useEffect, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  Copy,
  Cpu,
  Download,
  FileCode2,
  FolderGit2,
  FolderOpen,
  GitBranch,
  Info,
  Keyboard,
  LoaderCircle,
  Lock,
  Minus,
  Monitor,
  Moon,
  Palette,
  Plus,
  RefreshCw,
  RotateCcw,
  Rows2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Sun,
  Terminal,
  User,
  Webhook,
  X,
} from "lucide-react";
import { useTheme, THEME_LABELS, ACCENT_OPTIONS } from "../theme";
import {
  useAppearance,
  UI_FONT_PRESETS,
  MONO_FONT_PRESETS,
  FONT_SCALE,
  ZOOM,
  type SettingsTab,
} from "../appearance";
import { aiErrorText, useAi } from "../stores/ai";
import { useRepo } from "../stores/repo";
import { useUpdater } from "../stores/updater";
import { useKeybindings } from "../stores/keybindings";
import {
  eventToShortcut,
  findShortcutConflict,
  formatShortcutParts,
  SHORTCUT_DEFINITIONS,
  SHORTCUT_GROUPS,
  type ShortcutActionId,
} from "../lib/keybindings";
import { computeProgress, formatBytes } from "../lib/updater";
import { asGitError, ipc } from "../lib/ipc";
import { normalizeOpenTarget, OPEN_TARGET_OPTIONS } from "../lib/openTargets";
import type {
  AiConfig,
  AiConfigView,
  AiLanguage,
  AiProvider,
  GitignoreContent,
  OpenTarget,
  RepoHooksInfo,
  RepoIdentityConfig,
  ShellIntegrationStatus,
  ThemeMode,
} from "../lib/types";
import logo from "../assets/logo.png";

const APP_VERSION = "0.1.0";

const TABS: Array<{ id: SettingsTab; label: string; desc: string; icon: typeof Palette }> = [
  { id: "general", label: "常规", desc: "代码对比偏好、外部打开程序与提交身份", icon: SlidersHorizontal },
  { id: "repo", label: "仓库", desc: "当前仓库提交身份、.gitignore 编辑与 Git Hooks 状态", icon: FolderGit2 },
  { id: "appearance", label: "外观", desc: "主题模式、字体栈与界面缩放比例", icon: Palette },
  { id: "shortcuts", label: "快捷键", desc: "自定义全局工作台、视图切换与提交图谱键盘导航", icon: Keyboard },
  { id: "ai", label: "AI 助手", desc: "提交信息生成与合并冲突取舍建议", icon: Sparkles },
  { id: "about", label: "关于", desc: "版本信息、架构特性与常用快捷键", icon: Info },
];

export function SettingsDialog() {
  const open = useAppearance((s) => s.settingsOpen);
  const close = useAppearance((s) => s.closeSettings);
  const tab = useAppearance((s) => s.settingsTab);
  const setTab = useAppearance((s) => s.setSettingsTab);
  const [recordingShortcut, setRecordingShortcut] = useState(false);

  // Escape 关闭（捕获阶段，避免输入框焦点拦截；正在录制快捷键时交给录制器处理）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !recordingShortcut) close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close, recordingShortcut]);

  if (!open) return null;
  const activeTab = TABS.find((t) => t.id === tab) ?? TABS[0];

  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] p-5 backdrop-blur-[3px]"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in flex h-[min(640px,86vh)] w-[min(820px,92vw)] overflow-hidden rounded-2xl border border-brd bg-panel/95 shadow-card backdrop-blur-xl">
        {/* 左侧分类导航 */}
        <aside className="flex w-[196px] shrink-0 flex-col border-r border-brd-soft bg-bg/45 p-4">
          <div className="mb-4 px-2.5 pt-0.5 text-[0.875rem] font-semibold tracking-[-0.015em] text-ink">
            设置
          </div>
          <nav className="flex flex-col gap-1" aria-label="设置分类">
            {TABS.map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={
                    "flex h-9 w-full items-center gap-2.5 rounded-lg px-2.5 text-left text-xs transition-colors " +
                    (active
                      ? "bg-panel2 font-medium text-ink shadow-[inset_0_0_0_1px_var(--border)]"
                      : "text-dim hover:bg-hover hover:text-ink")
                  }
                >
                  <Icon
                    size={14}
                    aria-hidden
                    className={active ? "shrink-0 text-ink" : "shrink-0 text-faint"}
                  />
                  <span className="truncate">{t.label}</span>
                </button>
              );
            })}
          </nav>
          <div className="mt-auto border-t border-brd-soft px-2.5 pt-3 text-[0.625rem] text-faint">
            <div>FumiGit v{APP_VERSION}</div>
            <div className="mt-0.5 opacity-80">常规与外观即时生效</div>
          </div>
        </aside>

        {/* 右侧内容区 */}
        <div className="flex min-w-0 flex-1 flex-col">
          <header className="flex shrink-0 items-center justify-between border-b border-brd-soft px-7 py-4">
            <div>
              <h3 className="text-[0.9375rem] font-semibold leading-tight text-ink">
                {activeTab.label}
              </h3>
              <p className="mt-0.5 text-[0.71875rem] text-faint">{activeTab.desc}</p>
            </div>
            <button
              type="button"
              onClick={close}
              aria-label="关闭设置"
              className="flex h-7 w-7 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-ink"
            >
              <X size={15} aria-hidden />
            </button>
          </header>

          <div className="min-h-0 flex-1 overflow-y-auto px-7 py-6">
            {tab === "general" && <GeneralTab onOpenRepoTab={() => setTab("repo")} />}
            {tab === "repo" && <RepoTab />}
            {tab === "appearance" && <AppearanceTab />}
            {tab === "shortcuts" && (
              <ShortcutsTab onRecordingChange={setRecordingShortcut} />
            )}
            {tab === "ai" && <AiTab />}
            {tab === "about" && <AboutTab />}
          </div>
        </div>
      </div>
    </div>
  );
}

/* ── 通用排版基元 ─────────────────────────────────────────────────────────── */

function GroupCard({
  title,
  children,
}: {
  title?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="mb-6 last:mb-0">
      {title && <h4 className="section-label mb-2.5 px-0.5">{title}</h4>}
      <div className="divide-y divide-brd-soft rounded-xl border border-brd-soft bg-panel2/35">
        {children}
      </div>
    </div>
  );
}

function SettingRow({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex items-center justify-between gap-5 px-4 py-3">
      <div className="min-w-0">
        <div className="text-xs font-medium text-ink">{label}</div>
        {hint && <div className="mt-0.5 text-[0.6875rem] text-faint">{hint}</div>}
      </div>
      <div className="shrink-0">{children}</div>
    </div>
  );
}

function SelectBox({
  value,
  onChange,
  disabled,
  ariaLabel,
  className = "w-[240px]",
  children,
}: {
  value: string;
  onChange: (value: string) => void;
  disabled?: boolean;
  ariaLabel: string;
  className?: string;
  children: React.ReactNode;
}) {
  return (
    <div className={`relative ${className}`}>
      <select
        value={value}
        onChange={(e) => onChange(e.target.value)}
        disabled={disabled}
        aria-label={ariaLabel}
        className="h-8 w-full appearance-none rounded-lg border border-brd bg-bg/80 pl-3 pr-8 text-xs text-ink outline-none transition-colors hover:border-brd-strong focus:border-accent/70 disabled:opacity-40"
      >
        {children}
      </select>
      <ChevronDown
        size={12}
        aria-hidden
        className="pointer-events-none absolute right-2.5 top-1/2 -translate-y-1/2 text-faint"
      />
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  ariaLabel,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  ariaLabel: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={ariaLabel}
      onClick={() => onChange(!checked)}
      className={
        "relative inline-flex h-5 w-9 shrink-0 items-center rounded-full transition-colors duration-150 " +
        (checked ? "bg-accent" : "bg-panel3")
      }
    >
      <span
        className={
          "inline-block h-3.5 w-3.5 rounded-full transition-transform duration-150 " +
          (checked ? "translate-x-[19px] bg-accent-fg" : "translate-x-[3px] bg-dim")
        }
      />
    </button>
  );
}

/* ── Tab 1: 常规 ──────────────────────────────────────────────────────────── */

function GeneralTab({ onOpenRepoTab }: { onOpenRepoTab: () => void }) {
  const configured = useRepo((s) => s.config?.default_open_target);
  const setDefaultOpenTarget = useRepo((s) => s.setDefaultOpenTarget);
  const diffMode = useRepo((s) => s.diffMode);
  const setDiffMode = useRepo((s) => s.setDiffMode);
  const diffWordHighlight = useRepo((s) => s.diffWordHighlight);
  const setDiffWordHighlight = useRepo((s) => s.setDiffWordHighlight);
  const diffIgnoreWhitespace = useRepo((s) => s.diffIgnoreWhitespace);
  const setDiffIgnoreWhitespace = useRepo((s) => s.setDiffIgnoreWhitespace);
  const identity = useRepo((s) => s.identity);
  const meta = useRepo((s) => s.meta);
  const pushToast = useRepo((s) => s.pushToast);
  const autoCheckUpdates = useUpdater((s) => s.autoCheck);
  const setAutoCheckUpdates = useUpdater((s) => s.setAutoCheck);
  const current = normalizeOpenTarget(configured);
  const [shellStatus, setShellStatus] = useState<ShellIntegrationStatus | null>(null);
  const [shellBusy, setShellBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    void ipc
      .getShellIntegrationStatus()
      .then((s) => {
        if (alive) setShellStatus(s);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, []);

  const toggleShellIntegration = async (next: boolean) => {
    if (shellBusy) return;
    setShellBusy(true);
    try {
      const updated = await ipc.setShellIntegration(next);
      setShellStatus(updated);
      pushToast(
        "ok",
        updated.installed
          ? "已添加资源管理器右键「用 FumiGit 打开」"
          : "已移除资源管理器右键菜单",
      );
    } catch (e) {
      pushToast("err", (await asGitError(e)).message);
    } finally {
      setShellBusy(false);
    }
  };

  return (
    <div>
      {/* 代码对比（Diff）偏好 */}
      <GroupCard title="代码对比偏好">
        <SettingRow label="默认对比布局" hint="查看文件变更或提交详情时的展示方式">
          <div className="flex items-center gap-0.5 rounded-lg bg-bg/80 p-0.5 ring-1 ring-brd">
            <button
              type="button"
              onClick={() => setDiffMode("unified")}
              aria-pressed={diffMode === "unified"}
              className={
                "flex h-6 items-center gap-1.5 rounded-md px-2.5 text-[0.6875rem] transition-colors " +
                (diffMode === "unified"
                  ? "bg-accent font-medium text-accent-fg"
                  : "text-dim hover:text-ink")
              }
            >
              <Rows2 size={11} aria-hidden />
              行内
            </button>
            <button
              type="button"
              onClick={() => setDiffMode("split")}
              aria-pressed={diffMode === "split"}
              className={
                "flex h-6 items-center gap-1.5 rounded-md px-2.5 text-[0.6875rem] transition-colors " +
                (diffMode === "split"
                  ? "bg-accent font-medium text-accent-fg"
                  : "text-dim hover:text-ink")
              }
            >
              <Columns2 size={11} aria-hidden />
              并排
            </button>
          </div>
        </SettingRow>
        <SettingRow label="词级差异高亮" hint="在增删行内精确标出改动的具体词段">
          <Toggle
            checked={diffWordHighlight}
            onChange={setDiffWordHighlight}
            ariaLabel="词级差异高亮"
          />
        </SettingRow>
        <SettingRow label="忽略空白字符差异" hint="等效于 git diff -w，减少缩进变动干扰">
          <Toggle
            checked={diffIgnoreWhitespace}
            onChange={(v) => void setDiffIgnoreWhitespace(v)}
            ariaLabel="忽略空白字符差异"
          />
        </SettingRow>
      </GroupCard>

      {/* 默认外部打开程序 */}
      <div className="mb-6">
        <h4 className="section-label mb-2.5 px-0.5">默认外部打开程序</h4>
        <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
          {OPEN_TARGET_OPTIONS.map((opt) => {
            const Icon = opt.Icon;
            const active = opt.value === current;
            return (
              <button
                key={opt.value}
                type="button"
                onClick={() => void setDefaultOpenTarget(opt.value as OpenTarget)}
                aria-pressed={active}
                className={
                  "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all " +
                  (active
                    ? "border-accent bg-panel2 text-ink shadow-xs"
                    : "border-brd-soft bg-panel2/35 text-dim hover:border-brd hover:bg-panel2/70 hover:text-ink")
                }
              >
                <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-bg/80 ring-1 ring-brd-soft">
                  <Icon className="h-4 w-4" />
                </span>
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{opt.label}</span>
                {active && <Check size={13} className="shrink-0 text-ink" aria-hidden />}
              </button>
            );
          })}
        </div>
        <p className="mt-2 px-0.5 text-[0.65625rem] text-faint">
          点击顶部工具栏打开按钮时直接启动该程序，也可通过旁边的下拉菜单临时切换。
        </p>
      </div>

      {/* 自动检查更新 */}
      <GroupCard title="应用更新">
        <SettingRow
          label="自动检查更新"
          hint="启动后、切回前台及后台定时静默检查 GitHub Releases 新版本，网络异常自动退避重试且不打扰"
        >
          <Toggle
            checked={autoCheckUpdates}
            onChange={setAutoCheckUpdates}
            ariaLabel="自动检查更新"
          />
        </SettingRow>
      </GroupCard>

      {/* Windows 资源管理器右键集成（HKCU，无需管理员权限） */}
      {shellStatus?.supported && (
        <GroupCard title="系统集成">
          <SettingRow
            label="资源管理器右键「用 FumiGit 打开」"
            hint="在文件夹及目录空白处右键菜单中注册快捷入口（仅当前用户，无需管理员权限）"
          >
            <Toggle
              checked={shellStatus.installed}
              onChange={(next) => void toggleShellIntegration(next)}
              ariaLabel="资源管理器右键用 FumiGit 打开"
            />
          </SettingRow>
        </GroupCard>
      )}

      {/* 当前仓库 Git 提交身份（只读核对） */}
      {meta && (
        <GroupCard title={`当前仓库提交身份（${meta.name}）`}>
          <div className="flex items-center gap-3 px-4 py-3">
            <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-bg/80 text-dim ring-1 ring-brd-soft">
              <User size={14} aria-hidden />
            </span>
            <div className="min-w-0 flex-1">
              <div className="truncate text-xs font-medium text-ink">
                {identity?.name || "未配置 user.name"}
              </div>
              <div className="mt-0.5 truncate font-mono text-[0.6875rem] text-faint">
                {identity?.email || "未配置 user.email"}
              </div>
            </div>
            <button
              type="button"
              onClick={onOpenRepoTab}
              className="btn-ghost h-7 shrink-0 border border-brd bg-bg/70 px-2.5 text-[0.6875rem] hover:bg-panel2"
            >
              编辑配置
            </button>
          </div>
        </GroupCard>
      )}
    </div>
  );
}

/* ── Tab 1.5: 仓库配置与 Hooks 可视化 ─────────────────────────────────────── */

const COMMON_GITIGNORE_PATTERNS = [
  "node_modules/",
  ".env",
  ".env.local",
  "dist/",
  "build/",
  "target/",
  ".DS_Store",
];

function RepoTab() {
  const meta = useRepo((s) => s.meta);
  const refreshRepo = useRepo((s) => s.refresh);
  const pushToast = useRepo((s) => s.pushToast);

  // 1) 提交身份
  const [idCfg, setIdCfg] = useState<RepoIdentityConfig | null>(null);
  const [nameDraft, setNameDraft] = useState("");
  const [emailDraft, setEmailDraft] = useState("");
  const [idSaving, setIdSaving] = useState(false);
  const [idSaved, setIdSaved] = useState(false);

  // 2) .gitignore
  const [ignoreInfo, setIgnoreInfo] = useState<GitignoreContent | null>(null);
  const [ignoreDraft, setIgnoreDraft] = useState("");
  const [ignoreSaving, setIgnoreSaving] = useState(false);
  const [ignoreSaved, setIgnoreSaved] = useState(false);

  // 3) Hooks
  const [hooksInfo, setHooksInfo] = useState<RepoHooksInfo | null>(null);
  const [hooksLoading, setHooksLoading] = useState(false);
  const [showSamples, setShowSamples] = useState(false);
  const [previewHook, setPreviewHook] = useState<string | null>(null);
  const [previewContent, setPreviewContent] = useState<string>("");
  const [previewLoading, setPreviewLoading] = useState(false);

  const [error, setError] = useState<string | null>(null);

  const loadAll = async () => {
    if (!meta) return;
    setError(null);
    setHooksLoading(true);
    try {
      const [idRes, giRes, hooksRes] = await Promise.all([
        ipc.getRepoIdentityConfig(),
        ipc.readGitignore(),
        ipc.listRepoHooks(),
      ]);
      setIdCfg(idRes);
      setNameDraft(idRes.local_name ?? "");
      setEmailDraft(idRes.local_email ?? "");
      setIgnoreInfo(giRes);
      setIgnoreDraft(giRes.content);
      setHooksInfo(hooksRes);
    } catch (e) {
      setError((await asGitError(e)).message);
    } finally {
      setHooksLoading(false);
    }
  };

  useEffect(() => {
    setPreviewHook(null);
    setPreviewContent("");
    setIdSaved(false);
    setIgnoreSaved(false);
    void loadAll();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [meta?.path]);

  if (!meta) {
    return (
      <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-brd bg-panel2/25 px-6 py-14 text-center">
        <FolderGit2 size={28} className="mb-3 text-faint" aria-hidden />
        <div className="text-xs font-medium text-ink">尚未打开仓库</div>
        <p className="mt-1 text-[0.6875rem] text-faint">
          打开任意 Git 仓库后，可在此切换该仓库的提交身份、编辑 .gitignore 并查看生效中的 Hooks。
        </p>
      </div>
    );
  }

  const saveIdentity = async (clearLocal = false) => {
    setIdSaving(true);
    setError(null);
    setIdSaved(false);
    try {
      const next = await ipc.setRepoIdentity(
        clearLocal ? null : nameDraft.trim() || null,
        clearLocal ? null : emailDraft.trim() || null,
      );
      setIdCfg(next);
      setNameDraft(next.local_name ?? "");
      setEmailDraft(next.local_email ?? "");
      useRepo.setState({
        identity: { name: next.effective_name, email: next.effective_email },
      });
      setIdSaved(true);
    } catch (e) {
      setError((await asGitError(e)).message);
    } finally {
      setIdSaving(false);
    }
  };

  const saveGitignore = async () => {
    setIgnoreSaving(true);
    setError(null);
    setIgnoreSaved(false);
    try {
      await ipc.writeGitignore(ignoreDraft);
      const reloaded = await ipc.readGitignore();
      setIgnoreInfo(reloaded);
      setIgnoreDraft(reloaded.content);
      setIgnoreSaved(true);
      void refreshRepo();
    } catch (e) {
      setError((await asGitError(e)).message);
    } finally {
      setIgnoreSaving(false);
    }
  };

  const appendIgnorePattern = (pattern: string) => {
    const lines = ignoreDraft.split(/\r?\n/).map((l) => l.trim());
    if (lines.includes(pattern)) return;
    const sep = ignoreDraft.length > 0 && !ignoreDraft.endsWith("\n") ? "\n" : "";
    setIgnoreDraft(`${ignoreDraft}${sep}${pattern}\n`);
    setIgnoreSaved(false);
  };

  const toggleHookPreview = async (name: string) => {
    if (previewHook === name) {
      setPreviewHook(null);
      return;
    }
    setPreviewHook(name);
    setPreviewLoading(true);
    setPreviewContent("");
    try {
      const text = await ipc.readHookPreview(name);
      setPreviewContent(text);
    } catch (e) {
      setPreviewContent(`读取失败：${(await asGitError(e)).message}`);
    } finally {
      setPreviewLoading(false);
    }
  };

  const openHooksDir = async () => {
    if (!hooksInfo?.dir_exists) return;
    try {
      await ipc.openPathWith(hooksInfo.hooks_dir, "file_explorer");
    } catch (e) {
      pushToast("err", (await asGitError(e)).message);
    }
  };

  const hasLocalIdentity = Boolean(idCfg?.local_name || idCfg?.local_email);
  const ignoreDirty = ignoreInfo !== null && ignoreDraft !== ignoreInfo.content;
  const activeHooks = hooksInfo?.hooks.filter((h) => !h.is_sample) ?? [];
  const sampleHooks = hooksInfo?.hooks.filter((h) => h.is_sample) ?? [];

  return (
    <div>
      {error && (
        <div className="mb-5 rounded-xl border border-bad/25 bg-bad-soft px-3.5 py-2.5 text-xs text-bad">
          {error}
        </div>
      )}

      {/* 1. 当前仓库提交身份 */}
      <GroupCard title={`提交身份（${meta.name}）`}>
        <div className="flex items-center justify-between gap-3 bg-bg/40 px-4 py-2.5 text-xs">
          <div className="min-w-0">
            <span className="text-faint">当前生效：</span>
            <span className="font-medium text-ink">
              {idCfg?.effective_name || "未配置姓名"}
            </span>
            <span className="mx-1.5 text-faint">·</span>
            <span className="font-mono text-[0.6875rem] text-dim">
              {idCfg?.effective_email || "未配置邮箱"}
            </span>
          </div>
          <span
            className={
              "shrink-0 rounded-md px-2 py-0.5 font-mono text-[0.625rem] " +
              (hasLocalIdentity
                ? "bg-accent-soft text-accent-ink"
                : "bg-panel2 text-faint")
            }
          >
            {hasLocalIdentity ? "局部覆盖" : "继承全局"}
          </span>
        </div>
        <div className="space-y-3 p-4">
          <FormGridRow label="user.name">
            <input
              value={nameDraft}
              onChange={(e) => {
                setNameDraft(e.target.value);
                setIdSaved(false);
              }}
              placeholder={
                idCfg?.global_name ? `留空继承全局：${idCfg.global_name}` : "输入本仓库提交者姓名"
              }
              spellCheck={false}
              className={fieldInputCls}
              aria-label="当前仓库 user.name"
            />
          </FormGridRow>
          <FormGridRow label="user.email">
            <input
              value={emailDraft}
              onChange={(e) => {
                setEmailDraft(e.target.value);
                setIdSaved(false);
              }}
              placeholder={
                idCfg?.global_email
                  ? `留空继承全局：${idCfg.global_email}`
                  : "输入本仓库提交者邮箱"
              }
              spellCheck={false}
              className={fieldInputCls}
              aria-label="当前仓库 user.email"
            />
          </FormGridRow>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <button
              type="button"
              disabled={idSaving}
              onClick={() => void saveIdentity(false)}
              className="btn-primary h-7 px-3 text-xs"
            >
              {idSaving && <LoaderCircle size={11} className="animate-spin" aria-hidden />}
              保存到本仓库
            </button>
            {hasLocalIdentity && (
              <button
                type="button"
                disabled={idSaving}
                onClick={() => void saveIdentity(true)}
                className="btn-ghost h-7 border border-brd bg-bg/60 px-2.5 text-xs hover:bg-panel2"
              >
                清除局部配置（回退全局）
              </button>
            )}
            {idSaved && <span className="ml-auto text-xs text-ok">已更新</span>}
          </div>
        </div>
      </GroupCard>

      {/* 2. .gitignore 快捷编辑 */}
      <GroupCard title=".gitignore 快捷编辑">
        <div className="p-4">
          <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-1.5 text-[0.6875rem] text-faint">
              <FileCode2 size={12} className="shrink-0" aria-hidden />
              <span className="truncate font-mono" title={ignoreInfo?.path}>
                {ignoreInfo?.path ?? ".gitignore"}
              </span>
              {ignoreInfo && !ignoreInfo.exists && (
                <span className="shrink-0 rounded bg-panel2 px-1.5 py-0.5 text-[0.625rem] text-warn">
                  尚未创建
                </span>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-1">
              {COMMON_GITIGNORE_PATTERNS.map((pat) => (
                <button
                  key={pat}
                  type="button"
                  onClick={() => appendIgnorePattern(pat)}
                  title={`追加 ${pat}`}
                  className="rounded-md border border-brd-soft bg-bg/70 px-1.5 py-0.5 font-mono text-[0.625rem] text-dim transition-colors hover:border-brd hover:bg-panel2 hover:text-ink"
                >
                  + {pat}
                </button>
              ))}
            </div>
          </div>
          <textarea
            value={ignoreDraft}
            onChange={(e) => {
              setIgnoreDraft(e.target.value);
              setIgnoreSaved(false);
            }}
            rows={7}
            spellCheck={false}
            placeholder="# 每行一条忽略规则，例如：&#10;node_modules/&#10;.env"
            aria-label=".gitignore 内容"
            className="w-full resize-y rounded-lg border border-brd bg-bg/85 p-3 font-mono text-xs leading-relaxed text-ink outline-none transition-colors placeholder:text-faint hover:border-brd-strong focus:border-accent/70"
          />
          <div className="mt-2.5 flex items-center gap-2">
            <button
              type="button"
              disabled={ignoreSaving || !ignoreDirty}
              onClick={() => void saveGitignore()}
              className="btn-primary h-7 px-3 text-xs disabled:opacity-45"
            >
              {ignoreSaving && <LoaderCircle size={11} className="animate-spin" aria-hidden />}
              保存 .gitignore
            </button>
            {ignoreDirty && (
              <button
                type="button"
                disabled={ignoreSaving}
                onClick={() => setIgnoreDraft(ignoreInfo?.content ?? "")}
                className="btn-ghost h-7 px-2.5 text-xs"
              >
                还原修改
              </button>
            )}
            {ignoreSaved && <span className="ml-auto text-xs text-ok">已保存并刷新工作区</span>}
          </div>
        </div>
      </GroupCard>

      {/* 3. Git Hooks 可视化（只读） */}
      <GroupCard title="Git Hooks（只读）">
        <div className="flex items-center justify-between gap-3 bg-bg/40 px-4 py-2.5">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <Webhook size={12} className="shrink-0 text-dim" aria-hidden />
              <span
                className="truncate font-mono text-[0.6875rem] text-ink select-text"
                title={hooksInfo?.hooks_dir}
              >
                {hooksInfo?.hooks_dir ?? "加载中…"}
              </span>
            </div>
            <div className="mt-0.5 text-[0.65625rem] text-faint">
              {hooksInfo?.configured_path
                ? `来源：core.hooksPath = ${hooksInfo.configured_path}`
                : "来源：默认 .git/hooks 目录"}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {hooksInfo?.dir_exists && (
              <button
                type="button"
                onClick={() => void openHooksDir()}
                className="btn-ghost h-7 border border-brd bg-bg/70 px-2.5 text-[0.6875rem] hover:bg-panel2"
                title="在文件管理器中打开 Hooks 目录"
              >
                <FolderOpen size={12} aria-hidden />
                打开目录
              </button>
            )}
            <button
              type="button"
              onClick={() => void loadAll()}
              disabled={hooksLoading}
              className="btn-ghost icon-btn"
              title="重新扫描 Hooks"
              aria-label="重新扫描 Hooks"
            >
              <RefreshCw
                size={12}
                className={hooksLoading ? "animate-spin" : ""}
                aria-hidden
              />
            </button>
          </div>
        </div>

        <div className="p-3">
          {!hooksInfo?.dir_exists ? (
            <div className="px-2 py-3 text-xs text-faint">
              Hooks 目录不存在（当前仓库没有生效的 Git Hook 脚本）。
            </div>
          ) : activeHooks.length === 0 ? (
            <div className="px-2 py-2.5 text-xs text-faint">
              当前无已启用的 Hook 脚本。
            </div>
          ) : (
            <div className="space-y-1">
              {activeHooks.map((h) => {
                const expanded = previewHook === h.name;
                return (
                  <div key={h.name} className="rounded-lg border border-brd-soft bg-bg/50">
                    <button
                      type="button"
                      onClick={() => void toggleHookPreview(h.name)}
                      className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition-colors hover:bg-hover"
                    >
                      {expanded ? (
                        <ChevronDown size={12} className="shrink-0 text-faint" aria-hidden />
                      ) : (
                        <ChevronRight size={12} className="shrink-0 text-faint" aria-hidden />
                      )}
                      <span
                        className={
                          "h-1.5 w-1.5 shrink-0 rounded-full " +
                          (h.enabled ? "bg-ok" : "bg-warn")
                        }
                        aria-hidden
                      />
                      <span className="min-w-0 flex-1 truncate font-mono font-medium text-ink">
                        {h.name}
                      </span>
                      <span
                        className={
                          "shrink-0 rounded px-1.5 py-0.5 text-[0.625rem] " +
                          (h.enabled
                            ? "bg-ok-soft text-ok"
                            : "bg-warn-soft text-warn")
                        }
                      >
                        {h.enabled ? "已启用" : "无执行权限"}
                      </span>
                      <span className="tnum shrink-0 font-mono text-[0.625rem] text-faint">
                        {h.size} B
                      </span>
                    </button>
                    {expanded && (
                      <div className="border-t border-brd-soft bg-bg/90 p-3">
                        {previewLoading ? (
                          <div className="text-[0.6875rem] text-faint">读取脚本内容…</div>
                        ) : (
                          <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[0.6875rem] leading-relaxed text-dim select-text">
                            {previewContent || "（空文件）"}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}

          {sampleHooks.length > 0 && (
            <div className="mt-2.5 border-t border-brd-soft pt-2.5">
              <button
                type="button"
                onClick={() => setShowSamples((v) => !v)}
                className="flex items-center gap-1.5 px-1 text-[0.6875rem] text-faint transition-colors hover:text-ink"
              >
                {showSamples ? (
                  <ChevronDown size={11} aria-hidden />
                ) : (
                  <ChevronRight size={11} aria-hidden />
                )}
                {showSamples ? "收起" : "查看"} {sampleHooks.length} 个未启用的示例钩子（.sample）
              </button>
              {showSamples && (
                <div className="mt-2 flex flex-wrap gap-1.5 px-1">
                  {sampleHooks.map((h) => (
                    <span
                      key={h.name}
                      className="rounded-md border border-brd-soft bg-bg/50 px-2 py-0.5 font-mono text-[0.625rem] text-faint"
                    >
                      {h.name}
                    </span>
                  ))}
                </div>
              )}
            </div>
          )}
        </div>
      </GroupCard>
    </div>
  );
}

/* ── Tab 2: 外观 ──────────────────────────────────────────────────────────── */

const THEME_META: Record<ThemeMode, { icon: typeof Moon; desc: string }> = {
  dark: { icon: Moon, desc: "深邃纯黑" },
  light: { icon: Sun, desc: "纯净亮白" },
  system: { icon: Monitor, desc: "跟随系统" },
};

function AppearanceTab() {
  const mode = useTheme((s) => s.mode);
  const setMode = useTheme((s) => s.setMode);
  const accent = useTheme((s) => s.accent);
  const setAccent = useTheme((s) => s.setAccent);
  const uiFont = useAppearance((s) => s.uiFont);
  const monoFont = useAppearance((s) => s.monoFont);
  const setUiFont = useAppearance((s) => s.setUiFont);
  const setMonoFont = useAppearance((s) => s.setMonoFont);
  const fontScale = useAppearance((s) => s.fontScale);
  const zoom = useAppearance((s) => s.zoom);
  const bumpFontScale = useAppearance((s) => s.bumpFontScale);
  const resetFontScale = useAppearance((s) => s.resetFontScale);
  const bumpZoom = useAppearance((s) => s.bumpZoom);
  const resetZoom = useAppearance((s) => s.resetZoom);

  return (
    <div>
      {/* 主题选择卡 */}
      <div className="mb-6">
        <h4 className="section-label mb-2.5 px-0.5">主题模式</h4>
        <div className="grid grid-cols-3 gap-2.5">
          {(Object.keys(THEME_LABELS) as ThemeMode[]).map((m) => {
            const Icon = THEME_META[m].icon;
            const active = mode === m;
            return (
              <button
                key={m}
                type="button"
                onClick={() => setMode(m)}
                aria-pressed={active}
                className={
                  "flex items-center gap-3 rounded-xl border px-3.5 py-3 text-left transition-all " +
                  (active
                    ? "border-accent bg-panel2 text-ink shadow-xs"
                    : "border-brd-soft bg-panel2/35 text-dim hover:border-brd hover:bg-panel2/70 hover:text-ink")
                }
              >
                <span
                  className={
                    "flex h-8 w-8 shrink-0 items-center justify-center rounded-lg " +
                    (active ? "bg-accent text-accent-fg" : "bg-panel3 text-dim")
                  }
                >
                  <Icon size={14} aria-hidden />
                </span>
                <span className="min-w-0">
                  <span className="block text-xs font-medium">{THEME_LABELS[m]}</span>
                  <span className="block text-[0.625rem] text-faint">{THEME_META[m].desc}</span>
                </span>
              </button>
            );
          })}
        </div>
      </div>

      {/* 主题色选择 */}
      <div className="mb-6">
        <h4 className="section-label mb-2.5 px-0.5">主题色</h4>
        <div className="grid grid-cols-3 gap-2">
          {ACCENT_OPTIONS.map((opt) => {
            const active = accent === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                onClick={() => setAccent(opt.id)}
                aria-pressed={active}
                className={
                  "flex items-center gap-2.5 rounded-xl border px-3 py-2.5 text-left transition-all " +
                  (active
                    ? "border-accent bg-panel2 text-ink shadow-xs"
                    : "border-brd-soft bg-panel2/35 text-dim hover:border-brd hover:bg-panel2/70 hover:text-ink")
                }
              >
                {opt.id === "mono" ? (
                  <span
                    aria-hidden
                    className="h-4 w-4 shrink-0 rounded-full ring-1 ring-brd-strong"
                    style={{
                      background: "linear-gradient(135deg, #fafafa 50%, #18181b 50%)",
                    }}
                  />
                ) : (
                  <span
                    aria-hidden
                    className="h-4 w-4 shrink-0 rounded-full ring-1 ring-white/15"
                    style={{ backgroundColor: opt.swatch }}
                  />
                )}
                <span className="min-w-0 flex-1 truncate text-xs font-medium">{opt.label}</span>
                {active && <Check size={12} className="shrink-0 text-accent-ink" aria-hidden />}
              </button>
            );
          })}
        </div>
      </div>

      {/* 字体分组 */}
      <GroupCard title="字体">
        <SettingRow label="界面字体" hint="正文、按钮与提交说明">
          <SelectBox
            value={uiFont ?? ""}
            onChange={(v) => setUiFont(v || null)}
            ariaLabel="界面字体"
          >
            {UI_FONT_PRESETS.map((p) => (
              <option key={p.key ?? "default"} value={p.key ?? ""}>
                {p.label}
              </option>
            ))}
          </SelectBox>
        </SettingRow>
        <SettingRow label="等宽字体" hint="代码差异、分支名与提交哈希">
          <SelectBox
            value={monoFont ?? ""}
            onChange={(v) => setMonoFont(v || null)}
            ariaLabel="等宽字体"
          >
            {MONO_FONT_PRESETS.map((p) => (
              <option key={p.key ?? "default"} value={p.key ?? ""}>
                {p.label}
              </option>
            ))}
          </SelectBox>
        </SettingRow>
        <div className="flex items-center justify-between bg-bg/45 px-4 py-3 text-xs text-dim">
          <span>
            提交图谱是主角 <span className="font-mono text-ink">5d16d09</span> AaBb 与国
          </span>
          <span className="font-mono text-[0.625rem] text-faint">实时预览</span>
        </div>
      </GroupCard>

      {/* 缩放分组 */}
      <GroupCard title="大小与缩放">
        <SettingRow label="字号比例" hint="仅缩放文字，布局尺寸保持稳定">
          <Stepper
            value={fontScale}
            min={FONT_SCALE.min}
            max={FONT_SCALE.max}
            onBump={bumpFontScale}
            onReset={resetFontScale}
            ariaLabel="字号"
          />
        </SettingRow>
        <SettingRow label="界面缩放" hint="快捷键 Ctrl+= / - / 0">
          <Stepper
            value={zoom}
            min={ZOOM.min}
            max={ZOOM.max}
            onBump={bumpZoom}
            onReset={resetZoom}
            ariaLabel="缩放"
          />
        </SettingRow>
      </GroupCard>
    </div>
  );
}

function Stepper({
  value,
  min,
  max,
  onBump,
  onReset,
  ariaLabel,
}: {
  value: number;
  min: number;
  max: number;
  onBump: (dir: 1 | -1) => void;
  onReset: () => void;
  ariaLabel: string;
}) {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return (
    <div className="flex items-center gap-1.5">
      <div className="flex h-8 items-center rounded-lg border border-brd bg-bg/80 p-0.5">
        <button
          type="button"
          className="flex h-6 w-7 items-center justify-center rounded-md text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-35"
          aria-label={`${ariaLabel}减小`}
          disabled={value <= min}
          onClick={() => onBump(-1)}
        >
          <Minus size={11} aria-hidden />
        </button>
        <span className="tnum w-12 text-center font-mono text-xs font-medium text-ink">
          {pct(value)}
        </span>
        <button
          type="button"
          className="flex h-6 w-7 items-center justify-center rounded-md text-dim transition-colors hover:bg-hover hover:text-ink disabled:opacity-35"
          aria-label={`${ariaLabel}增大`}
          disabled={value >= max}
          onClick={() => onBump(1)}
        >
          <Plus size={11} aria-hidden />
        </button>
      </div>
      <button
        type="button"
        className="flex h-8 w-8 items-center justify-center rounded-lg text-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-30"
        aria-label={`${ariaLabel}还原`}
        title="还原 100%"
        disabled={value === 1}
        onClick={onReset}
      >
        <RotateCcw size={12} aria-hidden />
      </button>
    </div>
  );
}

/* ── Tab 3: AI 助手 ───────────────────────────────────────────────────────── */

const PROVIDER_HINT: Record<AiProvider, { base: string; models: string[] }> = {
  anthropic: {
    base: "https://api.anthropic.com",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  },
  openai: {
    base: "https://api.openai.com/v1",
    models: ["gpt-4.1", "gpt-4o", "deepseek-chat"],
  },
};

const fieldInputCls =
  "h-8 w-full rounded-lg border border-brd bg-bg/80 px-3 font-mono text-xs text-ink outline-none transition-colors placeholder:text-faint hover:border-brd-strong focus:border-accent/70 disabled:opacity-40";

function AiTab() {
  const cfg = useAi((s) => s.config);
  const status = useAi((s) => s.status);
  const error = useAi((s) => s.error);
  const saveConfig = useAi((s) => s.saveConfig);
  const testConnection = useAi((s) => s.testConnection);

  const [form, setForm] = useState<AiConfig>(() => toForm(cfg));
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  const hydrated = useRef(false);
  useEffect(() => {
    if (cfg && !hydrated.current) {
      hydrated.current = true;
      setForm(toForm(cfg));
    }
  }, [cfg]);

  useEffect(() => {
    useAi.getState().clearError();
  }, []);

  const patch = (p: Partial<AiConfig>) => {
    setForm((f) => ({ ...f, ...p }));
    setSaved(false);
    setTestResult(null);
  };

  const doSave = async () => {
    setSaving(true);
    const ok = await saveConfig(form, apiKey.trim() || null);
    setSaving(false);
    if (ok) {
      setApiKey("");
      setSaved(true);
      setTestResult(null);
    }
  };

  const doTest = async () => {
    setTestResult(null);
    const ok = await testConnection(form, apiKey.trim() || null);
    setTestResult(ok ? "ok" : "fail");
  };

  const hint = PROVIDER_HINT[form.provider];
  const busy = saving || status === "testing";
  const hasAnyKey = !!cfg?.has_key || apiKey.trim().length > 0;

  return (
    <div>
      {/* 启用开关卡 */}
      <GroupCard>
        <SettingRow
          label="启用 AI 助手"
          hint="根据暂存改动生成提交信息，并在合并冲突时提供取舍建议（只读、不自动写仓库）"
        >
          <Toggle
            checked={form.enabled}
            onChange={(enabled) => patch({ enabled })}
            ariaLabel="启用 AI 助手"
          />
        </SettingRow>
      </GroupCard>

      {/* 像素级对齐的模型与端点表单 */}
      <GroupCard title="模型与端点">
        <div className="space-y-3.5 p-4">
          <FormGridRow label="服务商">
            <SelectBox
              value={form.provider}
              onChange={(v) => {
                const provider = v as AiProvider;
                patch({ provider, model: PROVIDER_HINT[provider].models[0], base_url: "" });
              }}
              disabled={!form.enabled}
              ariaLabel="服务商"
              className="w-full"
            >
              <option value="anthropic">Anthropic</option>
              <option value="openai">OpenAI 兼容</option>
            </SelectBox>
          </FormGridRow>

          <FormGridRow label="Base URL">
            <input
              value={form.base_url}
              onChange={(e) => patch({ base_url: e.target.value })}
              disabled={!form.enabled}
              placeholder={hint.base}
              spellCheck={false}
              className={fieldInputCls}
              aria-label="Base URL"
            />
          </FormGridRow>

          <FormGridRow label="模型">
            <input
              value={form.model}
              onChange={(e) => patch({ model: e.target.value })}
              disabled={!form.enabled}
              list="ai-models"
              spellCheck={false}
              className={fieldInputCls}
              aria-label="模型"
            />
            <datalist id="ai-models">
              {hint.models.map((m) => (
                <option key={m} value={m} />
              ))}
            </datalist>
          </FormGridRow>

          <FormGridRow label="输出语言">
            <SelectBox
              value={form.language}
              onChange={(v) => patch({ language: v as AiLanguage })}
              disabled={!form.enabled}
              ariaLabel="生成语言"
              className="w-full"
            >
              <option value="auto">跟随仓库历史</option>
              <option value="zh">简体中文</option>
              <option value="en">English</option>
            </SelectBox>
          </FormGridRow>

          <FormGridRow label="API 密钥">
            <input
              type="password"
              value={apiKey}
              onChange={(e) => {
                setApiKey(e.target.value);
                setSaved(false);
              }}
              disabled={!form.enabled}
              placeholder={cfg?.has_key ? "已安全保存（留空则保持不变）" : "粘贴 API 密钥"}
              autoComplete="off"
              className={fieldInputCls}
              aria-label="API 密钥"
            />
          </FormGridRow>
        </div>
      </GroupCard>

      {/* 安全提示 */}
      <div className="mb-5 flex items-start gap-2.5 rounded-xl border border-brd-soft bg-panel2/30 px-3.5 py-2.5 text-[0.6875rem] leading-relaxed text-faint">
        <ShieldCheck size={14} className="mt-0.5 shrink-0 text-dim" aria-hidden />
        <span>
          密钥仅存入系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），不写入配置文件、不回传界面。
        </span>
      </div>

      {/* 操作栏 */}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void doSave()}
          disabled={busy}
          className="btn-primary h-8 px-4"
        >
          {saving ? <LoaderCircle size={12} className="animate-spin" aria-hidden /> : null}
          保存配置
        </button>
        <button
          type="button"
          onClick={() => void doTest()}
          disabled={busy || !hasAnyKey}
          title={hasAnyKey ? "发一次极小的请求验证密钥与端点" : "先填写或保存密钥"}
          className="btn-ghost h-8 border border-brd bg-panel2/50 px-3.5 hover:bg-panel2"
        >
          {status === "testing" && <LoaderCircle size={12} className="animate-spin" aria-hidden />}
          测试连接
        </button>
        {cfg?.has_key && (
          <button
            type="button"
            onClick={() => void saveConfig(form, null, true).then(() => setSaved(true))}
            disabled={busy}
            className="btn-ghost h-8 text-bad hover:bg-bad-soft"
          >
            清除密钥
          </button>
        )}
        <span className="ml-auto text-xs">
          {saved ? (
            <span className="text-ok">已保存</span>
          ) : testResult === "ok" ? (
            <span className="text-ok">连接正常</span>
          ) : null}
        </span>
      </div>

      {(error || testResult === "fail") && (
        <p className="mt-3 rounded-xl border border-bad/25 bg-bad-soft px-3.5 py-2.5 text-xs leading-relaxed text-bad">
          {error ? aiErrorText(error) : "连接失败，请检查密钥与端点"}
        </p>
      )}
    </div>
  );
}

/* ── Tab 4: 关于 ──────────────────────────────────────────────────────────── */

const FEATURES = [
  {
    icon: Terminal,
    title: "真实 Git CLI 引擎",
    desc: "直接调用系统 git 进程，完整继承本机 gitconfig、hooks 与凭据助手",
  },
  {
    icon: GitBranch,
    title: "高性能虚拟图谱",
    desc: "视口级 Canvas 分支连线与虚拟列表，大仓库万级提交依然丝滑流畅",
  },
  {
    icon: Lock,
    title: "本地优先与零遥测",
    desc: "全部仓库数据仅在本地处理，API 密钥直存操作系统原生凭据库",
  },
  {
    icon: Cpu,
    title: "轻量原生桌面架构",
    desc: "基于 Tauri 2 + Rust + React 19 构建，启动迅速且内存占用克制",
  },
];

const SHORTCUTS: Array<{ keys: string[]; label: string }> = [
  { keys: ["Ctrl", "K"], label: "打开快速命令面板" },
  { keys: ["Ctrl", "`"], label: "展开或收起 Git 命令日志" },
  { keys: ["Ctrl", "↵"], label: "在改动区提交暂存内容" },
  { keys: ["↑", "↓"], label: "在历史图谱中上下切换提交（也支持 J / K）" },
  { keys: ["Ctrl", "+ / - / 0"], label: "放大、缩小或还原界面缩放比例" },
];

function AboutTab() {
  const [copied, setCopied] = useState(false);
  const currentVersion = useUpdater((s) => s.currentVersion);
  const status = useUpdater((s) => s.status);
  const availableVersion = useUpdater((s) => s.availableVersion);
  const releaseNotes = useUpdater((s) => s.releaseNotes);
  const downloadedBytes = useUpdater((s) => s.downloadedBytes);
  const totalBytes = useUpdater((s) => s.totalBytes);
  const error = useUpdater((s) => s.error);
  const lastSilentError = useUpdater((s) => s.lastSilentError);
  const hydrateVersion = useUpdater((s) => s.hydrateVersion);
  const checkForUpdates = useUpdater((s) => s.checkForUpdates);
  const downloadAndInstall = useUpdater((s) => s.downloadAndInstall);
  const relaunchApp = useUpdater((s) => s.relaunchApp);

  useEffect(() => {
    void hydrateVersion();
  }, [hydrateVersion]);

  const progress = computeProgress(downloadedBytes, totalBytes);

  const copyDiagnostics = () => {
    const info = `FumiGit v${currentVersion || APP_VERSION}\nIdentifier: com.fumigit.app\nRuntime: Tauri 2 · Rust · React 19`;
    void navigator.clipboard?.writeText(info).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    });
  };

  return (
    <div>
      {/* 品牌名片卡 */}
      <div className="mb-5 flex items-center gap-4 rounded-2xl border border-brd-soft bg-panel2/45 p-5">
        <img
          src={logo}
          alt=""
          className="h-14 w-14 shrink-0 rounded-2xl shadow-md ring-1 ring-brd-strong"
        />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2.5">
            <h4 className="text-lg font-semibold leading-none tracking-[-0.03em] text-ink">
              FumiGit
            </h4>
            <span className="rounded-full border border-brd bg-bg/80 px-2 py-0.5 font-mono text-[0.625rem] font-medium text-dim">
              v{currentVersion || APP_VERSION}
            </span>
          </div>
          <p className="mt-1.5 text-xs text-dim">
            面向开发者的开源 Git 可视化工作台 —— 以提交图谱为主角，轻盈、克制、本地优先。
          </p>
        </div>
        <button
          type="button"
          onClick={copyDiagnostics}
          className="btn-ghost shrink-0 border border-brd bg-bg/70 px-3 text-[0.6875rem] hover:bg-panel2"
          title="复制版本与架构信息"
        >
          {copied ? <Check size={12} className="text-ok" aria-hidden /> : <Copy size={12} aria-hidden />}
          {copied ? "已复制" : "复制信息"}
        </button>
      </div>

      {/* 软件自动更新 */}
      <GroupCard title="软件更新">
        <div className="px-4 py-3">
          <div className="flex items-center justify-between gap-4">
            <div className="min-w-0">
              <div className="flex items-center gap-2 text-xs font-medium text-ink">
                <span>
                  {status === "checking" && "正在检查新版本…"}
                  {status === "up-to-date" && "已是最新版本"}
                  {status === "available" && `发现新版本 v${availableVersion}`}
                  {status === "downloading" &&
                    `正在下载更新${progress !== null ? `（${progress}%）` : "…"}`}
                  {status === "ready" && "更新已下载完成，重启应用生效"}
                  {(status === "idle" || status === "error") && "检查 GitHub Releases 更新"}
                </span>
              </div>
              <div className="mt-0.5 text-[0.6875rem] text-faint">
                {status === "downloading"
                  ? totalBytes
                    ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
                    : `已下载 ${formatBytes(downloadedBytes)}`
                  : status === "idle" && lastSilentError
                    ? `最近一次后台检查未完成：${lastSilentError}`
                    : "基于 Tauri Updater 签名校验，安全增量升级"}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              {status === "available" && (
                <button
                  type="button"
                  onClick={() => void downloadAndInstall()}
                  className="btn-primary h-7 px-3 text-[0.6875rem]"
                >
                  <Download size={12} aria-hidden />
                  下载并安装
                </button>
              )}
              {status === "ready" && (
                <button
                  type="button"
                  onClick={() => void relaunchApp()}
                  className="btn-primary h-7 px-3 text-[0.6875rem]"
                >
                  <RotateCcw size={12} aria-hidden />
                  立即重启
                </button>
              )}
              {(status === "idle" ||
                status === "up-to-date" ||
                status === "error" ||
                status === "checking") && (
                <button
                  type="button"
                  disabled={status === "checking"}
                  onClick={() => void checkForUpdates()}
                  className="btn-ghost h-7 border border-brd bg-bg/70 px-3 text-[0.6875rem] hover:bg-panel2 disabled:opacity-50"
                >
                  {status === "checking" ? (
                    <LoaderCircle size={12} className="animate-spin" aria-hidden />
                  ) : (
                    <RefreshCw size={12} aria-hidden />
                  )}
                  检查更新
                </button>
              )}
            </div>
          </div>

          {status === "downloading" && (
            <div className="mt-3 h-1.5 w-full overflow-hidden rounded-full bg-panel3">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{ width: `${progress ?? 20}%` }}
              />
            </div>
          )}

          {status === "available" && releaseNotes && (
            <div className="mt-3 max-h-28 overflow-y-auto whitespace-pre-wrap rounded-lg border border-brd-soft bg-bg/70 px-3 py-2 text-[0.6875rem] leading-relaxed text-dim select-text">
              {releaseNotes}
            </div>
          )}

          {status === "error" && error && (
            <div className="mt-3 rounded-lg border border-bad/30 bg-[var(--bad-soft)] px-3 py-2 text-[0.6875rem] text-bad">
              {error}
            </div>
          )}
        </div>
      </GroupCard>

      {/* 架构与特性 2x2 网格 */}
      <div className="mb-6">
        <h4 className="section-label mb-2.5 px-0.5">设计理念</h4>
        <div className="grid grid-cols-2 gap-2.5">
          {FEATURES.map((f) => {
            const Icon = f.icon;
            return (
              <div
                key={f.title}
                className="rounded-xl border border-brd-soft bg-panel2/30 p-3.5"
              >
                <div className="mb-1.5 flex items-center gap-2">
                  <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-bg/80 text-ink ring-1 ring-brd-soft">
                    <Icon size={12} aria-hidden />
                  </span>
                  <span className="text-xs font-semibold text-ink">{f.title}</span>
                </div>
                <p className="text-[0.6875rem] leading-relaxed text-faint">{f.desc}</p>
              </div>
            );
          })}
        </div>
      </div>

      {/* 常用快捷键速查 */}
      <GroupCard title="常用快捷键">
        {SHORTCUTS.map((s) => (
          <div
            key={s.label}
            className="flex items-center justify-between gap-4 px-4 py-2.5 text-xs"
          >
            <span className="flex items-center gap-2 text-dim">
              <Keyboard size={12} className="shrink-0 text-faint" aria-hidden />
              {s.label}
            </span>
            <span className="flex shrink-0 items-center gap-1">
              {s.keys.map((k) => (
                <kbd
                  key={k}
                  className="rounded-md border border-brd bg-bg/80 px-1.5 py-0.5 font-mono text-[0.625rem] text-ink"
                >
                  {k}
                </kbd>
              ))}
            </span>
          </div>
        ))}
      </GroupCard>

      {/* 底部元信息 */}
      <div className="mt-5 flex items-center justify-between px-0.5 font-mono text-[0.625rem] text-faint">
        <span>com.fumigit.app</span>
        <span>Tauri 2 · Rust · React 19</span>
      </div>
    </div>
  );
}

function ShortcutsTab({
  onRecordingChange,
}: {
  onRecordingChange: (recording: boolean) => void;
}) {
  const bindings = useKeybindings((s) => s.bindings);
  const overrides = useKeybindings((s) => s.overrides);
  const setBinding = useKeybindings((s) => s.setBinding);
  const resetBinding = useKeybindings((s) => s.resetBinding);
  const resetAll = useKeybindings((s) => s.resetAll);

  const [recordingId, setRecordingId] = useState<ShortcutActionId | null>(null);
  const [conflict, setConflict] = useState<{
    targetId: ShortcutActionId;
    combo: string;
    conflictLabel: string;
  } | null>(null);

  useEffect(() => {
    onRecordingChange(recordingId !== null);
    return () => onRecordingChange(false);
  }, [recordingId, onRecordingChange]);

  useEffect(() => {
    if (!recordingId) return;
    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        setRecordingId(null);
        setConflict(null);
        return;
      }
      const combo = eventToShortcut(e);
      if (!combo) return;
      const hit = findShortcutConflict(bindings, recordingId, combo);
      if (hit) {
        setConflict({
          targetId: recordingId,
          combo,
          conflictLabel: hit.label,
        });
        return;
      }
      setBinding(recordingId, combo);
      setRecordingId(null);
      setConflict(null);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recordingId, bindings, setBinding]);

  const overrideCount = Object.keys(overrides).length;

  return (
    <div>
      <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-brd-soft bg-panel2/40 px-4 py-2.5 text-xs">
        <span className="text-dim">
          点击任意快捷键帽即可录制新按键；按 <kbd className="rounded border border-brd bg-bg px-1 py-0.5 font-mono text-[0.625rem] text-ink">Esc</kbd> 取消录制。
        </span>
        {overrideCount > 0 && (
          <button
            type="button"
            onClick={() => {
              resetAll();
              setRecordingId(null);
              setConflict(null);
            }}
            className="btn-ghost !h-7 shrink-0 !px-2.5 text-[0.6875rem]"
          >
            <RotateCcw size={11} aria-hidden />
            全部恢复默认（{overrideCount}）
          </button>
        )}
      </div>

      {conflict && (
        <div className="mb-4 flex items-center justify-between gap-3 rounded-xl border border-warn/30 bg-warn-soft px-4 py-2.5 text-xs text-warn">
          <span>
            快捷键 <strong className="font-mono">{conflict.combo}</strong> 与「{conflict.conflictLabel}」冲突
          </span>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setBinding(conflict.targetId, conflict.combo);
                setRecordingId(null);
                setConflict(null);
              }}
              className="rounded-md bg-warn/20 px-2 py-1 text-[0.6875rem] font-medium text-warn hover:bg-warn/30"
            >
              仍要覆盖
            </button>
            <button
              type="button"
              onClick={() => setConflict(null)}
              className="rounded-md px-2 py-1 text-[0.6875rem] text-dim hover:bg-hover hover:text-ink"
            >
              取消
            </button>
          </div>
        </div>
      )}

      {SHORTCUT_GROUPS.map((group) => {
        const defs = SHORTCUT_DEFINITIONS.filter((d) => d.group === group);
        return (
          <GroupCard key={group} title={group}>
            {defs.map((def) => {
              const current = bindings[def.id];
              const isCustom = overrides[def.id] !== undefined;
              const isRecording = recordingId === def.id;
              const parts = formatShortcutParts(current);
              return (
                <SettingRow
                  key={def.id}
                  label={def.label}
                  hint={def.description}
                >
                  <div className="flex items-center gap-1.5">
                    {isCustom && !isRecording && (
                      <button
                        type="button"
                        onClick={() => resetBinding(def.id)}
                        title={`恢复默认（${def.defaultBinding}）`}
                        aria-label={`恢复 ${def.label} 默认快捷键`}
                        className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
                      >
                        <RotateCcw size={11} aria-hidden />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setConflict(null);
                        setRecordingId(isRecording ? null : def.id);
                      }}
                      className={
                        "flex h-7 min-w-[96px] items-center justify-center gap-1 rounded-lg border px-2.5 text-xs transition-colors " +
                        (isRecording
                          ? "border-accent bg-accent-soft text-accent-ink"
                          : isCustom
                            ? "border-accent/40 bg-panel2 text-ink hover:border-accent"
                            : "border-brd bg-bg/80 text-ink hover:border-brd-strong hover:bg-panel2")
                      }
                    >
                      {isRecording ? (
                        <span className="text-[0.6875rem] font-medium">请按键…</span>
                      ) : (
                        parts.map((k, idx) => (
                          <kbd
                            key={`${k}-${idx}`}
                            className="rounded border border-brd bg-panel px-1.5 py-0.5 font-mono text-[0.625rem] leading-none text-ink"
                          >
                            {k}
                          </kbd>
                        ))
                      )}
                    </button>
                  </div>
                </SettingRow>
              );
            })}
          </GroupCard>
        );
      })}
    </div>
  );
}

/** 固定宽度标签列，确保右侧所有输入框/下拉框左缘像素级对齐 */
function FormGridRow({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[84px_1fr] items-center gap-3">
      <span className="text-xs text-dim">{label}</span>
      <div className="min-w-0">{children}</div>
    </div>
  );
}

function toForm(view: AiConfigView | null): AiConfig {
  if (!view) {
    return {
      enabled: false,
      provider: "anthropic",
      base_url: "",
      model: "claude-sonnet-5-5",
      language: "auto",
    };
  }
  return {
    enabled: view.enabled,
    provider: view.provider,
    base_url: view.base_url,
    model: view.model,
    language: view.language,
  };
}
