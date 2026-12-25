// 与 Rust serde 结构镜像的类型契约（见 src-tauri/src/git.rs / commands.rs）

export interface CommitEntry {
  id: string;
  short_id: string;
  parents: string[];
  author_name: string;
  author_email: string;
  /** 作者时间（unix 秒） */
  time: number;
  subject: string;
  /** HEAD、分支名、origin/*、tag:名称 */
  refs: string[];
}

export interface LogPage {
  commits: CommitEntry[];
  done: boolean;
}

/** 图谱筛选（分支 / 提交者 / 日期 / 全量搜索 / Pickaxe）——一律下推 git */
export interface LogFilter {
  /** 本地分支短名；null = 所有分支（--all） */
  branch: string | null;
  /** 提交者子串（姓名或邮箱，固定串匹配）；null = 不限 */
  author: string | null;
  /** 时间范围档位；null = 全部时间 */
  since: 'day' | 'week' | 'month' | null;
  /** 全量提交信息搜索（下推 git log --grep）；null/undefined = 不限 */
  grep?: string | null;
  /** 代码变更内容搜索（Pickaxe：下推 git log -S）；null/undefined = 不限 */
  pickaxe?: string | null;
  /** 代码变更正则搜索（Pickaxe：下推 git log -G）；null/undefined = 不限 */
  pickaxe_regex?: string | null;
  /** 按文件或目录路径过滤（下推 git log ... -- <path>）；null/undefined = 不限 */
  path?: string | null;
}

/** 单文件演进历史条目（git log --follow -- <path>） */
export interface FileHistoryEntry {
  commit: CommitEntry;
  /** 该提交中该文件的实际路径（跨重命名跟踪） */
  path: string;
}

/** 交互式变基待重放提交 */
export interface RebaseCommit {
  id: string;
  short_id: string;
  subject: string;
  message: string;
  author_name: string;
  time: number;
}

export type RebaseAction = 'pick' | 'reword' | 'squash' | 'fixup' | 'drop';

export interface RebaseTodoItem {
  id: string;
  action: RebaseAction;
  message?: string | null;
}

/** Reflog 条目（git reflog show） */
export interface ReflogEntry {
  id: string;
  short_id: string;
  selector: string;
  action: string;
  time: number;
}

/** 仓库解析出的提交身份（user.name / user.email）；未配置的项为 null */
export interface UserIdentity {
  name: string | null;
  email: string | null;
}

export interface FileStat {
  path: string;
  old_path: string | null;
  status: 'M' | 'A' | 'D' | 'R';
  add: number;
  del: number;
  binary: boolean;
}

/** GPG / SSH 提交签名校验信息（来自 git show %G? / %GS / %GK） */
export interface CommitSignature {
  /** G(有效) / B(无效) / U(有效但未知信任) / X(签名过期) / Y(密钥过期) / R(吊销) / E(无法校验) */
  status: string;
  signer: string;
  key: string;
}

export type MergeMode = 'default' | 'no-ff' | 'squash';

export interface CommitDetail {
  meta: CommitEntry;
  body: string;
  files: FileStat[];
  patch: string | null;
  signature?: CommitSignature | null;
}

export interface FileEntry {
  path: string;
  old_path: string | null;
  /** M / A / D / R；冲突（未合入）条目一律记 'U' */
  status: 'M' | 'A' | 'D' | 'R' | 'U';
}

/** 进行中的多提交操作（决定横幅文案与中止路由） */
export type GitOperation = 'merge' | 'cherry-pick' | 'revert' | 'rebase';

export interface RepoStatus {
  staged: FileEntry[];
  unstaged: FileEntry[];
  /** 合并冲突（未合入）文件；非空即存在冲突，状态记 'U' */
  unmerged: FileEntry[];
  /** 进行中的多提交操作；null = 无 */
  operation: GitOperation | null;
  branch: string;
}

/** 后端 `repo-changed` 的载荷：变更分类（决定哪些数据面需要重拉） */
export interface RepoChange {
  /** 触发该事件的仓库路径（多标签页场景下用于过滤非当前仓库的滞后事件） */
  repo_path?: string;
  index: boolean;
  refs: boolean;
  head: boolean;
  worktree: boolean;
  /** `<公共目录>/worktrees/**` 变：只重拉工作树列表 */
  worktrees: boolean;
}

/**
 * 一个 git linked worktree（`git worktree list --porcelain` 的一条记录）。
 * 注意与「工作区」区分：工作区是当前目录里未提交的改动，工作树是另开的检出目录。
 */
export interface WorktreeEntry {
  /** 工作树目录（git 原样输出，正斜杠） */
  path: string;
  /** 检出提交的短 hash */
  head: string | null;
  /** 分支短名；分离 HEAD 为 null */
  branch: string | null;
  detached: boolean;
  bare: boolean;
  /** 锁定原因（有值即锁定；原因可为空串） */
  locked: string | null;
  /** 失效原因（目录已被删除等，可被清理） */
  prunable: string | null;
  /** 是否是当前打开的这个工作树 */
  current: boolean;
}

/** 冲突文件三方内容（index stages；文件不在某 stage 时为 null） */
export interface ConflictVersions {
  base: string | null;
  ours: string | null;
  theirs: string | null;
}

export interface RepoMeta {
  name: string;
  path: string;
  branch: string;
}

export interface RepoEntry {
  path: string;
  name: string;
  last_opened: number;
}

/** 外部打开仓库的目标程序 */
export type OpenTarget = 'vscode' | 'cursor' | 'file_explorer' | 'terminal' | 'git_bash';

export interface AppConfig {
  recent_repos: RepoEntry[];
  theme: ThemeMode;
  /** 外观覆盖（预设键，见 appearance.ts 预设表）；null = 默认 */
  ui_font: string | null;
  mono_font: string | null;
  /** 字号比例（1 = 100%，root 字号 = 16px × 比例，只缩放文字） */
  font_scale: number;
  /** 界面缩放（Ctrl+= / Ctrl+- / Ctrl+0；1 = 100%） */
  zoom: number;
  /** AI 提交信息生成（默认关闭；密钥不在配置里，见系统凭据库） */
  ai: AiConfig;
  /** 外部打开仓库的默认程序（缺省 file_explorer） */
  default_open_target?: OpenTarget;
}

/** AI 配置（config.json 里的部分，不含密钥） */
export interface AiConfig {
  enabled: boolean;
  provider: AiProvider;
  /** 自定义端点；空串 = 服务商官方地址 */
  base_url: string;
  model: string;
  language: AiLanguage;
}

export type AiProvider = 'anthropic' | 'openai';
export type AiLanguage = 'auto' | 'zh' | 'en';

/** 后端 get_ai_config 的返回：配置 + 是否已有密钥（密钥本身永不回传） */
export interface AiConfigView extends AiConfig {
  has_key: boolean;
}

/** 流式生成的推送载荷（后端 AiChunk） */
export type AiChunk =
  | { type: 'meta'; files: number; truncated: boolean }
  | { type: 'delta'; text: string }
  | { type: 'done' }
  | { type: 'error'; kind: AiErrorKind; message: string };

export type AiErrorKind =
  | 'NotConfigured'
  | 'Auth'
  | 'RateLimited'
  | 'Network'
  | 'Api'
  | 'Cancelled'
  | 'NoStagedChanges'
  | 'NoConflicts';

/** 后端 AiError 的序列化形态（与 GitError 同款 {kind, message}） */
export interface AiError {
  kind: AiErrorKind;
  message: string;
}

/**
 * 送进后端的冲突区（由 `merge3` 划分好后传）。
 * Rust 侧没有 diff3，也不该有第二套权威实现 —— 区域划分只在这里算。
 */
export interface ConflictRegionInput {
  index: number;
  base: string[];
  ours: string[];
  theirs: string[];
  context_before: string[];
  context_after: string[];
}

/** 模型对一个冲突区的裁决（与 MergeChoice 一一对应，`both` = 两侧都保留） */
export type ConflictChoice = 'ours' | 'theirs' | 'both';

/** 一条冲突建议：区序号 + 选择 + 一句理由（理由只给人看） */
export interface ConflictSuggestion {
  index: number;
  choice: ConflictChoice;
  reason: string;
}

/**
 * 全量引用条目（list_refs）。刻意独立于分页日志：
 * 提交上的 ref 装饰只在已加载的那几行上，老分支/老标签的 tip 落在窗口外就整个丢失。
 */
export interface RefEntry {
  /** 短名：本地分支 `main`、远程 ref `origin/main`、标签 `v1.0.0` */
  name: string;
  kind: 'branch' | 'remote' | 'tag';
  /** tip 提交 id；附注标签已剥离到所标注的提交 */
  tip: string;
  /** 上游短名（`origin/main`）；无上游或非分支为 null */
  upstream: string | null;
  /** 创建时间（unix 秒；标签按此倒序） */
  time: number;
}

export interface BranchSummary {
  branch: string;
  upstream: string | null;
  ahead: number;
  behind: number;
}

/** stash 条目（index 即 stash@{N} 的 N，0 = 最新） */
export interface StashEntry {
  index: number;
  /** reflog 描述：自定义 message 或 "WIP on <branch>: …" */
  message: string;
  /** 创建时间（unix 秒） */
  time: number;
}

export type ThemeMode = 'dark' | 'light' | 'system';

/** Rust GitError 的序列化形态 */
export interface GitError {
  kind: 'NotARepo' | 'BareRepo' | 'NoUpstream' | 'NonFastForward' | 'NothingToCommit' | 'CommandFailed' | 'Io';
  message: string;
}

/** 两提交比较结果（get_compare）：base..head 的文件统计与统一 diff */
export interface CompareResult {
  /** 比较基准（前端传 "HEAD" 时为其所指提交） */
  base: CommitEntry;
  /** 被比较的提交 */
  head: CommitEntry;
  files: FileStat[];
  /** 统一 diff 全文；两端内容一致（无差异）为 null */
  patch: string | null;
}

/** 单次 git CLI 执行的只读日志条目（Git 命令日志抽屉用） */
export interface GitCommandLogEntry {
  id: number;
  /** unix 毫秒时间戳 */
  timestamp: number;
  cwd: string | null;
  command: string;
  exit_code: number | null;
  success: boolean;
  duration_ms: number;
  stderr: string;
}

/** 二进制/图片单侧信息 */
export interface BinarySide {
  size: number;
  data_url: string | null;
}

/** 图片与二进制文件 Diff 信息 */
export interface BinaryDiffInfo {
  path: string;
  is_image: boolean;
  mime: string | null;
  old: BinarySide | null;
  new: BinarySide | null;
  too_large: boolean;
}

/** 当前仓库的提交身份配置（含局部 / 全局 / 最终生效值） */
export interface RepoIdentityConfig {
  effective_name: string | null;
  effective_email: string | null;
  local_name: string | null;
  local_email: string | null;
  global_name: string | null;
  global_email: string | null;
}

/** 仓库根目录 .gitignore 内容 */
export interface GitignoreContent {
  path: string;
  exists: boolean;
  content: string;
}

/** 单个 Git Hook 脚本条目 */
export interface HookEntry {
  name: string;
  path: string;
  enabled: boolean;
  is_sample: boolean;
  size: number;
}

/** 当前仓库生效的 Git Hooks 目录与脚本列表 */
export interface RepoHooksInfo {
  hooks_dir: string;
  configured_path: string | null;
  dir_exists: boolean;
  hooks: HookEntry[];
}

/** Windows 资源管理器右键「用 FumiGit 打开」集成状态 */
export interface ShellIntegrationStatus {
  supported: boolean;
  installed: boolean;
}

/** 废弃分支清理候选项 */
export interface BranchPruneCandidate {
  name: string;
  reason: "gone" | "merged" | "both";
  upstream: string | null;
  last_commit_id: string;
  last_commit_subject: string;
  last_author: string;
  last_time: number;
  unmerged: boolean;
}

/** 废弃分支清理扫描结果 */
export interface BranchPruneList {
  base_ref: string;
  candidates: BranchPruneCandidate[];
}

export interface BatchDeleteFailure {
  name: string;
  message: string;
}

export interface BatchDeleteBranchesResult {
  deleted: string[];
  failed: BatchDeleteFailure[];
}

/** 单行 git blame 追溯条目 */
export interface BlameLine {
  line_no: number;
  orig_line_no: number;
  commit_id: string;
  short_id: string;
  author: string;
  author_mail: string;
  author_time: number;
  summary: string;
  filename: string;
  previous_commit: string | null;
  previous_filename: string | null;
  uncommitted: boolean;
  content: string;
}

export interface FileBlameResult {
  path: string;
  rev: string | null;
  lines: BlameLine[];
}

/** Git 子模块（Submodule）条目 */
export interface SubmoduleEntry {
  path: string;
  abs_path: string;
  commit_id: string;
  short_id: string;
  describe: string | null;
  status: "clean" | "modified" | "uninitialized" | "conflict";
  url: string | null;
}
