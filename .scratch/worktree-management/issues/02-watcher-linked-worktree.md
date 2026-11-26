# 02 — watcher 支持 linked worktree + worktrees 分类

**What to build:** `watcher::start(root, gitdir, common_dir)` 监听三处（主仓下 `gitdir == common_dir` 时去重），`classify(root, gitdir, common_dir, paths)` 依次按 `gitdir` / `common_dir` 前缀归类；新增 `RepoChange.worktrees`（`<common>/worktrees/**` 变动）。修复既有缺陷：linked worktree 的 `.git` 是文件，`watch(root/.git, Recursive)` 报错且被 `.ok()` 吞掉 → 自动刷新静默失效。`commands::open_repo` 传入 `gitdir` 与 `common_dir`。

**Blocked by:** 01（需要 `GitRepo.common_dir`）

**Status:** ready-for-agent

- [x] `RepoChange` 增 `worktrees`，`merge` / `is_empty` 同步
- [x] linked worktree 下 `<common>/worktrees/<name>/index|HEAD` 归到 index / head
- [x] `<common>/worktrees/**`（别的工作树）归到 worktrees，`needs_log()` 为 false
- [x] 公共 refs / packed-refs 在 linked worktree 下仍归到 refs
- [x] 仓库外路径不再被误判成工作区变更
- [x] 既有 `classify` 单测按新签名更新

## Comments

- 2026-11-26 完成。与 01 同批提交；watcher 单测 11 项全绿。
