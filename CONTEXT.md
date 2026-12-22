# FumiGit 领域模型（Domain Context）

本文档定义 FumiGit 的核心领域术语、系统边界与不变量。修改代码、撰写规格或命名 UI 文案时，以本文档词汇为准。

---

## 1. 核心定位与硬约束

1. **图谱优先（Graph-First）**：提交图谱与分支拓扑是第一操作面；文件改动列表作为工作区与提交详情的组成部分围绕图谱组织。
2. **不重写 Git（CLI-Only Backend）**：`git` CLI 是唯一 Git 后端（spawn 子进程 + porcelain 解析），禁止引入 `libgit2` / `gitoxide` 作为行为源，从而完整继承用户本机的 `~/.gitconfig`、hooks、credential helper、SSH agent、LFS 与签名配置。
3. **本地优先（Local-First）**：无账号体系、无云端绑定；直接打开本地仓库目录即可工作。
4. **AI 默认关闭且只读（Read-Only AI）**：AI 辅助功能默认关闭；启用后密钥仅存于操作系统凭据库（不进 `config.json`，不回传前端）；AI 永不执行任何写 Git 命令、不占 `write_lock`、不触发仓库刷新。
5. **平台中立（Platform-Neutral）**：首发平台 Windows，代码不写死路径分隔符与平台专属 API。

---

## 2. 统一术语表（Ubiquitous Language）

面向用户的界面文案统一使用中文动宾短语，git 术语仅作为辅助 `hint` 出现。

| 规范术语 | 对应 Git / 英文概念 | 含义说明 | 禁用同义词 |
| --- | --- | --- | --- |
| **提交图谱** | Commit Graph | 以 Canvas 绘制的分支拓扑连线与节点视图，按 `--date-order` 排序 | 树状图、提交树 |
| **长边折叠** | Long-Edge Collapse | 父子边跨度 `>= 30` 行时折叠为可点击跳转的同色 `↓`/`↑` 箭头以收窄图谱 | — |
| **检出** | `git switch` / `git checkout` | 切换分支或检出某提交（进入分离 HEAD） | 迁出、切出 |
| **拣选** | `git cherry-pick` | 将指定提交的改动重放到当前分支 | 摘取、择取 |
| **反转提交** | `git revert` | 生成一个反向提交以抵消目标提交的改动 | 还原、回滚提交 |
| **撤销提交** | Undo Commit（`git reset --soft HEAD~1`） | 仅对 HEAD 生效，将分支指针回退一步并把改动保留在暂存区 | 撤回提交 |
| **贮藏** | `git stash` | 临时保存工作区与暂存区改动；字面量 `stash@{n}` 保留原文 | 储藏、暂存栈 |
| **工作树** | `git worktree` | 同一仓库挂载到多个目录的并行工作区（主工作树与 linked worktree） | 工作副本 |
| **交互式变基** | `git rebase -i` | 对一段提交执行 `pick` / `reword` / `squash` / `fixup` / `drop` 编排 | 交互变基 |
| **操作记录（Reflog）** | `git reflog` | HEAD 与分支引用的历史移动记录，用于误操作恢复（「后悔药」） | 引用日志 |
| **三方冲突视图** | 3-Way Merge View | 基于 index stage `:1`（base）/ `:2`（ours）/ `:3`（theirs）逐块取舍的冲突解决弹窗 | — |
| **命令日志** | Git Command Log | 实时记录每次 spawn 的真实 `git` 命令、耗时、退出码与 stderr 的只读抽屉 | — |
| **分离 HEAD** | Detached HEAD | `HEAD` 直接指向某提交而非分支引用时的状态 | 游离分支 |

---

## 3. 核心架构边界

### Rust 后端（`src-tauri/src/`）

- **`git.rs`（唯一 Git 入口）**：所有 Git 读写、porcelain 解析、命令日志上报均在此封装。
- **`commands.rs`（Tauri 命令层与写协调）**：参数校验、`GitError`（`kind / message` tagged enum）规整，以及全局 `write_lock` 串行化所有写操作。
- **`watcher.rs`（三路径监听）**：同时监听当前工作树 `gitdir`、公共目录 `common_dir`（含 `worktrees/**`）与工作区根目录 `root`（非递归），经 500ms 防抖并按事件类别（index / refs / worktrees / worktree）下发 `repo-changed`，写操作期间通过抑制窗口避免自触发抖动。
- **`ai.rs` + `secrets.rs`（AI 与凭据隔离）**：网络请求、提示词构造、SSE 流式解析与错误分类均在 `ai.rs`（纯函数直接由 `cargo test` 覆盖）；API 密钥经 `secrets.rs` 写入系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service）。
- **`open_target.rs`（外部程序打开）**：将仓库目录、工作树或文件交给系统文件管理器、终端、Git Bash、VS Code 或 Cursor 打开，不占写锁、不触发刷新。
- **`config.rs`（应用配置）**：持久化主题、外观（字体/字号/缩放）、最近仓库列表、默认外部打开目标与非敏感 AI 配置。

### React 前端（`src/`）

- **`lib/ipc.ts` + `lib/types.ts`（IPC 唯一出口与类型契约）**：组件禁止直接调用裸字符串 `invoke`。新增 Tauri 命令必须三处同步：`commands.rs` → `lib.rs` 注册 → `lib/ipc.ts` 类型化包装。
- **`stores/repo.ts`（核心业务状态源）**：基于 Zustand 管理多仓库标签页会话、提交日志分页与筛选、选中提交/详情/Diff、工作区状态、冲突会话与写入流程。
- **`stores/ai.ts` + `stores/commandLog.ts`（辅助状态源）**：分别管理独立于单个仓库的 AI 配置/流式生成状态，以及全局 Git 命令日志抽屉状态。
- **`graph/layoutAlgorithm.ts` + `graph/lane.ts`（纯函数图谱引擎）**：ZCode 式 branch-walk 逐行连接槽布局、长边折叠与视口自适应列宽，无 UI 副作用。
- **`lib/merge3.ts` + `lib/aiConflict.ts`（冲突区划分与 AI 建议边界）**：`merge3.ts` 是项目唯一的 diff3 权威实现（Rust 侧不维护第二套）；AI 冲突建议仅进内存，用户显式点「应用」才写入工作区文件。
- **`lib/menus.ts` + `lib/filterMenu.ts`（菜单与筛选单点定义）**：分支/远程/提交/仓库/工作树右键菜单与图谱筛选下拉的条目、文案、禁用规则集中于纯函数模块，组件不得自带文案或重复判定条件。
- **`lib/patch.ts` + `lib/wordDiff.ts` + `lib/syntax.ts`（Diff 引擎）**：unified diff 解析、Hunk/行级补丁构造、并排视图对齐、词级差异高亮与轻量语法着色。

---

## 4. 核心不变量（Invariants）

1. **写锁串行化**：任何改变仓库状态的 Git 命令都必须经 `write_lock` 串行执行，避免并发写 `.git/index.lock` 冲突；只读查询、AI 请求、外部打开不占写锁。
2. **AI 建议与落盘分离**：AI 提交信息只写输入框、不自动提交；AI 冲突建议只存内存、用户确认应用后才写工作区文件，永不自动 `git add` 或 `--continue`。
3. **脏工作树安全拦截**：检出、`reset --hard`、丢弃改动、移除工作树等销毁性操作前必须检测工作区/目标工作树状态，并在存在未提交改动时提供明确去向选择。
4. **侧栏引用独立于分页历史**：侧栏分支/标签/远程一律来自全量 `list_refs`（`git for-each-ref`），不从已分页加载的提交列表推导。
5. **纯逻辑与真实 Git 分层测试**：前端 `pnpm test`（Vitest）只覆盖纯函数与 store 逻辑；真实 Git 行为一律在 `src-tauri/` 下以 `cargo test` + `tempfile` 真实仓库验证，不 mock `git`。
