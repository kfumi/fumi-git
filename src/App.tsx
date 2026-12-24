// 应用骨架：未开仓库 → 欢迎页；已开 → 侧栏 + 中栏工作台（右栏按需出现）
// 侧栏像素级宽度独立持久化（右栏显隐不影响其宽度）；中/右宽度由 react-resizable-panels 管理
// Panel 的 id + order 必须成对给：面板是条件渲染的（动态增删），只给 id 会被库警告
// （id 决定 autoSaveId 的持久化键，order 决定注册顺序，两者缺一都可能错位）
import { useEffect, useState } from "react";
import { X, FileDiff } from "lucide-react";
import { Panel, PanelGroup } from "react-resizable-panels";
import { listenGitCommandLog, listenRepoChanged } from "./lib/ipc";
import { useRepo } from "./stores/repo";
import { useCommandLog } from "./stores/commandLog";
import { useTheme } from "./theme";
import { useAppearance, ZOOM } from "./appearance";
import { useKeybindings } from "./stores/keybindings";
import { isEditableTarget, matchesShortcut } from "./lib/keybindings";
import { useAi } from "./stores/ai";
import { useUpdater } from "./stores/updater";
import { Sidebar } from "./components/Sidebar";
import { Toolbar } from "./components/Toolbar";
import { RepoTabBar } from "./components/RepoTabBar";
import { MainArea } from "./components/MainArea";
import { CommitDetailPanel } from "./components/StagePanel";
import { FileDiffTabs, StashDiffView, WorkDiffView } from "./components/FileDiffTabs";
import { ComparePanel } from "./components/ComparePanel";
import { CommandLogDrawer } from "./components/CommandLogDrawer";
import { HDivider, SidebarHandle, VDivider } from "./components/ResizeHandle";
import { Welcome } from "./components/Welcome";
import { ToastHost } from "./components/ToastHost";
import { DialogHost } from "./components/DialogHost";
import { SettingsDialog } from "./components/SettingsDialog";
import { ConflictDialog } from "./components/MergeView3";
import { WorktreeDialog } from "./components/WorktreeDialog";
import { CloneDialog } from "./components/CloneDialog";
import { BranchPruneDialog } from "./components/BranchPruneDialog";
import { FileBlameDialog } from "./components/FileBlameDialog";
import { FileHistoryDialog } from "./components/FileHistoryDialog";
import { InteractiveRebaseDialog } from "./components/InteractiveRebaseDialog";
import { ReflogDialog } from "./components/ReflogDialog";
import { RemoteDialog } from "./components/RemoteDialog";
import { CommandPalette } from "./components/CommandPalette";
import { UpdateNotification } from "./components/UpdateNotification";

const SIDEBAR_MIN = 140;
const SIDEBAR_MAX = 340;
const SIDEBAR_KEY = "fumigit.sidebar-width";

function loadSidebarWidth(): number {
  const w = Number(localStorage.getItem(SIDEBAR_KEY));
  return Number.isFinite(w) && w >= SIDEBAR_MIN && w <= SIDEBAR_MAX ? w : 216;
}

export default function App() {
  const meta = useRepo((s) => s.meta);
  const hydrate = useRepo((s) => s.hydrate);
  const setThemeFromConfig = useTheme((s) => s.hydrate);
  // 右栏按需出现：改动 tab 选中了工作区文件，或历史 tab 选中了提交
  const mainTab = useRepo((s) => s.mainTab);
  const workFile = useRepo((s) => s.workFile);
  const selectedId = useRepo((s) => s.selectedId);
  const stashView = useRepo((s) => s.stashView);
  const compare = useRepo((s) => s.compare);
  // 右栏按需出现：stash 条目查看、改动 tab 选中了工作区文件、或历史 tab 选中了提交
  // （冲突解决统一走放大弹窗，不再占用右栏）
  const showRight =
    stashView !== null ||
    compare !== null ||
    (mainTab === "changes" ? workFile !== null : selectedId !== null);
  const [sidebarW, setSidebarW] = useState(loadSidebarWidth);

  useEffect(() => {
    void hydrate().then(() => {
      const cfg = useRepo.getState().config;
      if (cfg) {
        setThemeFromConfig(cfg.theme);
        // 外观（字体/字号/缩放）与主题同批从后端配置恢复
        useAppearance.getState().hydrate(cfg);
      }
    });
    // AI 配置与命令日志独立于仓库：并行初始化，失败不阻塞主流程
    void useAi.getState().hydrate();
    void useCommandLog.getState().hydrate();
    void useUpdater.getState().hydrateVersion();
    // 启动 3 秒后在后台静默检查更新（不阻塞首屏，失败不打扰）
    const updateTimer = window.setTimeout(() => {
      const u = useUpdater.getState();
      if (u.autoCheck) void u.checkForUpdates({ silent: true });
    }, 3000);
    const un = listenRepoChanged((change) => void useRepo.getState().applyRepoChange(change));
    const unLog = listenGitCommandLog((entry) => useCommandLog.getState().append(entry));
    return () => {
      window.clearTimeout(updateTimer);
      void un.then((f) => f());
      void unLog.then((f) => f());
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 全局快捷键统一分发（从 useKeybindings 读取用户自定义键位）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 设置弹窗打开时若正在录制快捷键，不抢占按键
      if (useAppearance.getState().settingsOpen) return;
      const b = useKeybindings.getState().bindings;
      const hasRepo = useRepo.getState().meta !== null;

      if (matchesShortcut(e, b.commandPalette)) {
        e.preventDefault();
        useRepo.getState().toggleCommandPalette();
        return;
      }
      if (matchesShortcut(e, b.commandLog)) {
        e.preventDefault();
        useCommandLog.getState().toggle();
        return;
      }
      if (matchesShortcut(e, b.openSettings)) {
        e.preventDefault();
        useAppearance.getState().openSettings();
        return;
      }
      const zoom = useAppearance.getState();
      if (matchesShortcut(e, b.zoomIn)) {
        e.preventDefault();
        zoom.bumpZoom(1);
        return;
      }
      if (matchesShortcut(e, b.zoomOut)) {
        e.preventDefault();
        zoom.bumpZoom(-1);
        return;
      }
      if (matchesShortcut(e, b.zoomReset) && zoom.zoom !== ZOOM.default) {
        e.preventDefault();
        zoom.resetZoom();
        return;
      }

      if (!hasRepo) return;

      if (matchesShortcut(e, b.refreshRepo)) {
        e.preventDefault();
        void useRepo.getState().refresh();
        return;
      }
      if (matchesShortcut(e, b.focusSearch)) {
        e.preventDefault();
        useRepo.getState().setMainTab("history");
        const input = document.getElementById("fumigit-graph-search") as HTMLInputElement | null;
        if (input) {
          input.focus();
          input.select();
        }
        return;
      }
      if (matchesShortcut(e, b.tabChanges)) {
        e.preventDefault();
        useRepo.getState().setMainTab("changes");
        return;
      }
      if (matchesShortcut(e, b.tabHistory)) {
        e.preventDefault();
        useRepo.getState().setMainTab("history");
        return;
      }
      if (!isEditableTarget(e.target) && matchesShortcut(e, b.newBranch)) {
        e.preventDefault();
        useRepo.getState().createBranchFlow();
        return;
      }
      if (!isEditableTarget(e.target) && matchesShortcut(e, b.openReflog)) {
        e.preventDefault();
        useRepo.getState().openReflog();
        return;
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, []);

  // 全局屏蔽 WebView 原生右键菜单（返回/刷新/另存为/打印/检查对桌面客户端无意义）：
  // 冒泡阶段监听，组件自己的 onContextMenu 照常生效；
  // 仅放行输入框/文本框（保留复制/粘贴/全选）以及阅读区内已选中的文本（保留右键复制）。
  useEffect(() => {
    const onContextMenu = (e: MouseEvent) => {
      if (e.defaultPrevented) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest("input, textarea, [contenteditable='true']")) return;
      const sel = window.getSelection()?.toString().trim();
      if (sel && target?.closest(".select-text")) return;
      e.preventDefault();
    };
    window.addEventListener("contextmenu", onContextMenu);
    return () => window.removeEventListener("contextmenu", onContextMenu);
  }, []);

  if (!meta)
    return (
      <>
        <ToastHost />
        <UpdateNotification />
        <Welcome />
        <SettingsDialog />
        <CloneDialog />
        <CommandPalette />
      </>
    );
  const updateSidebarW = (w: number) => {
    const clamped = Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, w));
    setSidebarW(clamped);
    try {
      localStorage.setItem(SIDEBAR_KEY, String(clamped));
    } catch {
      // 存不进去只影响下次启动的宽度
    }
  };

  return (
    <div className="flex h-full flex-col bg-bg text-ink">
      <RepoTabBar />
      <Toolbar />
      <div className="flex min-h-0 flex-1">
        <div style={{ width: sidebarW }} className="h-full shrink-0">
          <Sidebar />
        </div>
        <SidebarHandle width={sidebarW} onWidthChange={updateSidebarW} />
        <div className="h-full min-w-0 flex-1">
          <PanelGroup direction="horizontal" autoSaveId="fumigit-main-cols">
            <Panel id="graph" order={1} defaultSize={63} minSize={30}>
              <MainArea />
            </Panel>
            {showRight && <VDivider />}
            {showRight && (
              <Panel id="right" order={2} defaultSize={37} minSize={24} maxSize={52}>
                <RightPane />
              </Panel>
            )}
          </PanelGroup>
        </div>
      </div>
      <CommandLogDrawer />
      <ToastHost />
      <UpdateNotification />
      <DialogHost />
      <SettingsDialog />
      <ConflictDialog />
      <WorktreeDialog />
      <CloneDialog />
      <BranchPruneDialog />
      <FileBlameDialog />
      <FileHistoryDialog />
      <InteractiveRebaseDialog />
      <ReflogDialog />
      <RemoteDialog />
      <CommandPalette />
    </div>
  );
}

// 右栏跟随中栏 tab 与选中状态：
// 历史 → 提交详情常驻；点击详情文件后下半展开 diff tab 区（默认不占位）
// 改动 → 无详情面板；点击工作区文件后整栏展示其 diff
// 右上角关闭按钮 = 移除触发条件（改动：收起工作文件 diff；历史：取消选中提交）
function RightPane() {
  const mainTab = useRepo((s) => s.mainTab);
  const openFiles = useRepo((s) => s.openFiles);
  const workFile = useRepo((s) => s.workFile);
  const stashView = useRepo((s) => s.stashView);
  const compare = useRepo((s) => s.compare);
  const closeRightPane = useRepo((s) => s.closeRightPane);

  let content: React.ReactNode;
  // 冲突解决统一走放大弹窗；右栏只承载 stash 查看、比较模式、工作区 diff、提交详情
  if (stashView) {
    content = <StashDiffView />;
  } else if (compare) {
    content = <ComparePanel />;
  } else if (mainTab === "changes") {
    content = workFile ? (
      <WorkDiffView />
    ) : (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-panel text-faint">
        <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2">
          <FileDiff size={19} strokeWidth={1.5} aria-hidden />
        </span>
        <span className="text-xs">点击左侧文件查看改动 diff</span>
      </div>
    );
  } else if (openFiles.length === 0) {
    content = <CommitDetailPanel />;
  } else {
    content = (
      <PanelGroup direction="vertical" autoSaveId="fumigit-right">
        <Panel id="detail" order={1} defaultSize={55} minSize={20}>
          <CommitDetailPanel />
        </Panel>
        <HDivider />
        <Panel id="filediff" order={2} defaultSize={45} minSize={20}>
          <FileDiffTabs />
        </Panel>
      </PanelGroup>
    );
  }

  return (
    <div className="pane-in relative h-full bg-panel">
      {content}
      <button
        onClick={() => closeRightPane()}
        title="关闭面板"
        aria-label="关闭面板"
        className="absolute right-2 top-2 z-20 flex h-6 w-6 items-center justify-center rounded-md border border-transparent bg-panel/85 text-faint outline-none backdrop-blur transition-colors hover:border-brd hover:bg-panel2 hover:text-ink"
      >
        <X size={13} aria-hidden />
      </button>
    </div>
  );
}
