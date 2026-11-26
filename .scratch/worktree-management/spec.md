Status: ready-for-agent

# Spec：FumiGit — 工作树（git worktree）管理

> 来源：2026-11-26 用户需求（「项目能不能增加管理工作树 worktree 的功能？」）。
> 用户逐条确认：**完整管理**（列表 / 新建 / 删除 / 锁定 / 清理）+ **点击条目切换当前仓库**。

## Problem Statement

FumiGit 一次只能打开一个工作目录，切分支只能在同一目录里反复 checkout——同一时间只有一个分支的工作区。`git worktree` 让一个仓库同时挂多个目录（各自检出不同分支），是并行开发、对比验证、热修的标准做法，但应用里完全没有入口：`.scratch` 的三份 spec 都把它列为「后续批次」，README 功能列表也没有。

此外有一个**既有缺陷必须一并修**：`watcher::start` 只监听 `root/.git`。linked worktree 的 `.git` 是**文件**而不是目录，`notify` 对文件用 `RecursiveMode::Recursive` 会报错，而 `commands::open_repo` 用 `.ok()` 吞掉了这个错误——切到工作树后**自动刷新静默失效**；`classify()` 又用 `root.join(".git")` 做前缀匹配，linked worktree 的 index / HEAD / refs 全在 `<主仓>/.git/worktrees/<name>/` 下，一个都匹配不上，所有 git 事件被误判成工作区变更。不修这个，「点击切换」就是半残功能。

## Solution

侧栏新增「工作树」分区（分支之后、贮藏之前），列出仓库的全部工作树：目录名 + 分支 + 当前 / 锁定 / 失效标记。左键点击即把该工作树目录作为当前仓库打开；右键提供打开 / 复制路径 / 锁定 / 解锁 / 移除 / 清理失效条目；分区头的 `+` 打开新建对话框（分支 + 路径 + 建好后打开）。分支右键菜单同时加「在新建工作树中检出…」，从分支位置直接开一个工作树。

所有会丢东西的操作都有拦截：移除前查**目标**工作树是否脏（不是当前仓库），脏则列出文件并只给「强制移除（丢弃改动）」；锁定中要求先解锁；当前工作树直接禁用。

## User Stories

1. 作为开发者，我想在侧栏看到仓库的全部工作树及其分支，以便知道哪些分支已经各自挂在某个目录里。
2. 作为开发者，我想点一下工作树就切换过去，以便立刻在另一个分支上工作，而不用关掉当前仓库再打开目录。
3. 作为开发者，我想看到哪个工作树是当前打开的，以便不迷失在多个目录之间。
4. 作为开发者，我想新建工作树时同时指定分支与目录，且路径有合理预填，以便少打几次字。
5. 作为开发者，我想新建工作树时用已存在的分支直接检出、用不存在的分支自动创建，以便两条路都不必回终端。
6. 作为开发者，我想在新建时立刻看到「该分支已在别处检出」这类错误，以便在提交前就改掉。
7. 作为开发者，我想新建后直接切过去（可取消勾选），以便开新功能时少一步。
8. 作为开发者，我想右键某个分支直接「在新建工作树中检出」，以便按分支位置思考时不必先找分区。
9. 作为开发者，我想移除工作树时如果里面有未提交改动，先看到文件清单再决定，以便不会无感丢掉工作。
10. 作为开发者，我想锁定工作树并附一句原因，以便防止它被误删或被清理。
11. 作为开发者，我想清理目录已被手工删除的失效条目，以便侧栏不长期挂着死条目。
12. 作为开发者，我想当前工作树不能被移除，以便不会把自己脚下的目录删掉。
13. 作为开发者，当我在终端里新建 / 删除工作树时，侧栏能自动更新，以便应用与真实仓库状态一致。
14. 作为开发者，我切到工作树之后，工作区改动、分支、图谱仍会自动刷新，以便它和一个普通仓库没有区别。

## Implementation Decisions

- **命名**：代码里既有的 `worktree_diff` / `read_worktree_file` / `discard_worktree` 指**工作区（working tree）**；新代码一律指 **git linked worktree**，用 `WorktreeEntry` / `worktrees` / `worktree_add` 等，注释写明区别。
- **`GitRepo` 增 `common_dir`**：`rev-parse --git-common-dir` 是唯一不给绝对路径的项（主仓下输出 `.git`），必须相对 `root` 解析。
- **列表解析**：`git worktree list --porcelain` **不支持 `-z`**，按空行分记录、按行首关键字解析；路径取 `worktree ` 之后的整行（可能含空格）。`current` 由 Rust 比较（分隔符归一 + Windows 大小写不敏感 + 忽略尾部斜杠）。
- **新建语义**：分支存在 → `worktree add <path> <branch>`；不存在 → `worktree add -b <branch> <path>`（从当前 HEAD）。已存在分支的判定走 `show-ref`，**不复用** `ensure_branch_name_valid`（后者对已存在分支报错）。
- **移除**：`force` 由前端根据目标工作树的脏文件决定，不由用户直接勾选——避免「一键强制」的误触。当前工作树与锁定工作树由 git 拒绝，错误原文透传。
- **脏检查查目标**：`git -C <path> status --porcelain -z --untracked-files=all`；目录不存在时返回空（失效条目走 prune）。
- **watcher**：`start(root, gitdir, common_dir)` 监听三处（去重），`classify` 依次按 `gitdir` / `common_dir` 前缀归类，新增 `worktrees` 分类（`<common>/worktrees/**` 变动 → 只重拉列表，不重拉日志）。
- **前端刷新**：`worktrees` 进 `doRefreshOnce` 的 `Promise.all`；`applyRepoChange` 对 `worktrees` 分类单独走 `refreshWorktrees()`（轻量，不碰 log）。
- **切换**：复用既有 `openRepo(path)`——`GitRepo::open` 本来就支持 linked worktree。当前工作树不重复打开。
- **对话框**：`DialogDesc` 只支持一个输入框，新建工作树需要「分支 + 路径」两个独立字段，故做独立组件 `WorktreeDialog`（同 `SettingsDialog` / `ConflictDialog` 先例）。
- **菜单单点化**：`worktreeMenu` 与分支菜单新增项都由 `src/lib/menus.ts` 构建，组件不自带文案与禁用规则。

## Testing Decisions

- Rust（`cargo test`，真实 git + tempfile，不 mock）：列表五类条目解析与 `current` 标记、新建的两条分支路径与错误透传、移除的脏 / 当前 / 锁定拒绝、lock/unlock 往返、prune 清失效、脏文件查的是目标工作树、`same_path` 归一、`common_dir` 解析、watcher `classify` 在 linked worktree 下的分类。
- 前端（`pnpm test`，打桩 IPC）：`worktreeMenu` 分组与禁用、`refreshWorktrees` 不碰日志、`applyRepoChange` 的 `worktrees` 分流、`removeWorktreeFlow` 的脏 / 锁定 / 当前分支、`lockWorktreeFlow` 原因透传、`pruneWorktreesFlow` 空态与确认。
- UI 组件不做单测（仓库既定约束）。

## Out of Scope

- 工作树目录移动（`worktree move`）、`--no-checkout` / sparse-checkout。
- 应用内同时打开多个工作树（多标签并存）——点击是切换。
- 跨工作树的 diff 对比。

## Further Notes

- 移除工作树不删分支（git 语义），UI 文案已写明。
- 外部 `git worktree add/remove` 由 watcher 的 `worktrees` 分类覆盖；若外部工具在 `.git` 之外操作导致漏事件，手动刷新仍可用。
