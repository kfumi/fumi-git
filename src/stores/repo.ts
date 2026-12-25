// 主 store：仓库、提交日志、选中、详情、工作区、同步动作。
// IPC 返回视为类型化契约（见 docs/agents 域规则），本模块是前端唯一业务状态源。
import { create } from "zustand";
import { asAiError, asGitError, ipc, setActiveRepoPath } from "../lib/ipc";
import {
  aiConflictEligibility,
  batchRegions,
  mergeSuggestions,
  regionsToInput,
  suggestionCoverage,
  suggestionsToChoices,
} from "../lib/aiConflict";
import {
  buildMergedContent,
  hasConflictMarkers,
  merge3,
  type ConflictRegion,
  type MergeChoice,
  type MergedFile,
} from "../lib/merge3";
import { authorStatsOf, type AuthorStat } from "../lib/filterMenu";
import { aiErrorText, useAi } from "./ai";
import type {
  AppConfig,
  BranchSummary,
  CommitDetail,
  CommitEntry,
  CompareResult,
  ConflictSuggestion,
  ConflictVersions,
  FileEntry,
  GitError,
  GitOperation,
  LogFilter,
  LogPage,
  OpenTarget,
  RebaseTodoItem,
  RefEntry,
  RepoChange,
  RepoMeta,
  RepoStatus,
  StashEntry,
  SubmoduleEntry,
  UserIdentity,
  WorktreeEntry,
} from "../lib/types";

/** operation 文案单一来源（横幅 / 继续按钮 / toast 共用） */
export const OPERATION_LABEL: Record<GitOperation, { progress: string; cont: string }> = {
  merge: { progress: "合并进行中", cont: "继续合并" },
  "cherry-pick": { progress: "拣选（cherry-pick）进行中", cont: "继续拣选" },
  revert: { progress: "反转提交（revert）进行中", cont: "继续反转提交" },
  rebase: { progress: "变基进行中", cont: "继续变基" },
};

const PAGE = 200;

/** 图谱筛选的默认值：所有分支 / 全部时间 / 全部提交者（须在 create 之前求值） */
export const EMPTY_LOG_FILTER: LogFilter = { branch: null, since: null, author: null };

/** 写操作后抑制 watcher 事件的窗口：必须 > watcher 的 500ms 防抖，否则抑制不住那一轮 */
export const REPO_CHANGE_SUPPRESS_MS = 1200;

/** 多仓库标签页条目 */
export interface RepoTabEntry {
  path: string;
  name: string;
  branch: string;
}

/** 每个仓库标签页切换时保留的 UI 状态与数据缓存快照（支持秒切渲染 + 后台静默刷新） */
export interface RepoTabSnapshot {
  mainTab: "changes" | "history";
  filter: string;
  logFilter: LogFilter;
  selectedId: string | null;
  openFiles: string[];
  detailFile: string | null;
  workFile: string | null;
  workStaged: boolean;
  commitDraft: string;
  commitAmend: boolean;
  graphScrollTop: number;
  // ── 数据缓存（切回标签页零清屏秒切） ──
  commits: CommitEntry[];
  logDone: boolean;
  detail: CommitDetail | null;
  workDiff: string | null;
  status: RepoStatus | null;
  summary: BranchSummary | null;
  remotes: string[];
  refs: RefEntry[];
  identity: UserIdentity | null;
  authorStats: AuthorStat[];
  stashes: StashEntry[];
  worktrees: WorktreeEntry[];
  submodules: SubmoduleEntry[];
  lastWriteAt: number;
}

export interface Toast {
  id: number;
  kind: "ok" | "err" | "busy";
  text: string;
}

/**
 * 对话框动作按钮。run 的返回值约定（由 DialogHost 解释）：
 * undefined/void = 关闭；false = 保持打开（无提示）；string = 保持打开并显示错误。
 * 可为 Promise（异步校验期间按钮禁用）。
 */
export interface DialogAction {
  label: string;
  kind?: "primary" | "danger" | "ghost";
  run: (input: string, checked: boolean) => string | false | void | Promise<string | false | void>;
}

/** 通用对话框描述（ui-spec §4）：确认 / 多选去向 / 输入表单统一走这一槽位 */
export interface DialogDesc {
  title: string;
  message?: string;
  /** 受影响文件清单（脏工作树拦截） */
  files?: string[];
  /** validate 随输入即时回调（表单即时校验，US4） */
  input?: {
    initial?: string;
    placeholder?: string;
    /** 多行输入（提交信息等长文本）：渲染 textarea，Enter 不触发主动作（换行） */
    multiline?: boolean;
    validate?: (value: string) => string | null;
  };
  checkbox?: { label: string; initial?: boolean };
  /** 取消按钮标签；缺省「取消」；actions 已含取消项时传 null */
  cancelLabel?: string | null;
  actions: DialogAction[];
}

let toastSeq = 0;

/**
 * 冲突建议请求代次：换文件 / 停止 / 换仓库即递增，旧代次的响应一律丢弃。
 * 与 `logToken` 同一套思路 —— 慢响应绝不能盖掉用户已经切走的那个文件。
 */
let conflictAiSeq = 0;

interface RepoState {
  config: AppConfig | null;
  meta: RepoMeta | null;
  commits: CommitEntry[];
  logDone: boolean;
  loadingMore: boolean;
  selectedId: string | null;
  detail: CommitDetail | null;
  detailLoading: boolean;
  /** 提交详情里已打开的文件 diff tab（路径，有序）与当前激活项 */
  openFiles: string[];
  detailFile: string | null;
  /** 中栏 tab：历史（图谱）为默认主角 */
  mainTab: "changes" | "history";
  /** 改动 tab 中选中的工作区文件及其 diff（staged 区分已暂存/未暂存两个列表的同名文件） */
  workFile: string | null;
  workStaged: boolean;
  workDiff: string | null;
  workDiffLoading: boolean;
  /** 侧栏引用点击跳转：目标提交 id + 触发序号（GraphList 据此滚动置顶） */
  scrollToId: string | null;
  scrollNonce: number;
  status: RepoStatus | null;
  summary: BranchSummary | null;
  /** 仓库已配置的远程名（git remote）：多远程推送选择框与 ref 分类共用 */
  remotes: string[];
  /**
   * 全量引用（分支 / 标签 / 远程 ref）。侧栏的唯一数据源——
   * 不能从 commits 推导：那些 ref 装饰只存在于已加载的分页里，
   * tip 落在窗口外的分支/标签会整个消失。
   */
  refs: RefEntry[];
  filter: string;
  /** 图谱筛选（分支 / 提交者 / 日期）：下推 git 的那三项，与搜索框的客户端子串过滤正交 */
  logFilter: LogFilter;
  /** 仓库解析出的提交身份（user.name / user.email），供「只看我的」；未解析出为 null */
  identity: UserIdentity | null;
  /** 「最近提交者」（按已加载提交统计；提交者筛选生效时保持上一份快照） */
  authorStats: AuthorStat[];
  toasts: Toast[];
  /** 当前打开的通用对话框；null = 关闭 */
  dialog: DialogDesc | null;
  /** 当前活跃仓库是否有写操作在飞（派生自 busyRepos[meta.path]，兼容所有只订阅 writeBusy 的组件） */
  writeBusy: boolean;
  /** 按仓库路径隔离的写操作忙碌表：path → 进行中文案（仓库 A 推送/拉取时，仓库 B 不阻塞） */
  busyRepos: Record<string, string>;
  /**
   * 刷新闸门状态（单飞 + 合并）：busy 期间来的请求只登记「补跑 + 档位」，
   * 并等补跑那轮落地才 resolve（写操作后的等待语义不退化）。
   */
  refreshBusy: boolean;
  refreshDirty: boolean;
  /** 待补跑那轮的档位：全量请求会把它抬成 true，轻量请求绝不降级 */
  refreshHeavy: boolean;
  refreshWaiters: (() => void)[];
  /** 最近一次写操作（git 调用）落幕的时间戳；窗口内忽略 watcher 事件 */
  lastWriteAt: number;
  /** stash 条目列表（0 = 最新） */
  stashes: StashEntry[];
  /** git linked worktree 列表（主工作树恒在首位） */
  worktrees: WorktreeEntry[];
  /** 当前仓库的 Git 子模块列表 */
  submodules: SubmoduleEntry[];
  /** 更新子模块（不传 path 时更新全部） */
  updateSubmodule: (path?: string) => Promise<void>;
  /** 同步子模块 URL 配置 */
  syncSubmodules: (path?: string) => Promise<void>;
  /** 新建工作树对话框；null = 关闭 */
  worktreeDialog: { prefillBranch?: string } | null;
  /** 只重拉工作树列表（watcher 的 worktrees 分类单独走这条） */
  refreshWorktrees: () => Promise<void>;
  /** 切换到某个工作树：把它的目录作为当前仓库打开 */
  openWorktree: (path: string) => Promise<boolean>;
  /** 打开新建工作树对话框；prefillBranch 预填分支（从分支右键进入时用） */
  createWorktreeFlow: (prefillBranch?: string) => void;
  closeWorktreeDialog: () => void;
  /** 移除工作树：先查目标工作树是否脏，脏则弹文件清单 + 强制移除 */
  removeWorktreeFlow: (entry: WorktreeEntry) => Promise<void>;
  /** 锁定工作树（可选原因） */
  lockWorktreeFlow: (entry: WorktreeEntry) => void;
  unlockWorktree: (entry: WorktreeEntry) => Promise<void>;
  /** 新建工作树并按需切换；失败返回错误文案，成功返回 null */
  addWorktree: (target: string, branch: string, openAfter: boolean) => Promise<string | null>;
  /** 清理失效工作树条目（目录已被删除的那些） */
  pruneWorktreesFlow: () => void;
  /** 正在查看的 stash 条目及其 diff；null = 收起 */
  stashView: { index: number; patch: string | null; loading: boolean } | null;
  /** 冲突解决视图：{ 路径, 三方版本, 缓存的三方合并模型, 工作区结果原文 }；null = 收起 */
  conflictView: {
    path: string;
    versions: ConflictVersions | null;
    merged?: MergedFile | null;
    result: string | null;
    loading: boolean;
  } | null;
  /** 冲突区选区（按路径持久于会话内）：右栏 ↔ 放大弹窗切换、关了再开都不丢 */
  conflictChoices: Record<string, Record<number, MergeChoice>>;
  /** 冲突解决放大弹窗（三栏视图放不下时用） */
  conflictDialogOpen: boolean;
  /**
   * AI 冲突建议（**只进内存，不落盘**）：按路径保存模型给的取舍建议。
   * 与 `conflictChoices` 并列而不是覆盖它 —— 建议要经用户点「应用」才成为选区，
   * 丢弃建议只是把这份影子状态删掉，不需要任何 git 操作。
   */
  conflictSuggestions: Record<string, ConflictSuggestion[]>;
  /** 正在为哪个文件生成建议；null = 空闲 */
  conflictAi: {
    path: string | null;
    loading: boolean;
    /** 批量进度（单文件为 null）；失败的文件单独列出，不影响已完成的 */
    batch: { done: number; total: number } | null;
    failures: { path: string; message: string }[];
  };

  /** 右栏「比较」模式（与 HEAD 比较，工单 08）：进入后压过提交详情 / 工作区 diff */
  compare: {
    base: string;
    head: string;
    data: CompareResult | null;
    loading: boolean;
  } | null;
  /** Diff 视图偏好（持久化到 localStorage）：行内/并排、词级高亮、忽略空白 (-w) */
  diffMode: "unified" | "split";
  diffWordHighlight: boolean;
  diffIgnoreWhitespace: boolean;
  setDiffMode: (mode: "unified" | "split") => void;
  setDiffWordHighlight: (on: boolean) => void;
  setDiffIgnoreWhitespace: (on: boolean) => Promise<void>;
  /** 克隆仓库弹窗显隐 */
  cloneDialog: boolean;
  openCloneDialog: () => void;
  closeCloneDialog: () => void;
  /** 从 URL 克隆并打开仓库；失败返回错误文案，成功返回 null */
  cloneRepo: (url: string, dest: string) => Promise<string | null>;
  /** 选择本地目录并初始化为 Git 仓库（git init）后打开 */
  pickAndInitRepo: () => Promise<boolean>;
  /** 应用工作区局部 patch（Hunk / 行级暂存、取消暂存、丢弃） */
  applyWorktreePatch: (
    patch: string,
    cached: boolean,
    reverse: boolean,
    toastText?: string,
  ) => Promise<boolean>;
  /** 将忽略规则追加到 .gitignore */
  addToGitignore: (patterns: string[]) => Promise<void>;
  /** 用外部程序打开任意目录（如侧栏工作树） */
  openPathWith: (path: string, target: OpenTarget) => Promise<void>;
  /** 在系统文件管理器中定位并选中仓库内某个文件 */
  revealFile: (path: string) => Promise<void>;
  /** 用指定外部程序打开仓库内某个文件 */
  openWorktreeFileWith: (path: string, target: OpenTarget) => Promise<void>;
  /** 用系统默认编辑器打开仓库内某个文件 */
  openInEditor: (path: string) => Promise<void>;
  /** 任意两提交（或分支）比较：base..head */
  compareCommits: (base: string, head: string) => Promise<void>;
  /** 单文件历史弹窗路径（null = 关闭） */
  fileHistoryPath: string | null;
  openFileHistory: (path: string) => void;
  closeFileHistory: () => void;
  /** 单文件逐行追溯（git blame）弹窗目标（null = 关闭） */
  fileBlameTarget: { path: string; rev?: string | null } | null;
  openFileBlame: (path: string, rev?: string | null) => void;
  closeFileBlame: () => void;
  /** 废弃分支清理弹窗 */
  branchPruneOpen: boolean;
  openBranchPrune: () => void;
  closeBranchPrune: () => void;
  /** 按短哈希 / 引用直达定位到提交 */
  jumpToCommitHash: (rev: string) => Promise<void>;
  /** 交互式变基弹窗基底提交哈希（null = 关闭） */
  interactiveRebaseOnto: string | null;
  openInteractiveRebase: (onto: string) => void;
  closeInteractiveRebase: () => void;
  runInteractiveRebase: (onto: string, items: RebaseTodoItem[]) => Promise<string | null>;
  /** Reflog「后悔药」弹窗显隐 */
  reflogOpen: boolean;
  openReflog: () => void;
  closeReflog: () => void;
  /** 标签 CRUD */
  deleteTagFlow: (name: string) => void;
  deleteRemoteTagFlow: (remote: string, name: string) => void;
  pushTagFlow: (remote: string, name: string) => Promise<void>;
  pushAllTagsFlow: (remote: string) => Promise<void>;
  /** 远程 CRUD */
  remoteDialogOpen: boolean;
  openRemoteDialog: () => void;
  closeRemoteDialog: () => void;
  addRemote: (name: string, url: string) => Promise<string | null>;
  editRemoteUrlFlow: (name: string) => Promise<void>;
  renameRemoteFlow: (name: string) => void;
  removeRemoteFlow: (name: string) => void;
  /** 命令面板（Ctrl+K） */
  commandPaletteOpen: boolean;
  openCommandPalette: () => void;
  closeCommandPalette: () => void;
  toggleCommandPalette: () => void;
  /** 多仓库标签页 + 每页保留的草稿与滚动位置 */
  openTabs: RepoTabEntry[];
  tabSnapshots: Record<string, RepoTabSnapshot>;
  commitDraft: string;
  commitAmend: boolean;
  setCommitDraft: (text: string) => void;
  setCommitAmend: (on: boolean) => void;
  graphScrollTop: number;
  setGraphScrollTop: (top: number) => void;
  switchTab: (path: string) => Promise<void>;
  closeTab: (path: string) => Promise<void>;
  hydrate: () => Promise<void>;
  openRepo: (path: string) => Promise<boolean>;
  /** 弹系统目录选择器，选定即打开（欢迎页与工具栏仓库切换器共用）；取消返回 false */
  pickAndOpenRepo: () => Promise<boolean>;
  removeRecent: (path: string) => Promise<void>;
  /** 设置并持久化外部打开仓库的默认程序 */
  setDefaultOpenTarget: (target: OpenTarget) => Promise<void>;
  /** 用指定外部程序打开当前仓库目录 */
  openRepoWith: (target: OpenTarget) => Promise<void>;
  closeRepo: () => void;
  loadMore: () => Promise<void>;
  refresh: () => Promise<void>;
  /** 轻量刷新：只重拉 status / stash（工作区或索引变的 watcher 事件走这条） */
  refreshLight: () => Promise<void>;
  /** watcher 事件入口：按变更分类分流，写操作刚结束时整轮抑制 */
  applyRepoChange: (change: RepoChange) => void;
  select: (id: string | null) => Promise<void>;
  /** 打开（或激活）提交详情的一个文件 diff tab */
  openDetailFile: (path: string) => void;
  /** 关闭文件 diff tab；关闭激活项时自动激活相邻 tab */
  closeDetailFile: (path: string) => void;
  /** 选中改动 tab 的工作区文件（null = 收起 diff）；再次选中同文件则取消选中 */
  selectWorkFile: (path: string | null, staged?: boolean) => Promise<void>;
  /** 直接拉取工作区文件 diff（无 toggle 语义，refresh 复用） */
  reloadWorkDiff: (path: string, staged: boolean) => Promise<void>;
  setMainTab: (tab: "changes" | "history") => void;
  /**
   * 侧栏点击分支/标签/远程：选中其 tip 提交并让列表滚动置顶。
   * tip 尚未加载时先翻页找到它（refs 是全量的，图谱却只加载了前若干页）。
   */
  selectRefTip: (id: string) => Promise<void>;
  /** 关闭右栏面板：改动 tab 收起工作文件 diff，历史 tab 取消选中提交 */
  closeRightPane: () => void;
  stage: (paths: string[]) => Promise<void>;
  unstage: (paths: string[]) => Promise<void>;
  /** amend=true 时修正上一次提交（--amend，允许零暂存的纯信息修正） */
  commit: (message: string, amend?: boolean, noVerify?: boolean) => Promise<boolean>;
  remote: (op: "fetch" | "pull" | "pull-rebase" | "push") => Promise<void>;
  forcePushFlow: (remote?: string) => void;
  setFilter: (f: string) => void;
  /** 改一项图谱筛选（分支 / 提交者 / 日期）并重取第一页日志 */
  setLogFilter: (patch: Partial<LogFilter>) => Promise<void>;
  /** 清除全部图谱筛选，回到默认视角（所有分支 / 全部时间 / 全部提交者） */
  resetLogFilters: () => Promise<void>;
  /** 用当前筛选重取第一页日志（保留已加载深度），供筛选变更调用 */
  reloadLog: () => Promise<void>;
  pushToast: (kind: Toast["kind"], text: string) => number;
  /** 就地改写某条提示（busy → ok/err 的转场复用同一条，不打断视线） */
  updateToast: (id: number, patch: Partial<Pick<Toast, "kind" | "text">>) => void;
  dismissToast: (id: number) => void;
  /** 复制文本到剪贴板（navigator.clipboard → execCommand 兜底），成功后 toast「已复制<label>」 */
  copyText: (text: string, label: string) => Promise<void>;
  /** 复制提交的完整信息（subject + body，按需拉取详情） */
  copyCommitMessage: (commitId: string) => Promise<void>;
  /** 读取某个远程的地址并复制（成功后 toast「已复制远程地址（<名>）」） */
  copyRemoteUrl: (remote: string) => Promise<void>;
  openDialog: (desc: DialogDesc) => void;
  closeDialog: () => void;
  /** 检出到本地分支；脏工作树时先经安全拦截对话框（ui-spec §4） */
  checkout: (branch: string) => Promise<void>;
  /** 新建分支（对话框表单：名称 + 建完即检出勾选）；返回校验错误给对话框显示 */
  createBranch: (name: string, checkoutAfter: boolean, at?: string) => Promise<string | void>;
  /** 新建分支对话框入口；from 缺省基于当前 HEAD，传入 ref（提交 id / 分支名 / 远程 ref）则基于该处；
   *  suggestName 预填建议分支名（远程分支派生同名分支的场景） */
  createBranchFlow: (from?: { ref: string; label: string }, suggestName?: string) => void;
  /** 删除分支入口：先取未合入计数，按结果弹一次确认或强制删除确认 */
  deleteBranchFlow: (branch: string) => Promise<void>;
  /** 分支改名（对话框表单，预填原名） */
  renameBranchFlow: (branch: string) => void;
  /** 重置当前分支到指定提交（图谱右键入口）：先选模式，硬重置必过脏树拦截 */
  resetBranchTo: (commitId: string) => void;
  /** 当前分支名；分离 HEAD / 空仓库返回 null（无法作为 push 目标） */
  currentBranch: () => string | null;
  /** push 无上游时的建立关联弹框（选远程 → push -u） */
  /** push 无上游时的建立关联弹框（选远程 → push -u）；branch 缺省用当前分支 */
  pushUpstreamFlow: (branch?: string) => Promise<void>;
  /** 推到指定远程（不建立上游）；remote 为空则走「选远程」弹框 */
  pushToFlow: (remote?: string) => Promise<void>;
  /** 当前分支推到所有远程 */
  pushAllRemotesFlow: () => Promise<void>;
  /** 分叉拉取：把上游分支合并进当前分支（确认后由 remote('pull') 错误处理触发） */
  mergeUpstreamFlow: (refName: string) => Promise<void>;
  /** 中止进行中的合并，恢复到合并前状态 */
  abortOperation: () => Promise<void>;
  /** stash 入口：对话框附可选描述，贮藏全部改动（含未跟踪） */
  stashFlow: (paths?: string[]) => void;
  /** 选中/收起 stash 条目，右栏查看其只读 diff */
  selectStash: (index: number) => Promise<void>;
  /** 恢复 stash：pop=true 成功后移除条目（冲突时 git 自动保留），pop=false 保留副本 */
  stashRestore: (index: number, pop: boolean) => Promise<void>;
  /** 删除 stash 条目（带确认） */
  stashDropFlow: (index: number) => void;
  /** 打开/收起冲突文件的三方解决视图 */
  openConflict: (path: string) => Promise<void>;
  /** 选边解决：整个文件采用我方/对方版本（选边即标记已解决） */
  resolveTakeFlow: (path: string, ours: boolean) => Promise<void>;
  /** 标记冲突文件已解决（仍有冲突标记时先警示） */
  markResolvedFlow: (path: string) => Promise<void>;
  /** 完成进行中的操作（冲突清空后可用） */
  continueOperationFlow: () => Promise<void>;
  /** 在系统默认应用中打开文件（手动编辑冲突） */
  openConflictInEditor: (path: string) => Promise<void>;
  /** 冲突区逐块取舍：按三方合并模型重拼结果并写回工作区（不自动 add） */
  chooseConflictSide: (path: string, regionIndex: number, choice: MergeChoice) => Promise<void>;
  /**
   * 为一个冲突文件生成 AI 取舍建议。**只写内存，不碰磁盘**：
   * 建议进 `conflictSuggestions`，用户点「应用」才变成 `conflictChoices` 并落盘。
   */
  suggestConflictAi: (path: string) => Promise<void>;
  /** 为当前全部冲突文件串行生成建议；单文件失败隔离，最后汇总 */
  suggestAllConflictsAi: () => Promise<void>;
  /** 把某个文件（或全部）的 AI 建议应用为选区并写盘；不 add、不 continue */
  applyConflictSuggestions: (path: string) => Promise<void>;
  /** 丢弃某个文件（或全部）的 AI 建议（纯内存操作） */
  discardConflictSuggestions: (path?: string) => void;
  /** 停止正在进行的建议生成（单文件或批量） */
  cancelConflictAi: () => Promise<void>;
  /** 关闭冲突解决弹窗（同时清掉当前冲突视图；选区按路径保留在 conflictChoices） */
  closeConflictDialog: () => void;
  /** 拣选提交到当前分支（脏树拒绝；空提交给跳过/放弃选择） */
  cherryPickFlow: (commitId: string) => Promise<void>;
  /** 反转提交（合并提交解释性拦截；冲突进 operation=revert 流程） */
  revertFlow: (commitId: string) => Promise<void>;
  /** 把本地分支合并进当前分支（冲突进 operation=merge 流程） */
  /** 把本地分支合并进当前分支（冲突进 operation=merge 流程） */
  mergeBranchFlow: (branch: string) => Promise<void>;

  // ── 右键菜单对齐批次（工单 03–09）──
  /** 03：检出远程分支（建同名本地跟踪分支并检出；脏树走既有三选拦截） */
  checkoutRemote: (fullRef: string, branch: string) => Promise<void>;
  /** 03：把某分支推到指定远程的同名分支（不建立、不改变上游关联） */
  pushToRemote: (remote: string, branch: string) => Promise<void>;
  /** 03 / 04：抓取；带远程名只抓该远程，缺省抓全部 */
  fetchRemoteFlow: (remote?: string) => Promise<void>;
  /** 03：删除远程分支（危险项，二次确认） */
  deleteRemoteBranchFlow: (remote: string, branch: string) => Promise<void>;
  /** 04：设置上游分支（对话框输入远程分支，即时校验） */
  setUpstreamFlow: (branch: string) => void;
  /** 04：取消上游关联 */
  unsetUpstream: (branch: string) => Promise<void>;
  /** 04：推送某个本地分支（无上游时弹「建立上游关联并推送」） */
  pushBranchFlow: (branch: string) => Promise<void>;
  /** 04：抓取某个本地分支对应的远程（无上游时全量抓取） */
  fetchForBranch: (branch: string) => Promise<void>;
  /** 05：新建标签（名称 + 可选备注 → 有备注即附注标签） */
  createTagFlow: (commitId: string) => void;
  /** 06：检出该修订（分离 HEAD；脏树走既有三选拦截） */
  checkoutCommitFlow: (commitId: string) => Promise<void>;
  /** 07：把当前分支变基到 <ref>（确认 → 脏树拦截 → 冲突落既有冲突视图） */
  rebaseOntoFlow: (ref: string) => Promise<void>;
  /** 07：变基冲突时跳过本次提交（仅 rebase 进行中可用） */
  skipOperationFlow: () => Promise<void>;
  /** 08：与 HEAD 比较（右栏进入比较模式） */
  compareWithHead: (commitId: string) => Promise<void>;
  /** 08：退出比较模式 */
  closeCompare: () => void;
  /** 09：修改 HEAD 提交信息（对话框预填 + 暂存区警告） */
  amendMessageFlow: (commitId: string) => void;
  /** 撤销 HEAD 提交（确认后软重置到父提交，改动退回暂存区） */
  undoCommitFlow: (commitId: string) => void;
  /**
   * 丢弃工作区改动（US22–25，支持批量多选）：未暂存组 M/D → 从 index 恢复，
   * 'A'（未跟踪）→ 删除文件；均带不可恢复确认。
   */
  discardWorktreeFlow: (files: FileEntry[]) => void;
  /**
   * 丢弃已暂存改动（支持批量多选）：'A' → 从 index 移除并删文件，
   * M/D/R → index+工作区一起退回 HEAD（重命名连带 old_path）；带不可恢复确认。
   */
  discardStagedFlow: (files: FileEntry[]) => void;
  discardAllFlow: () => void;
}

const errText = async (e: unknown): Promise<string> => {
  const err = await asGitError(e);
  // git 自身拦截（如检出/合并时改动会被覆盖）的常见场景给可读中文（US32）
  if (/would be overwritten|local changes/i.test(err.message)) {
    return "操作失败：工作区改动会与目标冲突，请先提交或贮藏后重试";
  }
  return `操作失败：${err.message}`;
};

/**
 * 写剪贴板：优先异步 Clipboard API；WebView2 下若不可用（非安全上下文 / 无权限）
 * 回退到 execCommand。两者都失败返回 false，由调用方给错误 toast —— 不静默。
 */
async function writeClipboard(text: string): Promise<boolean> {
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // 落到下面的兜底
  }
  try {
    const el = document.createElement("textarea");
    el.value = text;
    el.setAttribute("readonly", "");
    el.style.position = "fixed";
    el.style.opacity = "0";
    document.body.appendChild(el);
    el.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(el);
    return ok;
  } catch {
    return false;
  }
}

/** 分支名客户端预检（表单即时反馈；后端仍以 check-ref-format 为准） */
const BAD_BRANCH_CHARS = new Set([" ", "~", "^", ":", "?", "*", "[", "]", "\\", "\t"]);

/** 写操作前的脏工作树预检（cherry-pick / revert 等不允许带脏树进行） */
async function ensureCleanTree(get: () => RepoState): Promise<boolean> {
  const st = await ipc.getStatus().catch(() => null);
  if (st && (st.staged.length > 0 || st.unstaged.length > 0 || st.unmerged.length > 0)) {
      get().pushToast("err", "工作区不干净：请先提交改动或贮藏后再操作");
    return false;
  }
  return true;
}

/** 当前工作区的脏文件清单（已暂存 + 未暂存）；读状态失败视为干净 */
async function dirtyFiles(): Promise<string[]> {
  const st = await ipc.getStatus().catch(() => null);
  return st ? [...st.staged, ...st.unstaged].map((f) => f.path) : [];
}

/**
 * 脏工作树三选拦截（ui-spec §4 安全模型）：干净直接执行；脏则弹「继续 / 贮藏后继续 / 取消」。
 * 检出、检出该修订、变基共用这一模型，文案与主动作的危险级别由调用方给
 * （破坏性主动作必须 `proceedKind: "danger"`，否则 Enter 会误触）。
 */
async function guardDirtyTree(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  opts: {
    title: string;
    message: string;
    files: string[];
    proceedLabel: string;
    proceedKind?: "primary" | "danger";
    stashLabel: string;
    stashMessage: string;
    proceed: () => void | Promise<unknown>;
  },
): Promise<void> {
  if (opts.files.length === 0) {
    await opts.proceed();
    return;
  }
  get().openDialog({
    title: opts.title,
    message: opts.message,
    files: opts.files,
    actions: [
      {
        label: opts.proceedLabel,
        kind: opts.proceedKind ?? "primary",
        run: () => void opts.proceed(),
      },
      {
        label: opts.stashLabel,
        kind: "ghost",
        run: () => {
          void (async () => {
            const ok = await runWrite(
              set,
              get,
              "贮藏中…",
              "改动已存入贮藏，可随时恢复",
              async () => {
                await ipc.stashPush(opts.stashMessage);
              },
              { refresh: "none" },
            );
            if (ok) await opts.proceed();
          })();
        },
      },
    ],
  });
}

export function validateBranchName(name: string): string | null {
  const n = name.trim();
  if (!n) return "分支名不能为空";
  if (
    [...n].some((ch) => BAD_BRANCH_CHARS.has(ch)) ||
    n.includes("..") ||
    /^[.\-]/.test(n) ||
    n.endsWith(".lock")
  ) {
    return "非法分支名（不能含空格 ~ ^ : ? * [ \\，不能以 . 或 - 开头）";
  }
  return null;
}

/**
 * 打「刚写完仓库」的时间戳：抑制窗口的起点是 git 操作刚落幕这一刻。
 * 只给「自己接着会 refresh()」的写路径用 —— 不自己刷新、只靠 watcher 那轮更新的路径
 * （stage / unstage）绝不能打，否则唯一的刷新会被抑制掉，面板停在上一次的状态。
 */
function markWrite(set: (partial: Partial<RepoState>) => void): void {
  set({ lastWriteAt: Date.now() });
}

interface WriteOptions {
  /** 成功后刷新方式；默认 "full"，快速局部写入可用 "light" 或由调用方自行刷新的 "none" */
  refresh?: "full" | "light" | "none";
  /** 失败时先刷新仓库状态（用于合并/变基/拣选/反转/stash 恢复等冲突分类） */
  refreshOnError?: boolean;
  /**
   * 失败时自定义 toast 处理：
   * - 返回 string：用该文案更新 busy toast 为 err
   * - 返回 null：调用方已自行处理（如 dismiss + 弹引导框），不再更新 toast
   * - 返回 undefined：回退到默认 errText(e)
   */
  onError?: (e: unknown, toastId: number) => Promise<string | null | void> | string | null | void;
}

/** 按仓库路径设置/清除写锁，并同步当前激活仓库的派生 writeBusy */
function setRepoBusy(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  repoPath: string,
  busyText: string | null,
): void {
  if (!repoPath) {
    set({ writeBusy: busyText !== null });
    return;
  }
  const nextBusy = { ...get().busyRepos };
  if (busyText === null) delete nextBusy[repoPath];
  else nextBusy[repoPath] = busyText;
  const activePath = get().meta?.path;
  set({
    busyRepos: nextBusy,
    writeBusy: !!(activePath && nextBusy[activePath]),
  });
}

function isRepoBusy(get: () => RepoState, repoPath: string): boolean {
  if (!repoPath) return get().writeBusy;
  return !!get().busyRepos[repoPath] || (get().meta?.path === repoPath && get().writeBusy);
}

/**
 * 统一 Git 写协调器（Write Coordinator）：
 * 所有会修改仓库状态的写入都经由此处，集中负责按仓库隔离的 writeBusy 串行守卫、
 * 写后 watcher 抑制戳（markWrite）、busy→ok/err toast 转场与防跨标签串台刷新。
 */
async function runWrite(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  busyText: string,
  okText: string,
  op: () => Promise<string | void>,
  opts?: WriteOptions,
): Promise<boolean> {
  const originPath = get().meta?.path ?? "";
  const originName = get().meta?.name ?? "";
  if (isRepoBusy(get, originPath)) {
    get().pushToast("err", "有操作正在进行中，请稍候");
    return false;
  }
  setRepoBusy(set, get, originPath, busyText || "操作进行中…");
  const id = busyText ? get().pushToast("busy", busyText) : null;
  const finishToast = (kind: "ok" | "err", text: string) => {
    if (!text) {
      if (id !== null) get().dismissToast(id);
      return;
    }
    if (id !== null) get().updateToast(id, { kind, text });
    else get().pushToast(kind, text);
  };
  const withRepoPrefix = (text: string) =>
    originName && text ? `[${originName}] ${text}` : text;
  const refreshMode = opts?.refresh ?? "full";
  try {
    const msg = await op();
    const stillActive = !originPath || get().meta?.path === originPath;
    if (stillActive) {
      // 抑制窗口的起点是 git 操作刚落幕这一刻（不能放 finally：那会把起点推后一个刷新时长）
      markWrite(set);
      finishToast("ok", typeof msg === "string" && msg ? msg : okText);
      if (refreshMode === "full") await get().refresh();
      else if (refreshMode === "light") await get().refreshLight();
    } else {
      // 用户已切到其他标签页：不刷当前标签，仅更新原标签快照的时间戳并带仓库名提示完成
      const snap = get().tabSnapshots[originPath];
      if (snap) {
        set({
          tabSnapshots: {
            ...get().tabSnapshots,
            [originPath]: { ...snap, lastWriteAt: Date.now() },
          },
        });
      }
      const rawOk = typeof msg === "string" && msg ? msg : okText;
      finishToast("ok", withRepoPrefix(rawOk));
    }
    return true;
  } catch (e) {
    const stillActive = !originPath || get().meta?.path === originPath;
    setRepoBusy(set, get, originPath, null); // 写操作本身已结束，允许 onError 引导后续写流（如 mergeUpstreamFlow）
    if (stillActive) {
      markWrite(set); // 失败也可能写了 .git（冲突留下的 MERGE_HEAD 等）
      if (opts?.refreshOnError) await get().refresh();
      const custom = opts?.onError ? await opts.onError(e, id ?? -1) : undefined;
      if (custom === null) return false;
      finishToast("err", typeof custom === "string" ? custom : await errText(e));
    } else {
      // 后台标签页失败：绝不在当前标签页弹出属于原仓库的交互框，仅 toast 告知
      finishToast("err", withRepoPrefix(await errText(e)));
    }
    return false;
  } finally {
    setRepoBusy(set, get, originPath, null);
  }
}

interface FormWriteOptions {
  /** 成功后、刷新前钩子（例如先关闭独立弹窗） */
  beforeRefresh?: () => void;
  /** 刷新方式；默认 "full" */
  refresh?: "full" | "light" | "none";
  /** 刷新后钩子（返回 true 表示已自行提示，跳过默认 okText toast） */
  afterRefresh?: (msg: string | void) => boolean | void | Promise<boolean | void>;
  /** 失败时直接返回 GitError.message 而不加「操作失败：」前缀 */
  rawErrorMessage?: boolean;
}

/**
 * 表单/对话框写协调器：与 runWrite 共用同一按仓库隔离的 busyRepos 锁与 markWrite 抑制语义，
 * 失败时不弹全局 toast，而是把错误文案返回给对话框内联展示；成功返回 null。
 */
async function runFormWrite(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  okText: string,
  op: () => Promise<string | void>,
  opts?: FormWriteOptions,
): Promise<string | null> {
  const originPath = get().meta?.path ?? "";
  const originName = get().meta?.name ?? "";
  if (isRepoBusy(get, originPath)) return "有操作正在进行中，请稍候";
  setRepoBusy(set, get, originPath, okText || "操作进行中…");
  const refreshMode = opts?.refresh ?? "full";
  try {
    const msg = await op();
    const stillActive = !originPath || get().meta?.path === originPath;
    if (stillActive) {
      markWrite(set);
      opts?.beforeRefresh?.();
      if (refreshMode === "full") await get().refresh();
      else if (refreshMode === "light") await get().refreshLight();
      const handled = await opts?.afterRefresh?.(msg);
      if (!handled) {
        const text = typeof msg === "string" && msg ? msg : okText;
        if (text) get().pushToast("ok", text);
      }
    } else {
      const text = typeof msg === "string" && msg ? msg : okText;
      if (text) get().pushToast("ok", originName ? `[${originName}] ${text}` : text);
    }
    return null;
  } catch (e) {
    if (!originPath || get().meta?.path === originPath) markWrite(set);
    return opts?.rawErrorMessage ? (await asGitError(e)).message : await errText(e);
  } finally {
    setRepoBusy(set, get, originPath, null);
  }
}

/**
 * 日志请求代次：换筛选 / 刷新即递增，**旧代次的响应一律丢弃**——
 * 否则慢响应会盖掉新视角的结果（筛选胶囊与列表说的不是同一件事）。
 */
let logToken = 0;

/**
 * 首页日志请求（reloadLog / refresh 共用），顺带自愈一处死结：
 * 筛中的分支被删除/改名后后端会一直报错，而「先刷新 refs 再发现分支没了」是循环依赖
 * （失败那次刷新连 refs 都不落地），图谱与侧栏会双双卡住。所以这里退回「所有分支」
 * 重试一次并提示，让上下文自己恢复。失败返回 null（已提示），调用方保留现有列表。
 */
async function fetchLogFirstPage(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  limit: number,
): Promise<LogPage | null> {
  const filter = get().logFilter;
  try {
    return await ipc.getLog(0, limit, filter);
  } catch (e) {
    if (!filter.branch) {
      get().pushToast("err", await errText(e));
      return null;
    }
    const fallback: LogFilter = { ...filter, branch: null };
    set({ logFilter: fallback });
    get().pushToast("err", `分支 ${filter.branch} 已不存在，筛选回到「所有分支」`);
    try {
      return await ipc.getLog(0, limit, fallback);
    } catch (e2) {
      get().pushToast("err", await errText(e2));
      return null;
    }
  }
}

/**
 * 右栏视图修剪：刷新落地后，选中的工作区文件 / stash 条目 / 冲突文件若已消失则收起。
 * 两档刷新共用（调用方都先 set 再调本函数，故这里一律读 state 里的最新一份）。
 */
function pruneViews(set: (partial: Partial<RepoState>) => void, get: () => RepoState): void {
  const status = get().status;
  const stashes = get().stashes;
  // 工作区选中文件可能已被提交/外部变更移走：仍在对应列表则刷新 diff，否则收起
  const wf = get().workFile;
  if (wf) {
    const inList = (list: { path: string }[]) => list.some((f) => f.path === wf);
    const still = !!status && (get().workStaged ? inList(status.staged) : inList(status.unstaged));
    if (still) void get().reloadWorkDiff(wf, get().workStaged);
    else set({ workFile: null, workDiff: null, workDiffLoading: false });
  }
  // 查看中的 stash 条目已消失（被 pop/drop）→ 收起
  const sv = get().stashView;
  if (sv && !stashes.some((s) => s.index === sv.index)) set({ stashView: null });
  // 查看中的冲突文件已被解决 → 收起
  const cv = get().conflictView;
  if (cv && !(status?.unmerged ?? []).some((f) => f.path === cv.path)) set({ conflictView: null });
  // 不再冲突的路径（已解决 / 操作结束）清掉选区，防止 rebase 后续提交同名文件误用旧选区
  const choices = get().conflictChoices;
  const stale = Object.keys(choices).filter(
    (p) => !(status?.unmerged ?? []).some((f) => f.path === p),
  );
  if (stale.length > 0) {
    const next = { ...choices };
    for (const p of stale) delete next[p];
    set({ conflictChoices: next });
  }
  // AI 建议同理：路径不再冲突（或 rebase 已推进到下一个提交）时整份丢弃，
  // 否则旧建议会在同名文件的下一个冲突场景里被误应用。
  const suggestions = get().conflictSuggestions;
  const staleSug = Object.keys(suggestions).filter(
    (p) => !(status?.unmerged ?? []).some((f) => f.path === p),
  );
  if (staleSug.length > 0) {
    const next = { ...suggestions };
    for (const p of staleSug) delete next[p];
    set({ conflictSuggestions: next });
  }
}

/**
 * 仓库会话初始态工厂：open / clone / init / close 及测试 reset 共用同一份清单，
 * 避免新增字段后 4 处复位各自漂移。
 */
export function emptyRepoSessionState() {
  return {
    commits: [] as CommitEntry[],
    logDone: false,
    loadingMore: false,
    mainTab: "changes" as "changes" | "history",
    selectedId: null as string | null,
    detail: null as CommitDetail | null,
    detailLoading: false,
    openFiles: [] as string[],
    detailFile: null as string | null,
    workFile: null as string | null,
    workStaged: false,
    workDiff: null as string | null,
    workDiffLoading: false,
    commitDraft: "",
    commitAmend: false,
    graphScrollTop: 0,
    status: null as RepoStatus | null,
    summary: null as BranchSummary | null,
    remotes: [] as string[],
    refs: [] as RefEntry[],
    filter: "",
    logFilter: { ...EMPTY_LOG_FILTER } as LogFilter,
    identity: null as UserIdentity | null,
    authorStats: [] as AuthorStat[],
    dialog: null as DialogDesc | null,
    stashes: [] as StashEntry[],
    worktrees: [] as WorktreeEntry[],
    submodules: [] as SubmoduleEntry[],
    worktreeDialog: null as { prefillBranch?: string } | null,
    stashView: null as { index: number; patch: string | null; loading: boolean } | null,
    conflictView: null as {
      path: string;
      versions: ConflictVersions | null;
      merged?: MergedFile | null;
      result: string | null;
      loading: boolean;
    } | null,
    conflictChoices: {} as Record<string, Record<number, MergeChoice>>,
    conflictSuggestions: {} as Record<string, ConflictSuggestion[]>,
    conflictAi: {
      path: null as string | null,
      loading: false,
      batch: null as { done: number; total: number } | null,
      failures: [] as { path: string; message: string }[],
    },
    conflictDialogOpen: false,
    compare: null as {
      base: string;
      head: string;
      data: CompareResult | null;
      loading: boolean;
    } | null,
    fileHistoryPath: null as string | null,
    fileBlameTarget: null as { path: string; rev?: string | null } | null,
    branchPruneOpen: false,
    interactiveRebaseOnto: null as string | null,
    reflogOpen: false,
    remoteDialogOpen: false,
    cloneDialog: false,
    commandPaletteOpen: false,
    // 换仓库即清抑制窗口：上一个仓库的写操作绝不能压掉新仓库的第一轮 watcher 刷新
    lastWriteAt: 0,
  };
}

/**
 * 冲突选区统一落盘路径（手动选边与 AI 建议应用共用）：
 * 使用缓存的 MergedFile 重拼内容，落盘前重读磁盘防覆盖外部编辑，失败时回滚选区。
 */
async function writeConflictChoices(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  path: string,
  nextChoices: Record<number, MergeChoice>,
  opts: {
    overwriteMessage: string;
    overwriteLabel: string;
    afterWrite?: () => void;
  },
): Promise<void> {
  if (get().writeBusy) {
    get().pushToast("err", "有操作正在进行中，请稍候");
    return;
  }
  const cv = get().conflictView;
  if (!cv || cv.path !== path || !cv.versions) return;
  const file = cv.merged ?? merge3(cv.versions.base, cv.versions.ours, cv.versions.theirs);
  const next = buildMergedContent(file, nextChoices);

  const commitWrite = async () => {
    const prev = get().conflictChoices[path] ?? {};
    set({ conflictChoices: { ...get().conflictChoices, [path]: nextChoices } });
    try {
      await ipc.writeWorktreeFile(path, next);
      if (get().conflictView?.path === path) {
        set({ conflictView: { ...get().conflictView!, result: next } });
      }
      opts.afterWrite?.();
    } catch (e) {
      set({ conflictChoices: { ...get().conflictChoices, [path]: prev } });
      get().pushToast("err", await errText(e));
    }
  };

  // 落盘前重读磁盘：用户在外部编辑器改过就不能静默覆盖
  let disk: string | null = null;
  try {
    disk = await ipc.readWorktreeFile(path);
  } catch {
    // 读不到不阻断：至少保证写回的内容是合法冲突态
  }
  if (disk !== null && cv.result !== null && disk !== cv.result) {
    get().openDialog({
      title: "文件已在外部修改",
      message: opts.overwriteMessage,
      actions: [
        {
          label: opts.overwriteLabel,
          kind: "danger",
          run: () => void commitWrite(),
        },
      ],
    });
    return;
  }
  await commitWrite();
}

function invalidateSessionTokens(): void {
  ++logToken;
  ++conflictAiSeq;
  useAi.getState().reset();
}

/**
 * 统一仓库会话激活（open / clone / init 共用）：
 * 负责快照上一个标签页（UI + 数据缓存）、作废旧代次请求、同步 openTabs 与当前活跃路径：
 * - 切回已有快照的标签页：立即恢复缓存数据（零清屏秒切），再后台静默刷新；
 * - 首次打开的仓库：清空会话并等待首轮刷新落地。
 */
async function activateRepoSession(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  meta: RepoMeta,
  opts?: { restoreSnapshot?: boolean },
): Promise<void> {
  const prev = get();
  const nextSnapshots = { ...prev.tabSnapshots };
  if (prev.meta && prev.meta.path !== meta.path) {
    nextSnapshots[prev.meta.path] = {
      mainTab: prev.mainTab,
      filter: prev.filter,
      logFilter: { ...prev.logFilter },
      selectedId: prev.selectedId,
      openFiles: [...prev.openFiles],
      detailFile: prev.detailFile,
      workFile: prev.workFile,
      workStaged: prev.workStaged,
      commitDraft: prev.commitDraft,
      commitAmend: prev.commitAmend,
      graphScrollTop: prev.graphScrollTop,
      commits: prev.commits,
      logDone: prev.logDone,
      detail: prev.detail,
      workDiff: prev.workDiff,
      status: prev.status,
      summary: prev.summary,
      remotes: prev.remotes,
      refs: prev.refs,
      identity: prev.identity,
      authorStats: prev.authorStats,
      stashes: prev.stashes,
      worktrees: prev.worktrees,
      submodules: prev.submodules,
      lastWriteAt: prev.lastWriteAt,
    };
  }

  invalidateSessionTokens();
  setActiveRepoPath?.(meta.path);

  const restored = opts?.restoreSnapshot ? nextSnapshots[meta.path] : undefined;
  const existingIdx = prev.openTabs.findIndex((t) => t.path === meta.path);
  const nextTabs =
    existingIdx >= 0
      ? prev.openTabs.map((t, i) =>
          i === existingIdx ? { path: meta.path, name: meta.name, branch: meta.branch } : t,
        )
      : [...prev.openTabs, { path: meta.path, name: meta.name, branch: meta.branch }];

  set({
    ...emptyRepoSessionState(),
    meta,
    openTabs: nextTabs,
    tabSnapshots: nextSnapshots,
    writeBusy: !!prev.busyRepos[meta.path],
    ...(restored
      ? {
          mainTab: restored.mainTab,
          filter: restored.filter,
          logFilter: { ...restored.logFilter },
          selectedId: restored.selectedId,
          openFiles: [...restored.openFiles],
          detailFile: restored.detailFile,
          workFile: restored.workFile,
          workStaged: restored.workStaged,
          commitDraft: restored.commitDraft,
          commitAmend: restored.commitAmend,
          graphScrollTop: restored.graphScrollTop,
          commits: restored.commits,
          logDone: restored.logDone,
          detail: restored.detail,
          workDiff: restored.workDiff,
          status: restored.status,
          summary: restored.summary,
          remotes: restored.remotes,
          refs: restored.refs,
          identity: restored.identity,
          authorStats: restored.authorStats,
          stashes: restored.stashes,
          worktrees: restored.worktrees,
          submodules: restored.submodules,
          lastWriteAt: restored.lastWriteAt,
        }
      : {}),
  });

  if (restored) {
    // 命中标签缓存：界面已瞬间切换完成，后台静默刷新最新 Git 状态与配置，不阻塞交互
    void get()
      .refresh()
      .then(() => {
        if (restored.selectedId && !restored.detail && get().meta?.path === meta.path) {
          void get().select(restored.selectedId);
        }
      });
    void ipc
      .getConfig()
      .then((cfg) => set({ config: cfg }))
      .catch(() => {});
  } else {
    await get().refresh();
    set({ config: await ipc.getConfig() });
  }
}

/** 一轮全量刷新：日志首页 + status / summary / stash / remotes / refs / identity */
async function doRefreshOnce(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
): Promise<void> {
  const { meta } = get();
  if (!meta) return;
  const targetPath = meta.path;
  try {
    const token = ++logToken;
    const [page, status, summary, stashes, remotes, refs, identity, worktrees, submodules] =
      await Promise.all([
        fetchLogFirstPage(set, get, Math.max(PAGE, get().commits.length || PAGE)),
        ipc.getStatus().catch(() => null),
        ipc.getBranchSummary().catch(() => null),
        ipc.stashList().catch(() => []),
        ipc.listRemotes().catch(() => [] as string[]),
        ipc.listRefs().catch(() => [] as RefEntry[]),
        ipc.getUserIdentity().catch(() => null),
        ipc.listWorktrees().catch(() => [] as WorktreeEntry[]),
        typeof ipc.listSubmodules === "function"
          ? ipc.listSubmodules().catch(() => [] as SubmoduleEntry[])
          : Promise.resolve([] as SubmoduleEntry[]),
      ]);
    const nextBranch = summary?.branch;
    const prevTabs = get().openTabs;
    const tabsNeedSync =
      !!nextBranch && prevTabs.some((t) => t.path === targetPath && t.branch !== nextBranch);
    const tabsPatch = tabsNeedSync
      ? {
          openTabs: prevTabs.map((t) =>
            t.path === targetPath ? { ...t, branch: nextBranch } : t,
          ),
        }
      : {};

    // 刷新在途期间用户切到了别的标签页：绝不污染当前视图，把最新数据写回原标签快照
    if (get().meta?.path !== targetPath) {
      const snap = get().tabSnapshots[targetPath];
      if (snap) {
        const logPatch = page ? logPagePatch(page, snap.logFilter, get()) : {};
        set({
          ...tabsPatch,
          tabSnapshots: {
            ...get().tabSnapshots,
            [targetPath]: {
              ...snap,
              ...logPatch,
              status,
              summary,
              stashes,
              remotes,
              refs,
              worktrees,
              submodules,
              identity: identity ?? snap.identity,
            },
          },
        });
      } else if (tabsNeedSync) {
        set(tabsPatch);
      }
      return;
    }

    set({
      // 期间又有更新的日志请求 → 这份日志页作废，但其余数据面照常落地
      ...(page && token === logToken ? logPagePatch(page, get().logFilter, get()) : {}),
      status,
      summary,
      stashes,
      remotes,
      refs,
      worktrees,
      submodules,
      ...tabsPatch,
      // 身份临时取不到时保留上一份：别把「只看我的」变成灰的
      identity: identity ?? get().identity,
      loadingMore: false,
    });
    pruneViews(set, get);
  } catch (e) {
    if (get().meta?.path === targetPath) {
      get().pushToast("err", await errText(e));
    }
  }
}

/** 一轮轻量刷新：只重拉 status / stash，不碰 log / refs / summary / remotes */
async function doRefreshLightOnce(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
): Promise<void> {
  const targetPath = get().meta?.path;
  if (!targetPath) return;
  const [status, stashes] = await Promise.all([
    ipc.getStatus().catch(() => null),
    ipc.stashList().catch(() => null),
  ]);
  if (get().meta?.path !== targetPath) {
    const snap = get().tabSnapshots[targetPath];
    if (snap) {
      set({
        tabSnapshots: {
          ...get().tabSnapshots,
          [targetPath]: {
            ...snap,
            status: status ?? snap.status,
            stashes: stashes ?? snap.stashes,
          },
        },
      });
    }
    return;
  }
  set({ status: status ?? get().status, stashes: stashes ?? get().stashes });
  pruneViews(set, get);
}

/**
 * 刷新闸门：单飞 + 合并。
 * - 已有刷新在飞 → 只登记「待补跑」与请求档位，并等补跑那轮落地才 resolve（写操作后的等待语义不退化）
 * - 补跑那轮跑**最重的那档请求**：期间来了全量请求，补跑就必须是全量，否则 log 会陈旧
 */
async function withRefreshGate(
  set: (partial: Partial<RepoState>) => void,
  get: () => RepoState,
  heavy: boolean,
  run: (heavy: boolean) => Promise<void>,
): Promise<void> {
  if (get().refreshBusy) {
    await new Promise<void>((resolve) =>
      set({
        refreshDirty: true,
        refreshHeavy: get().refreshHeavy || heavy,
        refreshWaiters: [...get().refreshWaiters, resolve],
      }),
    );
    return;
  }
  set({ refreshBusy: true, refreshDirty: false, refreshHeavy: false });
  try {
    do {
      const useHeavy = get().refreshHeavy || heavy;
      set({ refreshDirty: false, refreshHeavy: false });
      await run(useHeavy);
    } while (get().refreshDirty);
  } finally {
    set({ refreshBusy: false });
    // 以下三行之间没有 await，新调用不可能插进来
    const waiters = get().refreshWaiters;
    set({ refreshWaiters: [] });
    waiters.forEach((w) => w());
  }
}

const DIFF_PREFS_KEY = "fumigit.diff-prefs";
function loadDiffPrefs(): {
  diffMode: "unified" | "split";
  diffWordHighlight: boolean;
  diffIgnoreWhitespace: boolean;
} {
  try {
    const raw = JSON.parse(localStorage.getItem(DIFF_PREFS_KEY) ?? "{}");
    return {
      diffMode: raw?.diffMode === "split" ? "split" : "unified",
      diffWordHighlight: typeof raw?.diffWordHighlight === "boolean" ? raw.diffWordHighlight : true,
      diffIgnoreWhitespace:
        typeof raw?.diffIgnoreWhitespace === "boolean" ? raw.diffIgnoreWhitespace : false,
    };
  } catch {
    return { diffMode: "unified", diffWordHighlight: true, diffIgnoreWhitespace: false };
  }
}
function saveDiffPrefs(p: {
  diffMode: "unified" | "split";
  diffWordHighlight: boolean;
  diffIgnoreWhitespace: boolean;
}) {
  try {
    localStorage.setItem(DIFF_PREFS_KEY, JSON.stringify(p));
  } catch {
    // 忽略持久化失败
  }
}

const initialDiffPrefs = loadDiffPrefs();

export const useRepo = create<RepoState>((set, get) => ({
  config: null,
  meta: null,
  commits: [],
  logDone: false,
  loadingMore: false,
  selectedId: null,
  detail: null,
  detailLoading: false,
  openFiles: [],
  detailFile: null,
  mainTab: "changes",
  workFile: null,
  workStaged: false,
  workDiff: null,
  workDiffLoading: false,
  diffMode: initialDiffPrefs.diffMode,
  diffWordHighlight: initialDiffPrefs.diffWordHighlight,
  diffIgnoreWhitespace: initialDiffPrefs.diffIgnoreWhitespace,
  cloneDialog: false,
  fileHistoryPath: null,
  fileBlameTarget: null,
  branchPruneOpen: false,
  interactiveRebaseOnto: null,
  reflogOpen: false,
  remoteDialogOpen: false,
  commandPaletteOpen: false,
  openTabs: [],
  tabSnapshots: {},
  commitDraft: "",
  commitAmend: false,
  graphScrollTop: 0,
  scrollToId: null,
  scrollNonce: 0,
  status: null,
  summary: null,
  remotes: [],
  refs: [],
  filter: "",
  logFilter: { ...EMPTY_LOG_FILTER },
  identity: null,
  authorStats: [],
  toasts: [],
  dialog: null,
  writeBusy: false,
  busyRepos: {},
  /** 刷新闸门（单飞 + 合并）与写后抑制窗口 */
  refreshBusy: false,
  refreshDirty: false,
  refreshHeavy: false,
  refreshWaiters: [],
  lastWriteAt: 0,
  stashes: [],
  worktrees: [],
  submodules: [],
  worktreeDialog: null,
  stashView: null,
  conflictView: null,
  conflictChoices: {},
  conflictDialogOpen: false,
  conflictSuggestions: {},
  conflictAi: { path: null, loading: false, batch: null, failures: [] },
  compare: null,

  openDialog: (desc) => set({ dialog: desc }),
  closeDialog: () => set({ dialog: null }),

  checkout: async (branch) => {
    await guardDirtyTree(set, get, {
      title: `检出到 ${branch}`,
      message: "工作区有未提交改动。带着改动检出时，若与目标分支冲突，git 会拒绝且现状不变。",
      files: await dirtyFiles(),
      proceedLabel: "带着改动检出",
      stashLabel: "贮藏后检出",
      stashMessage: "检出前自动贮藏",
      proceed: () =>
        runWrite(set, get, `检出到 ${branch}…`, `已检出到 ${branch}`, async () => {
          await ipc.switchBranch(branch);
        }),
    });
  },

  createBranch: async (name, checkoutAfter, at) => {
    const trimmed = name.trim();
    if (!trimmed) return "分支名不能为空";
    const err = await runFormWrite(
      set,
      get,
      checkoutAfter ? `已创建并检出到 ${trimmed}` : `已创建分支 ${trimmed}`,
      async () => {
        await ipc.createBranch(trimmed, checkoutAfter, at);
      },
      { rawErrorMessage: true },
    );
    return err ?? undefined;
  },

  createBranchFlow: (from, suggestName) => {
    get().openDialog({
      title: "新建分支",
      message: from ? `基于${from.label}创建新分支。` : "基于当前 HEAD 创建新分支。",
      input: {
        initial: suggestName,
        placeholder: "分支名，如 feat/login",
        validate: validateBranchName,
      },
      checkbox: { label: "创建后立即检出", initial: true },
      actions: [
        {
          label: "创建",
          kind: "primary",
          run: (name, checkoutAfter) => get().createBranch(name, checkoutAfter, from?.ref),
        },
      ],
    });
  },

  deleteBranchFlow: async (branch) => {
    let unmerged = 0;
    try {
      unmerged = await ipc.branchUnmergedCount(branch);
    } catch (e) {
      get().pushToast("err", await errText(e));
      return;
    }
    // 本地分支配置了上游时，确认框里给「同时删除远程分支」勾选（默认不勾：
    // 删远程会影响其他协作者，必须显式选择）。remote/branch 按首个 `/` 切分，
    // 与侧栏远程分支的既有约定一致。
    const upstream =
      get().refs.find((r) => r.kind === "branch" && r.name === branch)?.upstream ?? null;
    const remote = upstream ? upstream.split("/")[0] : "";
    const remoteBranch = upstream ? upstream.split("/").slice(1).join("/") : "";
    const remoteCheckbox = upstream ? { label: `同时删除远程分支 ${upstream}` } : undefined;
    const removeBranch = async (force: boolean, alsoRemote: boolean) => {
      await ipc.deleteBranch(branch, force);
      if (!alsoRemote || !upstream) return;
      try {
        await ipc.deleteRemoteBranch(remote, remoteBranch);
      } catch (e) {
        // 本地已经删掉了，错误信息必须说清「部分完成」，不能只说远程失败
        const err: GitError = {
          kind: "CommandFailed",
          message: `本地分支 ${branch} 已删除，但远程分支 ${upstream} 删除失败：${(await asGitError(e)).message}`,
        };
        throw err;
      }
    };
    const okText = (alsoRemote: boolean) =>
      alsoRemote && upstream
        ? `已删除分支 ${branch} 与远程 ${upstream}`
        : `已删除分支 ${branch}`;
    const forceDelete = () => {
      get().openDialog({
        title: "确认强制删除",
        message: `将丢弃 ${branch} 上 ${unmerged} 个未合入的提交，删除后这些提交很难找回。`,
        checkbox: remoteCheckbox,
        actions: [
          {
            label: `强制删除（丢弃 ${unmerged} 个提交）`,
            kind: "danger",
            run: (_input, alsoRemote) => {
              void runWrite(set, get, `删除分支 ${branch}…`, okText(alsoRemote), () =>
                removeBranch(true, alsoRemote),
              );
            },
          },
        ],
      });
    };
    if (unmerged > 0) {
      // 未合入分支：先展示计数，再做一次强制删除确认（spec 决策 #5 双保险）
      get().openDialog({
        title: `删除分支 ${branch}`,
        message: `该分支有 ${unmerged} 个提交未合入当前分支。继续将进入强制删除确认。`,
        actions: [
          {
            label: "继续",
            // 返回 false：接下来打开的强制删除确认框不能被宿主关掉（DialogHost 只在非 false 时 onClose）
            run: () => {
              void forceDelete();
              return false;
            },
          },
        ],
      });
    } else {
      get().openDialog({
        title: `删除分支 ${branch}`,
        message:
          "该分支已全部合入当前分支。删除后分支引用不可恢复。" +
          (upstream ? `勾选同时删除时，其他协作者下次抓取会看到 ${upstream} 消失。` : ""),
        checkbox: remoteCheckbox,
        actions: [
          {
            label: "删除分支",
            kind: "danger",
            run: (_input, alsoRemote) => {
              void runWrite(set, get, `删除分支 ${branch}…`, okText(alsoRemote), () =>
                removeBranch(false, alsoRemote),
              );
            },
          },
        ],
      });
    }
  },

  renameBranchFlow: (branch) => {
    get().openDialog({
      title: "重命名分支",
      input: {
        initial: branch,
        validate: (v) => (v.trim() === branch ? null : validateBranchName(v)),
      },
      actions: [
        {
          label: "重命名",
          kind: "primary",
          run: async (name) => {
            const newName = name.trim();
            if (!newName || newName === branch) return false;
            const err = await runFormWrite(
              set,
              get,
              `已重命名分支：${branch} → ${newName}`,
              async () => {
                await ipc.renameBranch(branch, newName);
              },
              { rawErrorMessage: true },
            );
            return err ?? undefined;
          },
        },
      ],
    });
  },

  resetBranchTo: (commitId) => {
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    const short = commitId.slice(0, 7);
    const doReset = (mode: "soft" | "mixed" | "hard") => {
      void runWrite(
        set,
        get,
        `重置 ${branch} 到 ${short}…`,
        `已重置 ${branch} 到 ${short}`,
        async () => {
          await ipc.resetBranch(commitId, mode);
        },
      );
    };
    // 硬重置销毁未提交改动：脏树时先过安全拦截（与检出共用模型；主动作危险样式，避免 Enter 误触）
    const confirmHard = async () => {
      await guardDirtyTree(set, get, {
        title: "硬重置将丢弃未提交改动",
        message: "硬重置会把工作区与暂存区一起退回目标提交，下列改动将无法找回。",
        files: await dirtyFiles(),
        proceedLabel: "硬重置（丢弃改动）",
        proceedKind: "danger",
        stashLabel: "贮藏后硬重置",
        stashMessage: "硬重置前自动贮藏",
        proceed: () => doReset("hard"),
      });
    };
    get().openDialog({
      title: "重置当前分支到此提交",
      message: `分支 ${branch} 将指向 ${short}，其后的提交从分支历史移除。软重置：改动保留在暂存区；混合重置：改动保留在工作区；硬重置：改动全部丢弃（脏工作树会先拦截确认）。`,
      actions: [
        { label: "软重置", run: () => doReset("soft") },
        { label: "混合重置", run: () => doReset("mixed") },
        { label: "硬重置", kind: "danger", run: () => void confirmHard() },
      ],
    });
  },


  // ── 工单 03：远程分支 ──────────────────────────────────────────────────────

  checkoutRemote: async (fullRef, branch) => {
    await guardDirtyTree(set, get, {
      title: `检出 ${fullRef}`,
      message: `会在本地创建分支 ${branch} 并跟踪 ${fullRef}。带着改动检出时，若与目标分支冲突，git 会拒绝且现状不变。`,
      files: await dirtyFiles(),
      proceedLabel: "带着改动检出",
      stashLabel: "贮藏后检出",
      stashMessage: "检出前自动贮藏",
      proceed: () =>
        runWrite(set, get, `检出 ${fullRef}…`, `已检出 ${branch} 并跟踪 ${fullRef}`, async () => {
          await ipc.createBranch(branch, true, fullRef);
        }),
    });
  },

  pushToRemote: async (remote, branch) => {
    await runWrite(set, get, `推送 ${branch} 到 ${remote}…`, "", async () => {
      await ipc.pushTo(remote, branch);
    });
  },

  fetchRemoteFlow: async (remote) => {
    await runWrite(
      set,
      get,
      remote ? `抓取 ${remote}…` : "抓取全部远程…",
      remote ? `已抓取 ${remote}` : "抓取完成",
      async () => {
        await ipc.fetch(remote);
      },
    );
  },

  deleteRemoteBranchFlow: async (remote, branch) => {
    // 反向勾选（2026-12-01）：远程分支删掉后，本地同名分支会失去上游变成孤儿。
    // 破坏性主操作仍是「删远程」（对协作者公开且难恢复），本地删除只作默认不勾的附加项。
    // 当前检出的分支不能删；有未合入提交的本地分支也不给勾选（不静默丢弃提交）。
    const current = get().summary?.branch ?? get().meta?.branch ?? "";
    const local = get().refs.find((r) => r.kind === "branch" && r.name === branch) ?? null;
    const deletableLocal = local && branch !== current ? local : null;
    let localUnmerged = 0;
    if (deletableLocal) {
      try {
        localUnmerged = await ipc.branchUnmergedCount(branch);
      } catch {
        // 计数拿不到时按「不可删」处理：宁可少给一个选项，也不把未合入提交静默删掉
        localUnmerged = 1;
      }
    }
    const alsoLocal = Boolean(deletableLocal) && localUnmerged === 0;
    const removeBoth = async (withLocal: boolean) => {
      await ipc.deleteRemoteBranch(remote, branch);
      if (!withLocal) return;
      try {
        await ipc.deleteBranch(branch, false);
      } catch (e) {
        // 远程已经删掉了，错误信息必须说清「部分完成」，不能只说本地失败
        const err: GitError = {
          kind: "CommandFailed",
          message: `远程分支 ${remote}/${branch} 已删除，但本地分支 ${branch} 删除失败：${(await asGitError(e)).message}`,
        };
        throw err;
      }
      return `已删除远程分支 ${remote}/${branch} 与本地分支 ${branch}`;
    };
    get().openDialog({
      title: `删除远程分支 ${remote}/${branch}`,
      message:
        "远程分支会被删除，且无法从本地恢复；其他协作者下次抓取时也会看到它消失。" +
        (alsoLocal
          ? `本地同名分支 ${branch} 已全部合入，可勾选一并删除。`
          : !local
            ? ""
            : branch === current
              ? `当前检出的分支 ${branch} 不会被删除。`
              : `本地同名分支 ${branch} 有 ${localUnmerged} 个提交未合入，将保留。`),
      checkbox: alsoLocal ? { label: `同时删除本地分支 ${branch}` } : undefined,
      actions: [
        {
          label: "删除远程分支",
          kind: "danger",
          run: (_input, alsoDeleteLocal) => {
            void runWrite(
              set,
              get,
              `删除 ${remote}/${branch}…`,
              `已删除远程分支 ${remote}/${branch}`,
              () => removeBoth(alsoDeleteLocal && alsoLocal),
            );
          },
        },
      ],
    });
  },

  // ── 工单 04：上游管理 + 推送 / 抓取入口 ────────────────────────────────────

  setUpstreamFlow: (branch) => {
    const remoteRefs = get()
      .refs.filter((r) => r.kind === "remote")
      .map((r) => r.name);
    get().openDialog({
      title: `设置 ${branch} 的上游分支`,
      message:
        remoteRefs.length > 0
          ? `输入要关联的远程分支，例如 ${remoteRefs[0]}。需要更换已有上游时，先「取消上游关联」再设置。`
          : "仓库里还没有远程分支（先抓取一次），无法设置上游。",
      input: {
        placeholder: "远程分支，如 origin/main",
        validate: (v) => {
          const n = v.trim();
          if (!n) return "上游分支不能为空";
          if (!remoteRefs.includes(n)) return "必须是本仓库已有的远程分支（可先抓取一次）";
          return null;
        },
      },
      actions: [
        {
          label: "设置上游",
          kind: "primary",
          run: async (value) => {
            const upstream = value.trim();
            const err = await runFormWrite(
              set,
              get,
              `已把 ${branch} 的上游设为 ${upstream}`,
              async () => {
                await ipc.setUpstream(branch, upstream);
              },
              { rawErrorMessage: true },
            );
            return err ?? undefined;
          },
        },
      ],
    });
  },

  unsetUpstream: async (branch) => {
    await runWrite(
      set,
      get,
      `取消 ${branch} 的上游关联…`,
      `已取消 ${branch} 的上游关联`,
      async () => {
        await ipc.unsetUpstream(branch);
      },
    );
  },

  pushBranchFlow: async (branch) => {
    const upstream = get().refs.find((r) => r.kind === "branch" && r.name === branch)?.upstream;
    if (!upstream) {
      await get().pushUpstreamFlow(branch);
      return;
    }
    const remote = upstream.split("/")[0];
    await runWrite(set, get, `推送 ${branch}…`, `已推送 ${branch} 到 ${upstream}`, async () => {
      await ipc.pushTo(remote, branch);
    });
  },

  fetchForBranch: async (branch) => {
    const upstream = get().refs.find((r) => r.kind === "branch" && r.name === branch)?.upstream;
    await get().fetchRemoteFlow(upstream ? upstream.split("/")[0] : undefined);
  },

  // ── 工单 05：新建标签 ──────────────────────────────────────────────────────

  createTagFlow: (commitId) => {
    const short = commitId.slice(0, 7);
    const existing = new Set(get().refs.filter((r) => r.kind === "tag").map((r) => r.name));
    const validateTagName = (v: string): string | null => {
      const n = v.trim();
      if (!n) return "标签名不能为空";
  if (
    [...n].some((ch) => BAD_BRANCH_CHARS.has(ch)) ||
    n.includes("..") ||
    n.includes("@{") ||
    n.includes("//") ||
    n.startsWith("/") ||
    n.endsWith("/") ||
    n.endsWith(".") ||
    /^[.\-]/.test(n) ||
    n.endsWith(".lock")
  ) {
    return "非法标签名（不能含空格 ~ ^ : ? * [ \\，不能以 . 或 - 开头，不能含 // 或 @{，不能以 / 或 . 结尾）";
  }
      if (existing.has(n)) return "已存在同名标签（可在侧栏标签区看到它）";
      return null;
    };
    const create = (name: string, message?: string) => {
      void runWrite(set, get, `新建标签 ${name}…`, `已新建标签 ${name}`, async () => {
        await ipc.createTag(name, commitId, message);
      });
    };
    get().openDialog({
      title: "新建标签",
      message: `在提交 ${short} 上打标签。勾选「附加备注」会生成附注标签（发布点推荐）。`,
      input: { placeholder: "标签名，如 v1.0.0", validate: validateTagName },
      checkbox: { label: "附加备注（生成附注标签）" },
      actions: [
        {
          label: "创建",
          kind: "primary",
          run: (value, withMessage) => {
            const name = value.trim();
            if (!withMessage) {
              create(name);
              return;
            }
            get().openDialog({
              title: `标签 ${name} 的备注`,
              message: "备注会写进附注标签；留空则退化为轻量标签。",
              input: { placeholder: "备注，如「首个可用版本」" },
              actions: [
                {
                  label: "创建附注标签",
                  kind: "primary",
                  run: (msg) => create(name, msg.trim() || undefined),
                },
              ],
            });
            // 返回 false：刚打开的备注框不能被宿主关掉
            return false;
          },
        },
      ],
    });
  },

  // ── 工单 06：检出该修订（分离 HEAD） ───────────────────────────────────────

  checkoutCommitFlow: async (commitId) => {
    const short = commitId.slice(0, 7);
    await guardDirtyTree(set, get, {
      title: `检出 ${short}（分离 HEAD）`,
      message:
        "检出后 HEAD 停在这个提交上、不在任何分支（分离 HEAD）。查看与提交照常；推送等需要分支的操作要先「从此处新建分支」。",
      files: await dirtyFiles(),
      proceedLabel: "带着改动检出",
      stashLabel: "贮藏后检出",
      stashMessage: "检出前自动贮藏",
      proceed: async () => {
        const ok = await runWrite(
          set,
          get,
          `检出 ${short}…`,
          `已检出 ${short}（分离 HEAD）`,
          async () => {
            await ipc.checkoutCommit(commitId);
          },
        );
        // 失败（脏树冲突 / 写忙）时 runWrite 已经报过错，这里不能再补一句成功语义的提示
        if (ok) {
          get().pushToast("ok", "当前不在任何分支上：可用「从此处新建分支」把提交挂回分支");
        }
      },
    });
  },

  // ── 工单 07：变基 ─────────────────────────────────────────────────────────

  rebaseOntoFlow: async (ref) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    const current = get().currentBranch();
    if (!current) {
      get().pushToast("err", "分离 HEAD：请先「从此处新建分支」，再变基");
      return;
    }
    const upstream = get().summary?.upstream ?? null;
    get().openDialog({
      title: `把 ${current} 变基到 ${ref}`,
      message:
        "变基会把当前分支的本地提交重写到目标基线上（提交哈希改变）。已推送过的分支需要 force push，本应用暂不提供；工作区不干净时会先拦下来。",
      actions: [
        {
          label: "继续",
          kind: "primary",
          run: () => {
            void (async () => {
              await guardDirtyTree(set, get, {
                title: `变基 ${current} 到 ${ref}`,
                message: "变基需要干净的工作区，带着改动变基可能半途失败。",
                files: await dirtyFiles(),
                proceedLabel: "继续变基",
                stashLabel: "贮藏后变基",
                stashMessage: "变基前自动贮藏",
                proceed: async () => {
                  const headBefore = get().commits[0]?.id ?? null;
                  const done = await runWrite(
                    set,
                    get,
                    `变基 ${current} 到 ${ref}…`,
                    `已把 ${current} 变基到 ${ref}`,
                    async () => {
                      await ipc.rebase(ref);
                    },
                    { refreshOnError: true },
                  );
                  const st = get().status;
                  if (st?.operation === "rebase") {
                    get().pushToast(
                      "err",
                      `变基产生冲突：${st.unmerged.length} 个冲突文件，解决后继续、跳过本次提交或中止变基。`,
                    );
                    return;
                  }
                  // 目标已是祖先时 git 直接 exit 0（HEAD 不变）：没有历史被重写，不该提示 force push
                  const headAfter = get().commits[0]?.id ?? null;
                  const rewritten =
                    headBefore !== null && headAfter !== null && headBefore !== headAfter;
                  if (done && upstream && rewritten) {
                    get().pushToast(
                      "ok",
                      "该分支已有上游：历史被重写，推送需要 force push（本应用暂不提供）",
                    );
                  }
                },
              });
            })();
          },
        },
      ],
    });
  },

  skipOperationFlow: async () => {
    if (get().status?.operation !== "rebase") return;
    const ok = await runWrite(
      set,
      get,
      "跳过本次提交…",
      "已跳过本次提交",
      async () => {
        await ipc.continueOperation("rebase", "skip");
      },
      { refreshOnError: true },
    );
    // 失败时不要把冲突视图关掉：操作还在进行，用户得能接着处理
    if (ok || get().status?.operation !== "rebase")
      set({ conflictView: null, conflictDialogOpen: false, conflictChoices: {} });
  },

  // ── 工单 08：与 HEAD / 任意两提交比较 ─────────────────────────────────────

  compareCommits: async (base, head) => {
    set({
      mainTab: "history",
      // 清掉 stash 查看：右栏优先级里 stash 高于比较模式，留着会把比较面板整个挡住（点了像没反应）
      stashView: null,
      compare: { base, head, data: null, loading: true },
    });
    try {
      const iw = get().diffIgnoreWhitespace;
      const data = iw ? await ipc.getCompare(base, head, true) : await ipc.getCompare(base, head);
      if (get().compare?.base === base && get().compare?.head === head) {
        set({ compare: { base, head, data, loading: false } });
      }
    } catch (e) {
      if (get().compare?.base === base && get().compare?.head === head) set({ compare: null });
      get().pushToast("err", await errText(e));
    }
  },

  compareWithHead: async (commitId) => {
    await get().compareCommits("HEAD", commitId);
  },

  openFileHistory: (path) => set({ fileHistoryPath: path }),
  closeFileHistory: () => set({ fileHistoryPath: null }),
  openFileBlame: (path, rev) => set({ fileBlameTarget: { path, rev: rev ?? null } }),
  closeFileBlame: () => set({ fileBlameTarget: null }),
  openBranchPrune: () => set({ branchPruneOpen: true }),
  closeBranchPrune: () => set({ branchPruneOpen: false }),

  jumpToCommitHash: async (rev) => {
    const q = rev.trim();
    if (!q) return;
    try {
      const hash = await ipc.resolveCommitHash(q);
      await get().selectRefTip(hash);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  openInteractiveRebase: (onto) => {
    if (get().status?.operation) {
      get().pushToast("err", "当前有未完成的操作，请先继续或中止后再变基");
      return;
    }
    if (!get().currentBranch()) {
      get().pushToast("err", "分离 HEAD：请先「从此处新建分支」，再交互式变基");
      return;
    }
    set({ interactiveRebaseOnto: onto });
  },

  closeInteractiveRebase: () => set({ interactiveRebaseOnto: null }),

  runInteractiveRebase: async (onto, items) => {
    const dirty = await dirtyFiles();
    if (dirty.length > 0) {
      return `工作区有 ${dirty.length} 个未提交文件，请先提交、丢弃或贮藏后再执行交互式变基`;
    }
    return runFormWrite(
      set,
      get,
      "",
      () => ipc.interactiveRebase(onto, items),
      {
        beforeRefresh: () => set({ interactiveRebaseOnto: null }),
        afterRefresh: () => {
          const st = get().status;
          if (st?.operation === "rebase") {
            get().pushToast(
              "err",
              `交互式变基产生冲突：${st.unmerged.length} 个冲突文件，解决后继续或中止。`,
            );
            return true;
          }
          return false;
        },
      },
    );
  },

  openReflog: () => set({ reflogOpen: true }),
  closeReflog: () => set({ reflogOpen: false }),

  // ── 标签 CRUD ───────────────────────────────────────────────────────────────

  deleteTagFlow: (name) => {
    get().openDialog({
      title: `删除本地标签 ${name}`,
      message: "只删除本地标签引用，不影响已有提交，也不影响远程标签。",
      actions: [
        {
          label: "删除标签",
          kind: "danger",
          run: () => {
            void runWrite(set, get, `删除标签 ${name}…`, `已删除本地标签 ${name}`, async () => {
              await ipc.deleteTag(name);
            });
          },
        },
      ],
    });
  },

  deleteRemoteTagFlow: (remote, name) => {
    get().openDialog({
      title: `删除远程标签 ${remote}/${name}`,
      message: `将从远程 ${remote} 删除标签 ${name}，该操作对所有协作者可见。`,
      actions: [
        {
          label: "删除远程标签",
          kind: "danger",
          run: () => {
            void runWrite(
              set,
              get,
              `删除远程标签 ${name}…`,
              `已从 ${remote} 删除远程标签 ${name}`,
              async () => {
                await ipc.deleteRemoteTag(remote, name);
              },
            );
          },
        },
      ],
    });
  },

  pushTagFlow: async (remote, name) => {
    await runWrite(set, get, `推送标签 ${name} 到 ${remote}…`, `已推送标签 ${name} 到 ${remote}`, async () => {
      await ipc.pushTag(remote, name);
    });
  },

  pushAllTagsFlow: async (remote) => {
    await runWrite(set, get, `推送全部标签到 ${remote}…`, `已推送全部标签到 ${remote}`, async () => {
      await ipc.pushAllTags(remote);
    });
  },

  // ── 远程 CRUD ───────────────────────────────────────────────────────────────

  openRemoteDialog: () => set({ remoteDialogOpen: true }),
  closeRemoteDialog: () => set({ remoteDialogOpen: false }),

  addRemote: async (name, url) =>
    runFormWrite(
      set,
      get,
      `已添加远程 ${name}`,
      async () => {
        await ipc.addRemote(name, url);
      },
      { beforeRefresh: () => set({ remoteDialogOpen: false }) },
    ),

  editRemoteUrlFlow: async (name) => {
    let initial = "";
    try {
      initial = await ipc.remoteUrl(name);
    } catch {
      initial = "";
    }
    get().openDialog({
      title: `修改远程 ${name} 的地址`,
      message: "更新该远程的 fetch / push 地址（git remote set-url）。",
      input: {
        initial,
        placeholder: "https://github.com/user/repo.git",
        validate: (v) => (!v.trim() ? "远程地址不能为空" : null),
      },
      actions: [
        {
          label: "保存",
          kind: "primary",
          run: async (val) => {
            const err = await runFormWrite(set, get, `已更新远程 ${name} 的地址`, async () => {
              await ipc.setRemoteUrl(name, val.trim());
            });
            return err ?? undefined;
          },
        },
      ],
    });
  },

  renameRemoteFlow: (name) => {
    get().openDialog({
      title: `重命名远程 ${name}`,
      input: {
        initial: name,
        placeholder: "新远程名（如 upstream）",
        validate: (v) => {
          const s = v.trim();
          if (!s) return "远程名不能为空";
          if (s.startsWith("-") || /\s/.test(s)) return "远程名不能含空白或以 - 开头";
          return null;
        },
      },
      actions: [
        {
          label: "重命名",
          kind: "primary",
          run: async (val) => {
            const next = val.trim();
            if (next === name) return false;
            const err = await runFormWrite(
              set,
              get,
              `已将远程 ${name} 重命名为 ${next}`,
              async () => {
                await ipc.renameRemote(name, next);
              },
            );
            return err ?? undefined;
          },
        },
      ],
    });
  },

  removeRemoteFlow: (name) => {
    get().openDialog({
      title: `删除远程 ${name}`,
      message: `将移除本地对远程 ${name} 的配置与跟踪引用（不会影响远端服务器上的仓库）。`,
      actions: [
        {
          label: "删除远程",
          kind: "danger",
          run: () => {
            void runWrite(set, get, `删除远程 ${name}…`, `已删除远程 ${name}`, async () => {
              await ipc.removeRemote(name);
            });
          },
        },
      ],
    });
  },

  // ── 命令面板（Ctrl+K） ──────────────────────────────────────────────────────

  openCommandPalette: () => set({ commandPaletteOpen: true }),
  closeCommandPalette: () => set({ commandPaletteOpen: false }),
  toggleCommandPalette: () => set((s) => ({ commandPaletteOpen: !s.commandPaletteOpen })),

  // ── 多仓库标签页 ────────────────────────────────────────────────────────────

  setCommitDraft: (text) => set({ commitDraft: text }),
  setCommitAmend: (on) => set({ commitAmend: on }),
  setGraphScrollTop: (top) => set({ graphScrollTop: top }),

  switchTab: async (path) => {
    if (get().meta?.path === path) return;
    await get().openRepo(path);
  },

  closeTab: async (path) => {
    const { openTabs, tabSnapshots, meta } = get();
    const idx = openTabs.findIndex((t) => t.path === path);
    if (idx < 0) return;
    const nextTabs = openTabs.filter((t) => t.path !== path);
    const nextSnapshots = { ...tabSnapshots };
    delete nextSnapshots[path];
    set({ openTabs: nextTabs, tabSnapshots: nextSnapshots });
    // 释放后端会话（若该仓库仍有后台写操作在飞，它持有独立的 Arc 锁与 GitRepo，不受影响）
    void ipc.closeRepoSession?.(path)?.catch(() => {});
    if (meta?.path === path) {
      if (nextTabs.length === 0) {
        get().closeRepo();
      } else {
        const nextActive = nextTabs[Math.min(idx, nextTabs.length - 1)];
        await get().openRepo(nextActive.path);
      }
    }
  },

  closeCompare: () => set({ compare: null }),

  // ── 工单 09：修改提交信息（仅 HEAD） ───────────────────────────────────────

  amendMessageFlow: (commitId) => {
    const row = get().commits.find((c) => c.id === commitId);
    if (!row || !row.refs.includes("HEAD")) {
      get().pushToast("err", "只能修改 HEAD 提交的信息（改写更早的历史暂不支持）");
      return;
    }
    const short = commitId.slice(0, 7);
    void (async () => {
      let initial = "";
      try {
        const detail = await ipc.getCommitDetail(commitId);
        const body = detail.body.trim();
        initial = body ? `${detail.meta.subject}\n\n${body}` : detail.meta.subject;
      } catch (e) {
        get().pushToast("err", await errText(e));
        return;
      }
      const staged = get().status?.staged.length ?? 0;
      get().openDialog({
        title: `修改提交信息（${short}）`,
        message:
          staged > 0
            ? `暂存区有 ${staged} 个已暂存文件，将一并并入本次提交（commit --amend 的固有行为）。`
            : "只改写提交信息，不改动文件内容。",
        input: {
          initial,
          multiline: true,
          validate: (v) => (v.trim() ? null : "提交信息不能为空"),
        },
        actions: [
          {
            label: "保存",
            kind: "primary",
            run: (value) => {
              void runWrite(set, get, "修改提交信息…", "已修改提交信息", async () => {
                await ipc.amendMessage(value.trim());
              });
            },
          },
        ],
      });
    })();
  },

  // ── 撤销提交（IDEA 式 Undo Commit：仅 HEAD） ──────────────────────────────

  undoCommitFlow: (commitId) => {
    const row = get().commits.find((c) => c.id === commitId);
    if (!row || !row.refs.includes("HEAD")) {
      get().pushToast("err", "只能撤销 HEAD 提交（更早的提交用「将当前分支重置到此处」）");
      return;
    }
    const op = get().status?.operation;
    if (op) {
      get().pushToast("err", `${OPERATION_LABEL[op].progress}，请先完成或中止该操作`);
      return;
    }
    const short = commitId.slice(0, 7);
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    const isRoot = row.parents.length === 0;
    get().openDialog({
      title: `撤销提交 ${short}`,
      message: isRoot
        ? `这是仓库的第一个提交：撤销后 ${branch} 回到「还没有提交」的状态，本次提交的文件改动仍留在暂存区，可重新提交。`
        : `分支 ${branch} 退回上一个提交 ${row.parents[0].slice(0, 7)}，本次提交的改动原样留在暂存区，可改完重新提交。已推送的提交撤销后需要强推，会影响协作者。`,
      actions: [
        {
          label: "撤销提交",
          kind: "primary",
          run: () => {
            void runWrite(set, get, "撤销提交…", "已撤销提交", async () => {
              const msg = await ipc.undoCommit();
              return typeof msg === "string" ? msg : undefined;
            });
          },
        },
      ],
    });
  },

  // ── git linked worktree（工作树）─────────────────────────────────────────

  refreshWorktrees: async () => {
    if (!get().meta) return;
    const worktrees = await ipc.listWorktrees().catch(() => null);
    if (worktrees && get().meta) set({ worktrees });
  },

  updateSubmodule: async (path) => {
    await runWrite(
      set,
      get,
      path ? `正在更新子模块 ${path}…` : "正在更新全部子模块…",
      path ? `已更新子模块 ${path}` : "已更新全部子模块",
      () => ipc.submoduleUpdate(path ?? null, true, true),
    );
  },

  syncSubmodules: async (path) => {
    await runWrite(
      set,
      get,
      "正在同步子模块配置…",
      "已同步子模块配置",
      () => ipc.submoduleSync(path ?? null),
    );
  },

  openWorktree: async (path) => {
    const current = get().worktrees.find((w) => w.current);
    // 已经在当前工作树里：不重开（重开会清空选中与滚动位置，白折腾一次）
    if (current && current.path === path) return true;
    return get().openRepo(path);
  },

  createWorktreeFlow: (prefillBranch) => set({ worktreeDialog: { prefillBranch } }),

  closeWorktreeDialog: () => set({ worktreeDialog: null }),

  removeWorktreeFlow: async (entry) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    if (entry.current) {
      get().pushToast("err", "不能移除当前打开的工作树，先切换到别处");
      return;
    }
    if (entry.prunable !== null) {
      // 目录已经不在了，谈移除没有意义——直接给清理入口
      get().pruneWorktreesFlow();
      return;
    }
    if (entry.locked !== null) {
      get().openDialog({
        title: `移除工作树 ${entry.path}`,
        message: `该工作树已锁定${entry.locked ? `（${entry.locked}）` : ""}，需先解锁才能移除。`,
        actions: [
          {
            label: "解锁并移除",
            kind: "danger",
            run: () => {
              void (async () => {
                const ok = await runWrite(
                  set,
                  get,
                  "解锁并移除工作树…",
                  "已移除工作树",
                  async () => {
                    await ipc.worktreeUnlock(entry.path);
                    await ipc.worktreeRemove(entry.path, false);
                  },
                );
                // 目标工作树里有改动时 remove 会失败：提示走「强制移除」
                if (!ok) get().removeWorktreeFlow({ ...entry, locked: null });
              })();
            },
          },
        ],
      });
      return;
    }
    // 脏检查查的是**目标**工作树，不是当前打开的仓库
    const files = await ipc.worktreeDirtyFiles(entry.path).catch(() => [] as string[]);
    const force = files.length > 0;
    get().openDialog({
      title: `移除工作树 ${entry.path}`,
      message: force
        ? "该工作树里有未提交的改动。强制移除会连同这些改动一起删掉，且无法恢复。"
        : "移除后这个目录会被删除，工作树里检出的分支本身保留。目录中的未跟踪文件也会一并删除。",
      files: force ? files : undefined,
      actions: [
        {
          label: force ? "强制移除（丢弃改动）" : "移除工作树",
          kind: "danger",
          run: () => {
            void runWrite(set, get, "移除工作树…", "已移除工作树", async () => {
              await ipc.worktreeRemove(entry.path, force);
            });
          },
        },
      ],
    });
  },

  lockWorktreeFlow: (entry) => {
    get().openDialog({
      title: `锁定工作树 ${entry.path}`,
      message:
        "锁定的工作树不会被「清理失效条目」误删，也不能直接移除。可附一句原因（可留空）。",
      input: { placeholder: "锁定原因（可留空）" },
      actions: [
        {
          label: "锁定",
          kind: "primary",
          run: (reason) => {
            void runWrite(set, get, "锁定工作树…", "已锁定工作树", async () => {
              await ipc.worktreeLock(entry.path, reason.trim() || undefined);
            });
          },
        },
      ],
    });
  },

  unlockWorktree: async (entry) => {
    await runWrite(set, get, "解锁工作树…", "已解锁工作树", async () => {
      await ipc.worktreeUnlock(entry.path);
    });
  },

  addWorktree: async (target, branch, openAfter) => {
    const err = await runFormWrite(
      set,
      get,
      `已新建工作树 ${target}`,
      async () => {
        await ipc.worktreeAdd(target, branch);
      },
      {
        refresh: "none",
        beforeRefresh: () => set({ worktreeDialog: null }),
        afterRefresh: async () => {
          get().pushToast("ok", `已新建工作树 ${target}`);
          // 新建后先刷新列表，再按需切过去（切换会整轮刷新，顺序反了会白跑一次）
          await get().refreshWorktrees();
          if (openAfter) await get().openWorktree(target);
          return true;
        },
      },
    );
    return err;
  },

  pruneWorktreesFlow: () => {
    const stale = get().worktrees.filter((w) => w.prunable !== null);
    if (stale.length === 0) {
      get().pushToast("ok", "没有失效的工作树");
      return;
    }
    get().openDialog({
      title: "清理失效的工作树条目",
      message: "这些工作树的目录已经不在了，清理只会删掉 git 里的注册信息，不影响任何文件。",
      files: stale.map((w) => w.path),
      actions: [
        {
          label: "清理",
          kind: "primary",
          run: () => {
            void runWrite(set, get, "清理工作树…", "已清理失效条目", async () => {
              await ipc.worktreePrune();
            });
          },
        },
      ],
    });
  },

  pushToast: (kind, text) => {
    const id = ++toastSeq;
    set({ toasts: [...get().toasts, { id, kind, text }] });
    return id;
  },
  updateToast: (id, patch) =>
    set({ toasts: get().toasts.map((t) => (t.id === id ? { ...t, ...patch } : t)) }),
  dismissToast: (id) => set({ toasts: get().toasts.filter((t) => t.id !== id) }),

  copyText: async (text, label) => {
    const ok = await writeClipboard(text);
    if (ok) get().pushToast("ok", `已复制${label}`);
    else get().pushToast("err", `复制${label}失败：剪贴板不可用`);
  },

  copyCommitMessage: async (commitId) => {
    try {
      const detail = await ipc.getCommitDetail(commitId);
      await get().copyText(detail.body.trim() || detail.meta.subject, "提交信息");
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  // 纯读 + 剪贴板：不走 runWrite（不占写锁、不触发刷新）。
  // URL 只进剪贴板，不进 toast / 日志（可能内嵌凭据）。
  copyRemoteUrl: async (remote) => {
    try {
      const url = await ipc.remoteUrl(remote);
      await get().copyText(url, `远程地址（${remote}）`);
    } catch (e) {
      const err = await asGitError(e);
      get().pushToast("err", `复制远程地址失败：${err.message}`);
    }
  },

  hydrate: async () => {
    const cfg = await ipc.getConfig();
    set({ config: cfg });
    // 若从命令行或 Windows 资源管理器右键「用 FumiGit 打开」启动，自动打开目标仓库
    const launchPath = await ipc.takeInitialRepoPath().catch(() => null);
    if (launchPath) {
      await get().openRepo(launchPath);
    }
  },

  openRepo: async (path) => {
    try {
      const meta = await ipc.openRepo(path);
      await activateRepoSession(set, get, meta, { restoreSnapshot: true });
      return true;
    } catch (e) {
      get().pushToast("err", await errText(e));
      return false;
    }
  },

  pickAndOpenRepo: async () => {
    const dir = await ipc.pickDirectory();
    if (!dir) return false;
    return get().openRepo(dir);
  },

  openCloneDialog: () => set({ cloneDialog: true }),
  closeCloneDialog: () => set({ cloneDialog: false }),

  cloneRepo: async (url, dest) => {
    try {
      const meta = await ipc.cloneRepo(url, dest);
      await activateRepoSession(set, get, meta);
      get().pushToast("ok", `已克隆并打开 ${meta.name}`);
      return null;
    } catch (e) {
      return await errText(e);
    }
  },

  pickAndInitRepo: async () => {
    const dir = await ipc.pickDirectory("选择要初始化为 Git 仓库的目录");
    if (!dir) return false;
    try {
      const meta = await ipc.initRepo(dir);
      await activateRepoSession(set, get, meta);
      get().pushToast("ok", `已初始化 Git 仓库 ${meta.name}`);
      return true;
    } catch (e) {
      get().pushToast("err", await errText(e));
      return false;
    }
  },

  setDiffMode: (mode) => {
    set({ diffMode: mode });
    saveDiffPrefs({
      diffMode: mode,
      diffWordHighlight: get().diffWordHighlight,
      diffIgnoreWhitespace: get().diffIgnoreWhitespace,
    });
  },

  setDiffWordHighlight: (on) => {
    set({ diffWordHighlight: on });
    saveDiffPrefs({
      diffMode: get().diffMode,
      diffWordHighlight: on,
      diffIgnoreWhitespace: get().diffIgnoreWhitespace,
    });
  },

  setDiffIgnoreWhitespace: async (on) => {
    set({ diffIgnoreWhitespace: on });
    saveDiffPrefs({
      diffMode: get().diffMode,
      diffWordHighlight: get().diffWordHighlight,
      diffIgnoreWhitespace: on,
    });
    // 重新拉取当前正在展示的 diff（工作区 / 提交详情 / 比较）
    const { workFile, workStaged, selectedId, compare } = get();
    if (workFile) {
      void get().reloadWorkDiff(workFile, workStaged);
    }
    if (selectedId) {
      try {
        const detail = await ipc.getCommitDetail(selectedId, on);
        if (get().selectedId === selectedId) set({ detail });
      } catch {
        // 静默忽略
      }
    }
    if (compare) {
      try {
        const data = await ipc.getCompare(compare.base, compare.head, on);
        if (get().compare?.head === compare.head) {
          set({ compare: { ...compare, data, loading: false } });
        }
      } catch {
        // 静默忽略
      }
    }
  },

  applyWorktreePatch: async (patch, cached, reverse, toastText) => {
    return runWrite(
      set,
      get,
      "",
      toastText ?? "",
      async () => {
        await ipc.applyPatch(patch, cached, reverse);
        const status = await ipc.getStatus();
        set({ status });
        const { workFile, workStaged } = get();
        if (workFile) {
          const list = workStaged ? status.staged : status.unstaged;
          if (list.some((f) => f.path === workFile)) {
            await get().reloadWorkDiff(workFile, workStaged);
          } else {
            set({ workFile: null, workDiff: null, workDiffLoading: false });
          }
        }
      },
      { refresh: "none" },
    );
  },

  addToGitignore: async (patterns) => {
    await runWrite(
      set,
      get,
      "",
      patterns.length === 1
        ? `已添加到 .gitignore：${patterns[0]}`
        : `已添加 ${patterns.length} 条规则到 .gitignore`,
      async () => {
        await ipc.addToGitignore(patterns);
      },
      { refresh: "light" },
    );
  },

  openPathWith: async (path, target) => {
    try {
      await ipc.openPathWith(path, target);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  revealFile: async (path) => {
    try {
      await ipc.revealFile(path);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  openWorktreeFileWith: async (path, target) => {
    try {
      await ipc.openWorktreeFileWith(path, target);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  openInEditor: async (path) => {
    try {
      await ipc.openInEditor(path);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  removeRecent: async (path) => {
    await ipc.removeRecent(path);
    set({ config: await ipc.getConfig() });
  },

  setDefaultOpenTarget: async (target) => {
    set((s) => ({
      config: s.config ? { ...s.config, default_open_target: target } : s.config,
    }));
    try {
      await ipc.setDefaultOpenTarget(target);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  openRepoWith: async (target) => {
    try {
      await ipc.openRepoWith(target);
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  closeRepo: () => {
    const tabs = get().openTabs;
    for (const t of tabs) {
      void ipc.closeRepoSession?.(t.path)?.catch(() => {});
    }
    invalidateSessionTokens();
    setActiveRepoPath?.(null);
    set({
      ...emptyRepoSessionState(),
      meta: null,
      openTabs: [],
      tabSnapshots: {},
      writeBusy: false,
    });
  },

  loadMore: async () => {
    const { meta, commits, logDone, loadingMore, logFilter } = get();
    if (!meta || logDone || loadingMore) return;
    set({ loadingMore: true });
    // 不自增代次：分页不该把别人的请求作废，只求自己不被更晚的状态盖过
    const token = logToken;
    const len = commits.length;
    try {
      // 页大小随深度几何增长：--topo-order 每页都要全量走历史（性能 smoke 实测），
      // 固定小页会让深滚动退化成 O(页数 × 历史长度)；大页把总次数压到 ~log 级。
      const limit = Math.max(PAGE, Math.floor(len / 4));
      const page = await ipc.getLog(len, limit, logFilter);
      const now = get();
      // 期间换筛选 / 换仓库 / 列表被重取：这一页属于旧视角，丢弃（loadingMore 由新请求复位）
      if (token !== logToken || now.meta !== meta || now.commits.length !== len) return;
      const seen = new Set(commits.map((c) => c.id));
      const fresh = page.commits.filter((c) => !seen.has(c.id));
      const next = [...commits, ...fresh];
      set({
        commits: next,
        logDone: page.done,
        loadingMore: false,
        ...statsPatch(next, logFilter),
      });
    } catch (e) {
      set({ loadingMore: false });
      get().pushToast("err", await errText(e));
    }
  },

  refresh: async () =>
    withRefreshGate(set, get, true, (heavy) =>
      heavy ? doRefreshOnce(set, get) : doRefreshLightOnce(set, get),
    ),

  refreshLight: async () =>
    withRefreshGate(set, get, false, (heavy) =>
      heavy ? doRefreshOnce(set, get) : doRefreshLightOnce(set, get),
    ),

  applyRepoChange: (change) => {
    const activePath = get().meta?.path;
    // 多标签页下过滤非当前活跃仓库的滞后 watcher 事件
    if (change.repo_path && activePath && change.repo_path !== activePath) return;
    // 自己刚写完仓库：watcher 那一轮已被写操作自己的 refresh 覆盖
    if (Date.now() - get().lastWriteAt < REPO_CHANGE_SUPPRESS_MS) return;
    // 工作树注册信息变了：只重拉列表（提交历史与工作树无关，不必整轮刷新）
    if (change.worktrees) void get().refreshWorktrees();
    if (change.refs || change.head) void get().refresh();
    else if (change.index || change.worktree) void get().refreshLight();
  },

  select: async (id) => {
    // 选中另一个提交即退出比较模式（ui-spec §4 比较模式的退出条件）
    if (get().compare) set({ compare: null });
    if (id === null) {
      set({ selectedId: null, detail: null, openFiles: [], detailFile: null });
      return;
    }
    const targetPath = get().meta?.path;
    set({ selectedId: id, detailLoading: true });
    try {
      const iw = get().diffIgnoreWhitespace;
      const detail = iw ? await ipc.getCommitDetail(id, true) : await ipc.getCommitDetail(id);
      // 换提交后文件 tab 清空，点击文件才展开 diff；且校验仍在同一仓库
      if (get().meta?.path === targetPath && get().selectedId === id) {
        set({ detail, detailLoading: false, openFiles: [], detailFile: null });
      }
    } catch (e) {
      if (get().meta?.path === targetPath && get().selectedId === id) {
        set({ detail: null, detailLoading: false, openFiles: [], detailFile: null });
        get().pushToast("err", await errText(e));
      }
    }
  },

  openDetailFile: (path) => {
    const { openFiles } = get();
    set(
      openFiles.includes(path)
        ? { detailFile: path }
        : { openFiles: [...openFiles, path], detailFile: path },
    );
  },

  closeDetailFile: (path) => {
    const prev = get().openFiles;
    const openFiles = prev.filter((p) => p !== path);
    let detailFile = get().detailFile;
    if (detailFile === path) {
      const idx = prev.indexOf(path);
      detailFile = openFiles[Math.min(idx, openFiles.length - 1)] ?? null;
    }
    set({ openFiles, detailFile });
  },

  selectWorkFile: async (path, staged = false) => {
    if (path === null) {
      set({ workFile: null, workDiff: null, workDiffLoading: false });
      return;
    }
    // 同一文件再次点击 = 收起
    if (get().workFile === path && get().workStaged === staged && get().workDiff !== null) {
      set({ workFile: null, workDiff: null, workDiffLoading: false });
      return;
    }
    await get().reloadWorkDiff(path, staged);
  },

  reloadWorkDiff: async (path, staged) => {
    const targetPath = get().meta?.path;
    set({ workFile: path, workStaged: staged, workDiff: null, workDiffLoading: true });
    try {
      const iw = get().diffIgnoreWhitespace;
      const patch = iw
        ? await ipc.getWorktreeDiff(staged, path, true)
        : await ipc.getWorktreeDiff(staged, path);
      if (get().meta?.path === targetPath && get().workFile === path && get().workStaged === staged) {
        set({ workDiff: patch ?? null, workDiffLoading: false });
      }
    } catch (e) {
      if (get().meta?.path === targetPath && get().workFile === path) {
        set({ workDiffLoading: false });
        get().pushToast("err", await errText(e));
      }
    }
  },

  setMainTab: (tab) => set({ mainTab: tab, compare: null }),

  selectRefTip: async (id) => {
    // refs 是全量的，tip 可能还没被分页加载进来（图谱上根本没有这一行）。
    // 先翻页直到命中或历史见底，否则点了等于没点。
    //
    // 两个坑：loadMore 期间 loadingMore 为 true，此时再调它会直接 return（不能拿来当等待手段，
    // 会空转）；以及 --skip 偏移分页在翻页间 ref 变动时会漏提交，故以"提交数有增长"作为继续条件。
    for (let guard = 0; guard < 50; guard++) {
      for (let w = 0; get().loadingMore && w < 200; w++) {
        await new Promise((r) => setTimeout(r, 10)); // 等在飞的那次翻页落地
      }
      if (get().logDone || get().commits.some((c) => c.id === id)) break;
      const before = get().commits.length;
      await get().loadMore();
      if (get().commits.length === before) break; // 没有新提交，别空转
    }
    // 跳转目标在历史里：无论当前处于哪个 tab，先切回历史再定位
    set({ mainTab: "history", scrollToId: id, scrollNonce: get().scrollNonce + 1 });
    await get().select(id);
  },

  closeRightPane: () => {
    // 比较模式 > 冲突视图 > stash 查看 > 按 tab 语义移除触发条件
    if (get().compare) {
      set({ compare: null });
      return;
    }
    if (get().conflictView) {
      set({ conflictView: null });
      return;
    }
    if (get().stashView) {
      set({ stashView: null });
      return;
    }
    if (get().mainTab === "changes") void get().selectWorkFile(null);
    else void get().select(null);
  },

  stage: async (paths) => {
    try {
      await ipc.stage(paths);
      set({ status: await ipc.getStatus() });
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  unstage: async (paths) => {
    try {
      await ipc.unstage(paths);
      set({ status: await ipc.getStatus() });
    } catch (e) {
      get().pushToast("err", await errText(e));
    }
  },

  commit: async (message, amend, noVerify) => {
    const ok = await runWrite(
      set,
      get,
      "",
      amend ? "已修正上一次提交" : "提交完成",
      async () => {
        await ipc.commit(message, amend, noVerify);
      },
    );
    // 分离 HEAD：提交不挂在任何分支上，提示把提交挂回分支（工单 06）
    if (ok && !get().currentBranch()) {
      get().pushToast("ok", "提交未挂在任何分支上，建议「从此处新建分支」把提交挂回分支");
    }
    return ok;
  },

  remote: async (op) => {
    const busyText =
      op === "fetch"
        ? "抓取中…"
        : op === "pull"
          ? "拉取中…"
          : op === "pull-rebase"
            ? "拉取并变基中…"
            : "推送中…";
    await runWrite(
      set,
      get,
      busyText,
      "",
      () =>
        op === "fetch"
          ? ipc.fetch()
          : op === "pull"
            ? ipc.pull(false)
            : op === "pull-rebase"
              ? ipc.pull(true)
              : ipc.push(false),
      {
        refreshOnError: op === "pull-rebase",
        onError: async (e, id) => {
          const err = await asGitError(e);
          if (op === "pull-rebase") {
            const st = get().status;
            if (st?.operation === "rebase") {
              return `变基产生冲突：${st.unmerged.length} 个冲突文件，点开处理或中止变基。`;
            }
            return undefined;
          }
          // 分叉拉取 → 引导确认合并或变基；推送无上游 → 弹框建立关联；推送非快进 → 引导拉取或安全强推
          if (op === "pull" && err.kind === "NonFastForward") {
            get().dismissToast(id);
            const upstream = get().summary?.upstream;
            if (upstream) await get().mergeUpstreamFlow(upstream);
            else get().pushToast("err", await errText(e));
            return null;
          }
          if (op === "push" && err.kind === "NoUpstream") {
            get().dismissToast(id);
            await get().pushUpstreamFlow();
            return null;
          }
          if (op === "push" && err.kind === "NonFastForward") {
            get().dismissToast(id);
            const branch = get().currentBranch() ?? "";
            get().openDialog({
              title: "推送被拒（非快进）",
              message: `远程分支与本地 ${branch} 历史分叉（例如刚做过 amend / 变基，或远程有新提交）。可选择先拉取合并/变基，或在确认重写远程历史时安全强推（--force-with-lease）。`,
              actions: [
                {
                  label: "拉取并变基",
                  kind: "primary",
                  run: () => void get().remote("pull-rebase"),
                },
                {
                  label: "安全强推（--force-with-lease）",
                  kind: "danger",
                  run: () => {
                    void runWrite(set, get, "安全强推中…", "", () => ipc.push(true));
                  },
                },
              ],
            });
            return null;
          }
        },
      },
    );
  },

  forcePushFlow: (remote) => {
    const branch = get().currentBranch();
    if (!branch) {
      get().pushToast("err", "当前不在常规分支上，无法推送");
      return;
    }
    const target = remote ? `${remote}/${branch}` : (get().summary?.upstream ?? branch);
    get().openDialog({
      title: "安全强推（--force-with-lease）",
      message: `将使用本地 ${branch} 覆盖远程 ${target}。若远程自上次抓取后已有他人新提交，Git 会自动拒绝本次强推（比 --force 安全）。`,
      actions: [
        {
          label: "确认安全强推",
          kind: "danger",
          run: () => {
            void runWrite(set, get, "安全强推中…", "", () =>
              remote ? ipc.pushTo(remote, branch, true) : ipc.push(true),
            );
          },
        },
      ],
    });
  },

  /** 当前分支名；分离 HEAD / 空仓库返回 null（无法作为 push 目标） */
  currentBranch: () => {
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    return branch && !branch.startsWith("(") ? branch : null;
  },

  pushUpstreamFlow: async (target) => {
    const branch = target ?? get().currentBranch();
    if (!branch) {
      get().pushToast("err", "当前不在常规分支上，无法建立上游关联");
      return;
    }
    let remotes: string[] = [];
    try {
      remotes = await ipc.listRemotes();
    } catch (e) {
      get().pushToast("err", await errText(e));
      return;
    }
    if (remotes.length === 0) {
      get().pushToast("err", "仓库没有配置远程，请先在终端 git remote add");
      return;
    }
    get().openDialog({
      title: "推送并建立上游关联",
      message: `分支 ${branch} 还没有上游分支。选择远程后将执行 push -u 并建立关联：`,
      actions: remotes.map((r) => ({
        label: `推送到 ${r}`,
        kind: r === "origin" ? ("primary" as const) : ("ghost" as const),
        run: () => {
          void runWrite(set, get, `推送到 ${r}…`, "", async () => await ipc.pushUpstream(r, branch));
        },
      })),
    });
  },

  pushToFlow: async (remote) => {
    const branch = get().currentBranch();
    if (!branch) {
      get().pushToast("err", "当前不在常规分支上，无法推送");
      return;
    }
    let remotes = get().remotes;
    if (!remote) {
      try {
        remotes = await ipc.listRemotes();
      } catch (e) {
        get().pushToast("err", await errText(e));
        return;
      }
      if (remotes.length === 0) {
        get().pushToast("err", "仓库没有配置远程，请先在终端 git remote add");
        return;
      }
      const upstreamRemote = get().summary?.upstream?.split("/")[0];
      get().openDialog({
        title: "推送到指定远程",
        message: `把分支 ${branch} 推送到所选远程的同名分支，不改变已有的上游关联：`,
        actions: [
          ...remotes.map((r) => ({
            label: r === upstreamRemote ? `推送到 ${r}（当前上游）` : `推送到 ${r}`,
            kind: r === upstreamRemote ? ("primary" as const) : ("ghost" as const),
            run: () => void get().pushToFlow(r),
          })),
          ...(remotes.length > 1
            ? [
                {
                  label: `推送到全部远程（${remotes.join("、")}）`,
                  run: () => void get().pushAllRemotesFlow(),
                },
              ]
            : []),
        ],
      });
      return;
    }
    await runWrite(set, get, `推送到 ${remote}…`, "", async () => await ipc.pushTo(remote, branch));
  },

  pushAllRemotesFlow: async () => {
    const branch = get().currentBranch();
    if (!branch) {
      get().pushToast("err", "当前不在常规分支上，无法推送");
      return;
    }
    const remotes = get().remotes;
    if (remotes.length === 0) {
      get().pushToast("err", "仓库没有配置远程，请先在终端 git remote add");
      return;
    }
    await runWrite(
      set,
      get,
      `推送到 ${remotes.join("、")}…`,
      "",
      async () => await ipc.pushAllRemotes(branch),
    );
  },

  mergeUpstreamFlow: async (refName) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    get().openDialog({
      title: "本地与远程分叉",
      message: `无法快进。选择将 ${refName} 合并到当前分支 ${branch}，或使用拉取并变基（pull --rebase）：`,
      actions: [
        {
          label: `合并 ${refName}`,
          kind: "primary",
          run: () => {
            void runWrite(
              set,
              get,
              `合并 ${refName}…`,
              "合并完成",
              async () => {
                await ipc.mergeRef(refName);
              },
              {
                refreshOnError: true,
                onError: async (e) => {
                  const st = get().status;
                  if (st?.operation === "merge") {
                    return `合并产生冲突：${st.unmerged.length} 个冲突文件。解决后暂存提交，或中止合并。`;
                  }
                  return (await asGitError(e)).message;
                },
              },
            );
          },
        },
        {
          label: "拉取并变基（--rebase）",
          kind: "ghost",
          run: () => {
            void get().remote("pull-rebase");
          },
        },
      ],
    });
  },

  abortOperation: async () => {
    const op = get().status?.operation;
    if (!op) return;
    await runWrite(set, get, "中止操作…", "已中止操作，仓库恢复到操作前", async () => {
      await ipc.abortOperation(op);
    });
    // 操作结束：冲突视图、放大弹窗与选区一并清掉
    set({ conflictView: null, conflictDialogOpen: false, conflictChoices: {} });
  },

  stashFlow: (paths) => {
    const partial = paths && paths.length > 0;
    get().openDialog({
      title: partial ? `贮藏选中的 ${paths.length} 个文件` : "贮藏改动",
      message: partial
        ? "仅将下列文件的改动存入贮藏，其余工作区改动保持不动。"
        : "把工作区改动存入贮藏，可选择是否包含未跟踪文件。",
      files: partial ? paths : undefined,
      input: { placeholder: "描述（可选）" },
      checkbox: { label: "包含未跟踪文件（-u）", initial: true },
      actions: [
        {
          label: "贮藏",
          kind: "primary",
          run: (message, includeUntracked) => {
            void runWrite(set, get, "贮藏中…", "已存入贮藏", async () => {
              await ipc.stashPush(message.trim() || undefined, {
                includeUntracked: Boolean(includeUntracked),
                paths: partial ? paths : undefined,
              });
            });
          },
        },
      ],
    });
  },

  selectStash: async (index) => {
    const cur = get().stashView;
    if (cur?.index === index) {
      set({ stashView: null });
      return;
    }
    set({ stashView: { index, patch: null, loading: true } });
    try {
      const patch = await ipc.stashDiff(index);
      if (get().stashView?.index === index)
        set({ stashView: { index, patch, loading: false } });
    } catch (e) {
      if (get().stashView?.index === index) set({ stashView: { index, patch: null, loading: false } });
      get().pushToast("err", await errText(e));
    }
  },

  stashRestore: async (index, pop) => {
    await runWrite(
      set,
      get,
      pop ? "恢复中（弹出）…" : "恢复中（保留副本）…",
      pop ? "已恢复并移除 stash 条目" : "已恢复，stash 条目保留",
      async () => {
        await ipc.stashApply(index, pop);
      },
      {
        refreshOnError: true,
        onError: async (e) => {
          const err = await asGitError(e);
          const stillThere = get().stashes.some((s) => s.index === index);
          return err.kind === "CommandFailed" && stillThere && pop
            ? `恢复产生冲突，stash 条目已保留。${err.message}`
            : err.message;
        },
      },
    );
  },

  stashDropFlow: (index) => {
    get().openDialog({
      title: `删除 stash@{${index}}`,
      message: "删除后该存档不可恢复。",
      actions: [
        {
          label: "删除",
          kind: "danger",
          run: () => {
            void runWrite(set, get, "删除 stash 条目…", "已删除 stash 条目", async () => {
              await ipc.stashDrop(index);
            });
          },
        },
      ],
    });
  },

  // ── 丢弃工作区改动（spec US22–25；批量多选；均带不可恢复确认，US31 由 runWrite 守卫） ──

  // ── 冲突解决视图（二阶段票 02；ui-spec §4 安全模型沿用） ──

  openConflict: async (path) => {
    // 冲突解决统一用放大弹窗（右栏太窄放不下三栏视图）：点击即打开并加载三方内容
    set({
      conflictView: { path, versions: null, merged: null, result: null, loading: true },
      conflictDialogOpen: true,
    });
    try {
      const [versions, result] = await Promise.all([
        ipc.conflictVersions(path),
        ipc.readWorktreeFile(path),
      ]);
      const merged = merge3(versions.base, versions.ours, versions.theirs);
      if (get().conflictView?.path === path)
        set({ conflictView: { path, versions, merged, result, loading: false } });
    } catch (e) {
      if (get().conflictView?.path === path)
        set({ conflictView: { path, versions: null, merged: null, result: null, loading: false } });
      get().pushToast("err", await errText(e));
    }
  },

  resolveTakeFlow: async (path, ours) => {
    await runWrite(
      set,
      get,
      `采用${ours ? "我方" : "对方"}版本…`,
      `已采用${ours ? "我方" : "对方"}版本并标记已解决`,
      async () => {
        await ipc.resolveTake(path, ours);
      },
    );
    // 文件已解决 → 收起视图与放大弹窗（refresh 已修剪，这里直接关）
    if (!get().status?.unmerged.some((f) => f.path === path))
      set({ conflictView: null, conflictDialogOpen: false });
  },

  markResolvedFlow: async (path) => {
    const doResolve = () =>
      runWrite(set, get, `标记已解决 ${path}…`, `已标记 ${path} 已解决`, async () => {
        await ipc.stage([path]);
      });
    // 仍有冲突标记时先警示（可能没改完）——用与视图一致的权威解析器
    let result = get().conflictView?.path === path ? get().conflictView?.result : null;
    try {
      result = await ipc.readWorktreeFile(path);
    } catch {
      // 读不到（如已删除）不阻断标记
    }
    if (result !== null && result !== undefined && hasConflictMarkers(result)) {
      get().openDialog({
        title: "文件仍含冲突标记",
        message: `${path} 里还有 <<<<<<< 标记，直接标记已解决会把冲突标记提交进版本库。确定要继续吗？`,
        actions: [
          { label: "仍要标记已解决", kind: "danger", run: () => void doResolve() },
        ],
      });
      return;
    }
    await doResolve();
    if (!get().status?.unmerged.some((f) => f.path === path))
      set({ conflictView: null, conflictDialogOpen: false });
  },

  continueOperationFlow: async () => {
    const op = get().status?.operation;
    if (!op) return;
    if ((get().status?.unmerged.length ?? 0) > 0) {
      get().pushToast("err", "还有冲突文件未解决，无法继续");
      return;
    }
    const label = OPERATION_LABEL[op].cont;
    const ok = await runWrite(set, get, `${label}…`, `${label}完成`, async () => {
      await ipc.continueOperation(op);
    });
    // 失败时保持视图：操作还在进行，用户得能接着处理
    if (ok) set({ conflictView: null, conflictDialogOpen: false, conflictChoices: {} });
  },

  openConflictInEditor: async (path) => get().openInEditor(path),

  chooseConflictSide: async (path, regionIndex, choice) => {
    const cv = get().conflictView;
    if (!cv || cv.path !== path || !cv.versions) return;
    const prev = get().conflictChoices[path] ?? {};
    const nextChoices = { ...prev, [regionIndex]: choice };
    await writeConflictChoices(set, get, path, nextChoices, {
      overwriteMessage:
        `${path} 的内容与打开时不一致（可能你在编辑器里改过）。` +
        "继续选择会用当前选区重拼并覆盖这些改动。",
      overwriteLabel: "覆盖并写入",
    });
  },

  closeConflictDialog: () => set({ conflictDialogOpen: false, conflictView: null }),

  // ── AI 冲突建议（建议只进内存，应用才写盘） ──

  suggestConflictAi: async (path) => {
    const cv = get().conflictView;
    if (!cv || cv.path !== path || !cv.versions) return;
    const file = cv.merged ?? merge3(cv.versions.base, cv.versions.ours, cv.versions.theirs);
    const eligible = aiConflictEligibility(file);
    if (!eligible.ok) {
      get().pushToast("err", eligible.reason);
      return;
    }
    // 冲突区划分以当前三方版本为准；磁盘现状的校验放在「应用」那一步
    // （生成阶段不写盘，所以读不读磁盘都不影响正确性，只影响是否多一次 IO）。
    const requestId = ++conflictAiSeq;
    set({ conflictAi: { path, loading: true, batch: null, failures: [] } });
    try {
      const regions = regionsToInput(file);
      const batches = batchRegions(regions);
      const collected: ConflictSuggestion[][] = [];
      for (const batch of batches) {
        // 用户中途点了「停止」或切了文件：剩余批次不再发
        if (get().conflictAi.path !== path || conflictAiSeq !== requestId) return;
        const got = await ipc.suggestConflictResolutions(requestId, path, batch);
        collected.push(got);
      }
      if (conflictAiSeq !== requestId) return;
      const merged = mergeSuggestions(collected);
      set({
        conflictSuggestions: { ...get().conflictSuggestions, [path]: merged },
        conflictAi: { path: null, loading: false, batch: null, failures: [] },
      });
      const cov = suggestionCoverage(
        merged,
        file.regions.filter((r): r is ConflictRegion => r.kind === "conflict"),
      );
      if (cov.missing.length > 0) {
        get().pushToast(
          "ok",
          `已生成 ${cov.covered} 条建议，${cov.missing.length} 个区未覆盖，需手动裁决`,
        );
      } else {
        get().pushToast("ok", `已生成 ${cov.covered} 条冲突建议，确认后点「应用」`);
      }
    } catch (e) {
      if (conflictAiSeq !== requestId) return;
      set({ conflictAi: { path: null, loading: false, batch: null, failures: [] } });
      get().pushToast("err", aiErrorText(await asAiError(e)));
    }
  },

  suggestAllConflictsAi: async () => {
    const unmerged = get().status?.unmerged ?? [];
    if (unmerged.length === 0) return;
    const requestId = ++conflictAiSeq;
    const failures: { path: string; message: string }[] = [];
    const collected: Record<string, ConflictSuggestion[]> = { ...get().conflictSuggestions };
    let done = 0;
    set({
      conflictAi: { path: null, loading: true, batch: { done: 0, total: unmerged.length }, failures: [] },
    });
    // 串行而不是并发：模型服务通常有并发上限，且用户要能看清「正在处理第几个」
    for (const f of unmerged) {
      if (conflictAiSeq !== requestId) return;
      set({ conflictAi: { path: f.path, loading: true, batch: { done, total: unmerged.length }, failures } });
      try {
        const versions = await ipc.conflictVersions(f.path);
        const file = merge3(versions.base, versions.ours, versions.theirs);
        const eligible = aiConflictEligibility(file);
        if (!eligible.ok) {
          failures.push({ path: f.path, message: eligible.reason });
        } else {
          const batches = batchRegions(regionsToInput(file));
          const got: ConflictSuggestion[][] = [];
          for (const batch of batches) {
            if (conflictAiSeq !== requestId) return;
            got.push(await ipc.suggestConflictResolutions(requestId, f.path, batch));
          }
          collected[f.path] = mergeSuggestions(got);
        }
      } catch (e) {
        // 单文件失败隔离：已完成的建议照常保留，用户仍可逐个应用
        if (conflictAiSeq !== requestId) return;
        failures.push({ path: f.path, message: aiErrorText(await asAiError(e)) });
      }
      done++;
    }
    if (conflictAiSeq !== requestId) return;
    set({
      conflictSuggestions: collected,
      conflictAi: { path: null, loading: false, batch: null, failures },
    });
    const ok = Object.keys(collected).length;
    if (failures.length === 0) {
      get().pushToast("ok", `已为 ${ok} 个冲突文件生成建议，确认后点「应用」`);
    } else {
      get().pushToast(
        "err",
        `${ok} 个文件已生成建议，${failures.length} 个失败（详情见冲突弹窗）`,
      );
    }
  },

  applyConflictSuggestions: async (path) => {
    const suggestions = get().conflictSuggestions[path];
    if (!suggestions || suggestions.length === 0) return;
    const cv = get().conflictView;
    if (!cv || cv.path !== path || !cv.versions) return;

    const file = cv.merged ?? merge3(cv.versions.base, cv.versions.ours, cv.versions.theirs);
    const conflicts = file.regions.filter((r): r is ConflictRegion => r.kind === "conflict");
    const nextChoices = {
      ...(get().conflictChoices[path] ?? {}),
      ...suggestionsToChoices(suggestions, conflicts.map((r) => r.index)),
    };
    await writeConflictChoices(set, get, path, nextChoices, {
      overwriteMessage:
        `${path} 的内容与打开时不一致（可能你在编辑器里改过）。` +
        "继续应用会用 AI 建议覆盖这些改动，冲突标记以外的内容也会被重写。",
      overwriteLabel: "覆盖并应用",
      afterWrite: () => {
        // 应用后建议即失效：再点一次不该重复写同一份内容
        const rest = { ...get().conflictSuggestions };
        delete rest[path];
        set({ conflictSuggestions: rest });
        get().pushToast("ok", `已应用 AI 建议（未自动标记已解决）`);
      },
    });
  },

  discardConflictSuggestions: (path) => {
    if (path === undefined) {
      set({ conflictSuggestions: {} });
      return;
    }
    const next = { ...get().conflictSuggestions };
    delete next[path];
    set({ conflictSuggestions: next });
  },

  cancelConflictAi: async () => {
    const { loading } = get().conflictAi;
    if (!loading) return;
    // 在途请求的 requestId 就是当前代次；推进代次让它的迟到结果一律丢弃
    const stale = conflictAiSeq;
    conflictAiSeq++;
    set({ conflictAi: { path: null, loading: false, batch: null, failures: [] } });
    try {
      await ipc.cancelAiGeneration(stale);
    } catch {
      // 取消失败不阻塞 UI：结果本来就会被代次挡掉
    }
  },

  cherryPickFlow: async (commitId) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    if (!(await ensureCleanTree(get))) return;
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    get().openDialog({
      title: "拣选此提交",
      message: `把 ${commitId.slice(0, 7)} 的改动拣选到当前分支 ${branch}（git cherry-pick）。`,
      actions: [
        {
          label: "拣选",
          kind: "primary",
          run: () => {
            void (async () => {
              await runWrite(
                set,
                get,
                "拣选提交…",
                "已拣选该提交",
                async () => {
                  await ipc.cherryPick(commitId);
                },
                { refreshOnError: true },
              );
              // 失败语义按仓库状态分类（不匹配 stderr 文案，locale 无关）：
              // 停在 cherry-pick 且无未合入文件 = 空提交；有未合入文件 = 冲突（横幅已接管）
              const st = get().status;
              if (st?.operation === "cherry-pick" && st.unmerged.length === 0) {
                get().openDialog({
                  title: "空提交",
                  message: "该提交的改动已经包含在当前分支里，应用它不会产生任何变化。",
                  actions: [
                    {
                      label: "跳过并继续",
                      run: () => {
                        void runWrite(set, get, "跳过空提交…", "已跳过空提交", async () => {
                          await ipc.cherryPickSkip();
                        });
                      },
                    },
                    {
                      label: "仍然提交（空提交）",
                      run: () => {
                        void runWrite(set, get, "提交空提交…", "已保留空提交", async () => {
                          await ipc.cherryPickKeep();
                        });
                      },
                    },
                    {
                      label: "放弃本次拣选",
                      kind: "danger",
                      run: () => {
                        void runWrite(set, get, "放弃拣选…", "已放弃本次拣选", async () => {
                          await ipc.abortOperation("cherry-pick");
                        });
                      },
                    },
                  ],
                });
              }
            })();
          },
        },
      ],
    });
  },

  revertFlow: async (commitId) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    // 合并提交需要 -m 主线，本版不支持（spec 决策）
    const commit = get().commits.find((c) => c.id === commitId);
    if (commit && commit.parents.length > 1) {
      get().openDialog({
        title: "合并提交无法反转",
        message:
          "这是合并提交：反转它需要指定保留哪条主线（git revert -m），暂不支持。可以先反转其单个父提交序列，或在终端处理。",
        actions: [],
      });
      return;
    }
    if (!(await ensureCleanTree(get))) return;
    const branch = get().summary?.branch ?? get().meta?.branch ?? "";
    get().openDialog({
      title: "反转此提交",
      message: `生成一个反向提交撤销 ${commitId.slice(0, 7)} 的改动，落在分支 ${branch} 上（git revert，不改写历史）。`,
      actions: [
        {
          label: "反转",
          kind: "primary",
          run: () => {
            void runWrite(
              set,
              get,
              "反转提交…",
              "已反转该提交",
              async () => {
                await ipc.revertCommit(commitId);
              },
              {
                refreshOnError: true,
                onError: () => {
                  const st = get().status;
                  if (st?.operation === "revert") {
                    return `反转提交产生冲突：${st.unmerged.length} 个冲突文件，点开冲突文件处理或中止。`;
                  }
                },
              },
            );
          },
        },
      ],
    });
  },

  mergeBranchFlow: async (branch) => {
    if (get().writeBusy) {
      get().pushToast("err", "有操作正在进行中，请稍候");
      return;
    }
    const current = get().summary?.branch ?? get().meta?.branch ?? "";
    if (!current || branch === current) return;
    const runMerge = (mode: "default" | "no-ff" | "squash") => {
      const okMsg =
        mode === "squash"
          ? `已压缩合并 ${branch} 到暂存区，请填写提交信息完成提交`
          : `已合并 ${branch} 到 ${current}`;
      void runWrite(
        set,
        get,
        `合并 ${branch}…`,
        okMsg,
        async () => {
          if (mode === "default") await ipc.mergeRef(branch);
          else await ipc.mergeRef(branch, mode);
        },
        {
          refreshOnError: true,
          onError: () => {
            const st = get().status;
            if (st?.operation === "merge") {
              return `合并产生冲突：${st.unmerged.length} 个冲突文件，点开冲突文件处理或中止。`;
            }
          },
        },
      ).then((ok) => {
        if (ok && mode === "squash") {
          set({ mainTab: "changes" });
        }
      });
    };
    get().openDialog({
      title: "合并分支",
      message: `把 ${branch} 合并到当前分支 ${current}。产生冲突时会进入冲突解决流程。`,
      actions: [
        {
          label: `合并 ${branch}`,
          kind: "primary",
          run: () => runMerge("default"),
        },
        {
          label: "保留合并提交（--no-ff）",
          kind: "ghost",
          run: () => runMerge("no-ff"),
        },
        {
          label: "压缩合并（--squash）",
          kind: "ghost",
          run: () => runMerge("squash"),
        },
      ],
    });
  },

  discardWorktreeFlow: (files) => {
    if (files.length === 0) return;
    const names = files.map((f) => f.path);
    const batch = files.length > 1;
    const restore = files.filter((f) => f.status !== "A").map((f) => f.path);
    const untracked = files.filter((f) => f.status === "A").map((f) => f.path);
    get().openDialog({
      title: batch ? `丢弃 ${files.length} 个文件的改动？` : `丢弃 ${names[0]} 的改动？`,
      message: batch
        ? "所选文件将从暂存区内容恢复（未跟踪文件将被删除），均不可恢复。"
        : "该文件将从暂存区内容恢复，未暂存的改动不可恢复。",
      files: batch ? names : undefined,
      actions: [
        {
          label: batch ? `丢弃所选（${files.length} 个文件）` : "丢弃改动",
          kind: "danger",
          run: () => {
            void runWrite(set, get, "丢弃改动…", "已丢弃所选改动", async () => {
              if (restore.length) await ipc.discardWorktree(restore);
              if (untracked.length) await ipc.deleteUntracked(untracked);
            });
          },
        },
      ],
    });
  },

  discardStagedFlow: (files) => {
    if (files.length === 0) return;
    const names = files.map((f) => (f.old_path ? `${f.old_path} → ${f.path}` : f.path));
    const batch = files.length > 1;
    const restore = files
      .filter((f) => f.status !== "A")
      .flatMap((f) => (f.old_path ? [f.old_path, f.path] : [f.path]));
    const added = files.filter((f) => f.status === "A").map((f) => f.path);
    get().openDialog({
      title: batch ? `丢弃 ${files.length} 个文件的改动？` : `丢弃 ${names[0]} 的改动？`,
      message: batch
        ? "所选文件的已暂存改动会连同暂存状态一起消失，恢复到 HEAD（新增文件将从磁盘删除），均不可恢复。"
        : "已暂存的改动会连同暂存状态一起消失，文件恢复到 HEAD，不可恢复。",
      files: batch ? names : undefined,
      actions: [
        {
          label: batch ? `丢弃所选（${files.length} 个文件）` : "丢弃（含暂存状态）",
          kind: "danger",
          run: () => {
            void runWrite(set, get, "丢弃改动…", "已丢弃所选改动", async () => {
              if (restore.length) await ipc.discardStaged(restore);
              if (added.length) await ipc.discardStagedNew(added);
            });
          },
        },
      ],
    });
  },

  discardAllFlow: () => {
    const st = get().status;
    if (!st) return;
    const files = [...st.staged, ...st.unstaged].map((f) => f.path);
    get().openDialog({
      title: "全部丢弃？",
      message:
        "所有已暂存与未暂存的改动将退回 HEAD，未跟踪文件与目录一并删除，均不可恢复。建议先 stash 留个存档。",
      files,
      actions: [
        {
          label: `全部丢弃（${files.length} 个文件）`,
          kind: "danger",
          run: () => {
            void runWrite(set, get, "全部丢弃…", "已丢弃全部改动", async () => {
              await ipc.discardAll();
            });
          },
        },
      ],
    });
  },

  setFilter: (f) => set({ filter: f }),

  setLogFilter: async (patch) => {
    set({ logFilter: { ...get().logFilter, ...patch } });
    await get().reloadLog();
  },

  resetLogFilters: async () => {
    set({ logFilter: { ...EMPTY_LOG_FILTER } });
    await get().reloadLog();
  },

  /** 用当前筛选重取第一页；已加载深度保留（换筛选不该让列表缩回一页） */
  reloadLog: async () => {
    const { meta, commits } = get();
    if (!meta) return;
    // 代次自增：连点筛选 / 筛选与刷新交错时，后到的旧响应一律作废
    const token = ++logToken;
    const page = await fetchLogFirstPage(set, get, Math.max(PAGE, commits.length || PAGE));
    if (token !== logToken) return;
    if (!page) {
      set({ loadingMore: false });
      return;
    }
    set({ ...logPagePatch(page, get().logFilter, get()), loadingMore: false });
  },
}));

/** 按信息/作者子串过滤（spec 故事 11） */
export function filterCommits(
  commits: CommitEntry[],
  filter: string,
): CommitEntry[] {
  const f = filter.trim().toLowerCase();
  if (!f) return commits;
  return commits.filter(
    (c) =>
      c.subject.toLowerCase().includes(f) || c.author_name.toLowerCase().includes(f),
  );
}

/** 作者统计的落地片段：按提交者筛选中时保持上一份快照（否则列表会被自己的筛选收窄成一个人） */
function statsPatch(commits: CommitEntry[], f: LogFilter): { authorStats?: AuthorStat[] } {
  return f.author ? {} : { authorStats: authorStatsOf(commits) };
}

/** 日志页落地：保留仍存在的选中项（消失则连同详情与文件 tab 一并收起），并刷新作者统计 */
function logPagePatch(page: LogPage, f: LogFilter, prev: RepoState): Partial<RepoState> {
  const stillThere = prev.selectedId !== null && page.commits.some((c) => c.id === prev.selectedId);
  return {
    commits: page.commits,
    logDone: page.done,
    selectedId: stillThere ? prev.selectedId : null,
    detail: stillThere ? prev.detail : null,
    openFiles: stillThere ? prev.openFiles : [],
    detailFile: stillThere ? prev.detailFile : null,
    ...statsPatch(page.commits, f),
  };
}
