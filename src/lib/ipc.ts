// 类型化 IPC 封装 —— 前端禁止绕过本模块直接 invoke 裸字符串命令
import { Channel, invoke } from "@tauri-apps/api/core";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import type {
  AiChunk,
  AiConfig,
  AiConfigView,
  AiError,
  AppConfig,
  BatchDeleteBranchesResult,
  BinaryDiffInfo,
  BranchPruneList,
  BranchSummary,
  CommitDetail,
  CompareResult,
  ConflictRegionInput,
  ConflictSuggestion,
  ConflictVersions,
  FileBlameResult,
  FileHistoryEntry,
  GitCommandLogEntry,
  GitError,
  GitignoreContent,
  GitOperation,
  LogFilter,
  LogPage,
  MergeMode,
  OpenTarget,
  RebaseCommit,
  RebaseTodoItem,
  RefEntry,
  ReflogEntry,
  RepoChange,
  RepoHooksInfo,
  RepoIdentityConfig,
  RepoMeta,
  RepoStatus,
  ShellIntegrationStatus,
  StashEntry,
  SubmoduleEntry,
  UserIdentity,
  WorktreeEntry,
} from "./types";

const cmd = <T,>(name: string, args?: Record<string, unknown>): Promise<T> =>
  invoke<T>(name, args);

/** 当前激活标签页的仓库路径：仓库作用域 IPC 自动携带它，避免切换标签瞬间竞态串台 */
let activeRepoPath: string | null = null;

export function setActiveRepoPath(path: string | null): void {
  activeRepoPath = path;
}

const repoCmd = <T,>(
  name: string,
  args?: Record<string, unknown>,
  repoPath?: string | null,
): Promise<T> =>
  invoke<T>(name, {
    ...(args ?? {}),
    repoPath: repoPath ?? activeRepoPath,
  });

/** 把 invoke 的拒绝值规整为 GitError（Rust 侧是带 kind/message 的对象） */
export async function asGitError(e: unknown): Promise<GitError> {
  if (e && typeof e === "object" && "kind" in e && "message" in e) {
    return e as GitError;
  }
  return { kind: "CommandFailed", message: String(e) };
}

/** 同 asGitError，但落到 AI 错误类型（未知拒绝值归为 Api） */
export async function asAiError(e: unknown): Promise<AiError> {
  if (e && typeof e === "object" && "kind" in e && "message" in e) {
    return e as AiError;
  }
  return { kind: "Api", message: String(e) };
}

export const ipc = {
  getConfig: () => cmd<AppConfig>("get_app_config"),
  setTheme: (mode: string) => cmd<void>("set_theme", { mode }),
  /** 外观（字体/字号/缩放）整体保存；后端校验范围 */
  setAppearance: (p: {
    uiFont: string | null;
    monoFont: string | null;
    fontScale: number;
    zoom: number;
  }) => cmd<void>("set_appearance", p),
  /** 持久化外部打开仓库的默认程序 */
  setDefaultOpenTarget: (target: OpenTarget) =>
    cmd<void>("set_default_open_target", { target }),
  removeRecent: (path: string) => cmd<void>("remove_recent", { path }),

  /** 弹出系统目录选择器；取消返回 null。title 可覆盖对话框标题（新建工作树等场景） */
  pickDirectory: (title = "选择 git 仓库目录") =>
    openDialog({ directory: true, multiple: false, title }) as Promise<string | null>,
  openRepo: (path: string) => cmd<RepoMeta>("open_repo", { path }),
  /** 关闭多仓库标签页时释放后端会话（在飞写操作已持有独立锁，不受影响） */
  closeRepoSession: (path: string) => cmd<void>("close_repo_session", { path }),
  /** 从远程 URL 克隆仓库到本地目标目录并立即打开 */
  cloneRepo: (url: string, dest: string) => cmd<RepoMeta>("clone_repo", { url, dest }),
  /** 将本地目录初始化为 Git 仓库并立即打开 */
  initRepo: (path: string) => cmd<RepoMeta>("init_repo", { path }),

  /**
   * 拓扑序日志分页。filter 缺省 = 全分支全时间（FumiGit 的默认视角）；
   * 有筛选时在 git 侧过滤，`done` / `skip` 都算在过滤后的集合上。
   */
  getLog: (skip: number, limit: number, filter?: LogFilter | null) =>
    repoCmd<LogPage>("get_log", { skip, limit, filter: filter ?? null }),
  /** 仓库解析出的提交身份，供「只看我的」筛选 */
  getUserIdentity: () => repoCmd<UserIdentity>("get_user_identity"),
  getCommitDetail: (hash: string, ignoreWhitespace = false) =>
    repoCmd<CommitDetail>("get_commit_detail", { hash, ignoreWhitespace }),
  getStatus: () => repoCmd<RepoStatus>("get_status"),
  /** 工作区单文件 diff：staged=true 读已暂存（diff --cached），否则未暂存 */
  getWorktreeDiff: (staged: boolean, path: string, ignoreWhitespace = false) =>
    repoCmd<string>("get_worktree_diff", { staged, path, ignoreWhitespace }),
  /** 应用单个 patch：Hunk / 行级暂存（cached=true, reverse=false）、取消暂存（cached=true, reverse=true）或丢弃（cached=false, reverse=true） */
  applyPatch: (patch: string, cached: boolean, reverse: boolean) =>
    repoCmd<void>("apply_patch", { patch, cached, reverse }),
  /** 将忽略规则追加到仓库根 .gitignore（去重） */
  addToGitignore: (patterns: string[]) => repoCmd<void>("add_to_gitignore", { patterns }),
  getBranchSummary: () => repoCmd<BranchSummary>("get_branch_summary"),

  switchBranch: (name: string) => repoCmd<void>("switch_branch", { name }),
  stashPush: (
    message?: string,
    opts?: { includeUntracked?: boolean; paths?: string[] },
  ) =>
    repoCmd<void>("stash_push", {
      message,
      includeUntracked: opts?.includeUntracked,
      paths: opts?.paths,
    }),
  stashList: () => repoCmd<StashEntry[]>("stash_list"),
  stashDiff: (index: number) => repoCmd<string>("stash_diff", { index }),
  stashApply: (index: number, pop: boolean) => repoCmd<void>("stash_apply", { index, pop }),
  stashDrop: (index: number) => repoCmd<void>("stash_drop", { index }),

  /** 丢弃未暂存改动（未暂存组 M/D 行，从 index 恢复工作区） */
  discardWorktree: (paths: string[]) => repoCmd<void>("discard_worktree", { paths }),
  /** 删除未跟踪文件（未暂存组 'A' 行） */
  deleteUntracked: (paths: string[]) => repoCmd<void>("delete_untracked", { paths }),
  /** 丢弃已暂存改动（M/D/R 行，index+工作区一起退回 HEAD；重命名需附 old_path） */
  discardStaged: (paths: string[]) => repoCmd<void>("discard_staged", { paths }),
  /** 丢弃已暂存新增文件（已暂存组 'A' 行，从 index 移除并删文件） */
  discardStagedNew: (paths: string[]) => repoCmd<void>("discard_staged_new", { paths }),
  /** 全部丢弃：tracked 退回 HEAD + 清掉未跟踪；合并进行中会被拒绝 */
  discardAll: () => repoCmd<void>("discard_all"),
  createBranch: (name: string, checkout: boolean, startPoint?: string) =>
    repoCmd<void>("create_branch", { name, checkout, startPoint: startPoint ?? null }),
  resetBranch: (target: string, mode: "soft" | "mixed" | "hard") =>
    repoCmd<void>("reset_branch", { target, mode }),
  /** 撤销 HEAD 提交（软重置到父提交，改动退回暂存区）；返回结果文案 */
  undoCommit: () => repoCmd<string>("undo_commit"),

  // ── git linked worktree（工作树）──
  listWorktrees: () => repoCmd<WorktreeEntry[]>("list_worktrees"),
  /** 新建工作树：分支已存在则直接检出，否则从当前 HEAD 新建 */
  worktreeAdd: (path: string, branch: string) =>
    repoCmd<void>("worktree_add", { path, branch }),
  worktreeRemove: (path: string, force: boolean) =>
    repoCmd<void>("worktree_remove", { path, force }),
  worktreeLock: (path: string, reason?: string) =>
    repoCmd<void>("worktree_lock", { path, reason: reason ?? null }),
  worktreeUnlock: (path: string) => repoCmd<void>("worktree_unlock", { path }),
  worktreePrune: () => repoCmd<void>("worktree_prune"),
  /** 目标工作树里的未提交文件（移除前拦截）；目录已失效时返回空 */
  worktreeDirtyFiles: (path: string) =>
    repoCmd<string[]>("worktree_dirty_files", { path }),
  deleteBranch: (name: string, force: boolean) => repoCmd<void>("delete_branch", { name, force }),
  branchUnmergedCount: (name: string) => repoCmd<number>("branch_unmerged_count", { name }),
  renameBranch: (oldName: string, newName: string) =>
    repoCmd<void>("rename_branch", { old: oldName, new: newName }),

  stage: (paths: string[]) => repoCmd<void>("stage_paths", { paths }),
  unstage: (paths: string[]) => repoCmd<void>("unstage_paths", { paths }),
  commit: (message: string, amend?: boolean, noVerify?: boolean) =>
    repoCmd<string>("commit_staged", {
      message,
      amend: amend ?? false,
      noVerify: noVerify ?? false,
    }),
  /** HEAD 的完整提交信息（amend 勾选时预填） */
  getLastCommitMessage: () => repoCmd<string>("get_last_commit_message"),

  /** 抓取指定远程；省略 remote 时抓取全部远程 */
  fetch: (remote?: string) => repoCmd<string>("fetch_remote", { remote: remote ?? null }),
  pull: (rebase = false) => repoCmd<string>("pull_remote", { rebase }),
  push: (forceWithLease = false) => repoCmd<string>("push_remote", { forceWithLease }),
  pushUpstream: (remote: string, branch: string) =>
    repoCmd<string>("push_upstream", { remote, branch }),
  /** 推到指定远程的同名分支（不建立上游）——多远程仓库用 */
  pushTo: (remote: string, branch: string, forceWithLease = false) =>
    repoCmd<string>("push_to", { remote, branch, forceWithLease }),
  /** 当前分支推到所有远程 */
  pushAllRemotes: (branch: string) => repoCmd<string>("push_all_remotes", { branch }),
  listRemotes: () => repoCmd<string[]>("list_remotes"),
  /** 某个远程的 fetch URL（git remote get-url；insteadOf 改写已展开） */
  remoteUrl: (remote: string) => repoCmd<string>("remote_url", { remote }),
  /** 全量引用（分支 / 标签 / 远程 ref）——侧栏数据源，与 get_log 的分页无关 */
  listRefs: () => repoCmd<RefEntry[]>("list_refs"),
  mergeRef: (refName: string, mode?: MergeMode) =>
    repoCmd<string>("merge_upstream", { refName, mode: mode ?? null }),
  abortOperation: (op: GitOperation) => repoCmd<void>("abort_operation", { op }),
  conflictVersions: (path: string) => repoCmd<ConflictVersions>("conflict_versions", { path }),
  /** 工作区文件原文（冲突解决视图展示结果用） */
  readWorktreeFile: (path: string) => repoCmd<string>("read_worktree_file", { path }),
  /** 写回工作区文件（冲突块取舍拼装结果；不 touch index） */
  writeWorktreeFile: (path: string, content: string) =>
    repoCmd<void>("write_worktree_file", { path, content }),
  /** 选边解决：整文件采用我方/对方并标记已解决 */
  resolveTake: (path: string, ours: boolean) => repoCmd<void>("resolve_take", { path, ours }),
  /** 完成进行中的操作（--continue，沿用默认提交信息） */
  continueOperation: (op: GitOperation, action?: "continue" | "skip") =>
    repoCmd<string>("continue_operation", { op, action: action ?? null }),
  /** 用系统默认应用打开文件（手动编辑冲突） */
  openInEditor: (path: string) => repoCmd<void>("open_file_in_editor", { path }),
  /** 用外部程序（VS Code / Cursor / File Explorer / Terminal / Git Bash）打开当前仓库 */
  openRepoWith: (target: OpenTarget) => repoCmd<void>("open_repo_with", { target }),
  /** 用外部程序打开指定目录（如侧栏工作树） */
  openPathWith: (path: string, target: OpenTarget) =>
    cmd<void>("open_path_with", { path, target }),
  /** 在系统文件管理器中定位并选中仓库内某个文件 */
  revealFile: (path: string) => repoCmd<void>("reveal_file", { path }),
  /** 用指定外部程序打开仓库内某个文件 */
  openWorktreeFileWith: (path: string, target: OpenTarget) =>
    repoCmd<void>("open_worktree_file_with", { path, target }),
  /** 反转提交（revert）普通提交；合并提交被后端拦截 */
  revertCommit: (hash: string) => repoCmd<string>("revert_commit", { hash }),
  /** 拣选单个提交（cherry-pick；空提交返回 NothingToCommit） */
  cherryPick: (hash: string) => repoCmd<string>("cherry_pick", { hash }),
  /** 跳过卡住的空 cherry-pick */
  cherryPickSkip: () => repoCmd<void>("cherry_pick_skip"),
  /** 空提交场景下仍然提交（--allow-empty） */
  cherryPickKeep: () => repoCmd<string>("cherry_pick_keep"),
  /** 删除远程分支（push <remote> --delete） */
  deleteRemoteBranch: (remote: string, branch: string) =>
    repoCmd<string>("delete_remote_branch", { remote, branch }),
  /** 建立上游关联；upstream 形如 `origin/main` */
  setUpstream: (branch: string, upstream: string) =>
    repoCmd<void>("set_upstream", { branch, upstream }),
  /** 取消上游关联 */
  unsetUpstream: (branch: string) => repoCmd<void>("unset_upstream", { branch }),
  /** 新建标签；带 message 即附注标签 */
  createTag: (name: string, hash: string, message?: string) =>
    repoCmd<void>("create_tag", { name, hash, message: message ?? null }),
  /** 删除本地标签 */
  deleteTag: (name: string) => repoCmd<void>("delete_tag", { name }),
  /** 删除远程标签 */
  deleteRemoteTag: (remote: string, name: string) =>
    repoCmd<string>("delete_remote_tag", { remote, name }),
  /** 推送单个标签到指定远程 */
  pushTag: (remote: string, name: string) => repoCmd<string>("push_tag", { remote, name }),
  /** 推送全部本地标签到指定远程 */
  pushAllTags: (remote: string) => repoCmd<string>("push_all_tags", { remote }),
  /** 添加远程仓库 */
  addRemote: (name: string, url: string) => repoCmd<void>("add_remote", { name, url }),
  /** 修改远程仓库 URL */
  setRemoteUrl: (name: string, url: string) => repoCmd<void>("set_remote_url", { name, url }),
  /** 重命名远程仓库 */
  renameRemote: (oldName: string, newName: string) =>
    repoCmd<void>("rename_remote", { oldName, newName }),
  /** 删除远程仓库 */
  removeRemote: (name: string) => repoCmd<void>("remove_remote", { name }),
  /** 检出提交（分离 HEAD） */
  checkoutCommit: (hash: string) => repoCmd<void>("checkout_commit", { hash }),
  /** 把当前分支变基到 refName */
  rebase: (refName: string) => repoCmd<string>("rebase", { refName }),
  /** 两提交比较：base..head 的文件统计 + 统一 diff */
  getCompare: (base: string, head: string, ignoreWhitespace = false) =>
    repoCmd<CompareResult>("get_compare", { base, head, ignoreWhitespace }),
  /** 将短哈希/引用解析为完整提交哈希（供搜索框按 Hash 直达） */
  resolveCommitHash: (rev: string) => repoCmd<string>("resolve_commit_hash", { rev }),
  /** 单文件演进历史（git log --follow -- <path>） */
  getFileHistory: (path: string, limit = 200) =>
    repoCmd<FileHistoryEntry[]>("get_file_history", { path, limit }),
  /** 某次提交里单个文件的 diff patch */
  getFileCommitDiff: (hash: string, path: string, ignoreWhitespace = false) =>
    repoCmd<string>("get_file_commit_diff", { hash, path, ignoreWhitespace }),
  /** 列出 onto..HEAD 中待交互式变基的线性提交（旧→新） */
  getRebaseCommits: (onto: string) => repoCmd<RebaseCommit[]>("get_rebase_commits", { onto }),
  /** 执行交互式变基（pick / reword / squash / fixup / drop / 重排） */
  interactiveRebase: (onto: string, items: RebaseTodoItem[]) =>
    repoCmd<string>("interactive_rebase", { onto, items }),
  /** 读取 HEAD 的 reflog 指针移动历史 */
  getReflog: (limit = 150) => repoCmd<ReflogEntry[]>("get_reflog", { limit }),
  /** 改写 HEAD 提交信息（git commit --amend；已暂存的改动会一并并入） */
  amendMessage: (message: string) => repoCmd<void>("amend_message", { message }),

  // ── AI 提交信息生成（密钥存系统凭据库，永不回传） ──
  getAiConfig: () => cmd<AiConfigView>("get_ai_config"),
  /** 保存配置；apiKey 有值才写入凭据库，clearKey 删除已有密钥 */
  setAiConfig: (config: AiConfig, apiKey?: string | null, clearKey = false) =>
    cmd<AiConfigView>("set_ai_config", {
      config,
      apiKey: apiKey ?? null,
      clearKey,
    }),
  /** 一次极小的请求，验证 key 与端点；可传未保存的表单值覆盖已保存配置 */
  testAiConnection: (config?: AiConfig, apiKey?: string | null) =>
    cmd<void>("test_ai_connection", {
      config: config ?? null,
      apiKey: apiKey ?? null,
    }),
  /**
   * 流式生成提交信息。`onChunk` 会收到 meta / delta* / done / error；
   * 返回的 Promise 在流结束（或失败）时 resolve / reject。
   */
  generateCommitMessage: (
    requestId: number,
    amend: boolean,
    onChunk: (chunk: AiChunk) => void,
  ) => {
    const channel = new Channel<AiChunk>();
    channel.onmessage = onChunk;
    return repoCmd<void>("generate_commit_message", { requestId, amend, onEvent: channel });
  },
  cancelAiGeneration: (requestId: number) =>
    cmd<void>("cancel_ai_generation", { requestId }),
  /**
   * 为一个冲突文件的全部冲突区生成取舍建议（非流式：建议是完整 JSON）。
   * 只读：后端不写文件、不碰写锁；写盘由调用方在用户确认后做。
   */
  suggestConflictResolutions: (
    requestId: number,
    path: string,
    regions: ConflictRegionInput[],
  ) => cmd<ConflictSuggestion[]>("suggest_conflict_resolutions", { requestId, path, regions }),

  // ── Git 命令日志（只读审计） ──
  getCommandLogs: () => cmd<GitCommandLogEntry[]>("get_command_logs"),
  clearCommandLogs: () => cmd<void>("clear_command_logs"),

  // ── 图片与二进制文件 Diff ──
  getWorktreeBinaryDiff: (staged: boolean, path: string) =>
    repoCmd<BinaryDiffInfo>("get_worktree_binary_diff", { staged, path }),
  getCommitBinaryDiff: (hash: string, path: string, oldPath?: string | null) =>
    repoCmd<BinaryDiffInfo>("get_commit_binary_diff", {
      hash,
      path,
      oldPath: oldPath ?? null,
    }),

  // ── 仓库配置与 Hooks 可视化 ──
  getRepoIdentityConfig: () => repoCmd<RepoIdentityConfig>("get_repo_identity_config"),
  setRepoIdentity: (name: string | null, email: string | null) =>
    repoCmd<RepoIdentityConfig>("set_repo_identity", { name, email }),
  readGitignore: () => repoCmd<GitignoreContent>("read_gitignore"),
  writeGitignore: (content: string) => repoCmd<void>("write_gitignore", { content }),
  listRepoHooks: () => repoCmd<RepoHooksInfo>("list_repo_hooks"),
  readHookPreview: (name: string) => repoCmd<string>("read_hook_preview", { name }),

  // ── 桌面系统集成（启动路径 / Windows 资源管理器右键菜单） ──
  takeInitialRepoPath: () => cmd<string | null>("take_initial_repo_path"),
  getShellIntegrationStatus: () =>
    cmd<ShellIntegrationStatus>("get_shell_integration_status"),
  setShellIntegration: (enabled: boolean) =>
    cmd<ShellIntegrationStatus>("set_shell_integration", { enabled }),

  // ── 废弃分支清理（Branch Pruner） ──
  listPruneCandidates: () => repoCmd<BranchPruneList>("list_prune_candidates"),
  deleteBranches: (names: string[], force: boolean) =>
    repoCmd<BatchDeleteBranchesResult>("delete_branches", { names, force }),

  // ── 逐行追溯（git blame） ──
  getFileBlame: (path: string, rev?: string | null) =>
    repoCmd<FileBlameResult>("get_file_blame", { path, rev: rev ?? null }),

  // ── Submodule（子模块）管理 ──
  listSubmodules: () => repoCmd<SubmoduleEntry[]>("list_submodules"),
  submoduleUpdate: (path?: string | null, init = true, recursive = true) =>
    repoCmd<string>("submodule_update", { path: path ?? null, init, recursive }),
  submoduleSync: (path?: string | null) =>
    repoCmd<string>("submodule_sync", { path: path ?? null }),
};

export function listenRepoChanged(cb: (change: RepoChange) => void): Promise<() => void> {
  // 动态引入避免模块级依赖事件 API 的类型噪音
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<RepoChange>("repo-changed", (e) => cb(e.payload)).then((un) => {
      return () => {
        un();
      };
    }),
  );
}

export function listenGitCommandLog(
  cb: (entry: GitCommandLogEntry) => void,
): Promise<() => void> {
  return import("@tauri-apps/api/event").then(({ listen }) =>
    listen<GitCommandLogEntry>("git-command-log", (e) => cb(e.payload)).then((un) => {
      return () => {
        un();
      };
    }),
  );
}

export type { GitError };