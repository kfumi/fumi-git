# 03 — 侧栏「工作树」分区

**What to build:** 侧栏在分支之后、贮藏之前新增「工作树」分区：复用 `SectionHeader`（分区 id `worktrees`，折叠状态走既有 `fumigit.sidebar-collapsed-sections`，无需新键），`+` 动作打开新建对话框。行组件 `WorktreeRow`（仿 `BranchRow`，h-7）：文件夹图标 + 目录名 + 等宽分支名 + 锁定 / 失效徽章；当前工作树用 `--accent-soft` 底 + 左缘 2px 朱砂条。左键点击切到该工作树（当前行无动作），右键呼出 `worktreeMenu`。store 增 `worktrees`、`refreshWorktrees`、`openWorktree`。

**Blocked by:** 01（IPC 命令）、02（自动刷新）

**Status:** ready-for-agent

- [x] 分区位置、标题计数、折叠与 `+` 按钮符合 ui-spec
- [x] 当前工作树高亮；锁定 / 失效徽章带 tooltip
- [x] 点击非当前行切换仓库；点击当前行不重开
- [x] `refresh` 拉入工作树列表；`worktrees` watcher 分类只触发 `refreshWorktrees`
- [x] 空态「暂无工作树」

## Comments

- 2026-11-26 完成。
