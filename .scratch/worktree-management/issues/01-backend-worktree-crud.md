# 01 — 后端工作树 CRUD 与 common_dir

**What to build:** `GitRepo` 增 `common_dir`（`rev-parse --git-common-dir` 相对 `root` 解析为绝对路径，主仓下与 `gitdir` 相同）。`git.rs` 新增 `WorktreeEntry` 与 `list_worktrees` / `worktree_add` / `worktree_remove` / `worktree_lock` / `worktree_unlock` / `worktree_prune` / `worktree_dirty_files`；解析 `git worktree list --porcelain`（不支持 `-z`，按空行分记录）。`same_path` 做路径归一（分隔符 / Windows 大小写 / 尾部斜杠）。`commands.rs` 加 7 个命令并在 `lib.rs` 注册，读走 `offload`、写走 `offload_write`。

**Blocked by:** 无

**Status:** ready-for-agent

- [x] `list_worktrees` 解析主 / linked / 分离 HEAD / 锁定 / 失效五类条目，`current` 标记正确
- [x] `worktree_add` 已存在分支直接检出、不存在分支从 HEAD 新建；分支已被别处检出时错误原文透传
- [x] `worktree_remove` 拒绝脏工作树、`force` 成功、拒绝当前工作树与锁定工作树
- [x] `worktree_lock` / `worktree_unlock` 往返，原因可空
- [x] `worktree_prune` 清掉目录已被删除的失效条目
- [x] `worktree_dirty_files` 查的是**目标**工作树，不影响当前仓库；目录不存在返回空
- [x] `common_dir` 在主仓与 linked worktree 下都解析正确

## Comments

- 2026-11-26 完成。`cargo test` 94 passed / 1 ignored。
