# 04 — 新建工作树对话框与菜单动作

**What to build:** 独立组件 `WorktreeDialog`（不走 DialogHost：需两个输入字段）：分支（本地分支 datalist + 「已存在直接检出 / 不存在则新建」说明）、路径（默认同级 `<仓库名>-<分支 slug>`，可浏览选择）、「建好后打开」勾选；即时校验分支名、分支被别处检出、路径为空。`menus.ts` 增 `worktreeMenu`（打开 / 复制路径 / 锁定 / 解锁 / 移除；失效条目只剩清理）与本地分支菜单的「在新建工作树中检出…」。store 增 `createWorktreeFlow` / `removeWorktreeFlow` / `lockWorktreeFlow` / `unlockWorktree` / `pruneWorktreesFlow`。

**Blocked by:** 01, 03

**Status:** ready-for-agent

- [x] 对话框两个字段、预填、浏览、即时校验、错误行
- [x] 新建成功 → toast + 刷新列表 → 按勾选切换
- [x] 移除：脏则列文件 + 强制移除；锁定要求先解锁；当前工作树拒绝
- [x] 清理失效条目：空态提示 / 列出待清理路径后执行
- [x] 菜单分组与禁用符合 ui-spec（危险项沉底）

## Comments

- 2026-11-26 完成。
