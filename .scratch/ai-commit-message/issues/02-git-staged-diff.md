# 02 — 后端：暂存区 diff 与最近提交 subject

**What to build:** 为提示词提供素材的两条只读取料路径。

`src-tauri/src/git.rs`：

- `staged_diff(repo) -> GitResult<StagedDiff>`，`StagedDiff { files: Vec<FileStat>, patch: String }`。
  命令：`git diff --cached --raw --numstat --patch -M`，复用既有私有解析器
  `parse_show_raw_numstat_patch`（该解析器按首个 `diff --git ` 切 patch 段，`:` 开头归 raw、
  其余归 numstat，`get_compare` 走同一条路径，可直接复用）。
- `commit_diff(repo, rev) -> GitResult<StagedDiff>`：`git show --format= --raw --numstat -M --patch <rev>`，
  供 amend 且暂存区为空时使用。rev 走既有的哈希校验。
- `recent_subjects(repo, n) -> GitResult<Vec<String>>`：`git log --format=%s -n <n> --no-merges`。
  空仓库（unborn HEAD）返回空 vec，**不报错**。

**Blocked by:** 无

**Status:** done

- [x] `staged_diff` 在夹具里覆盖 M / A / D / R 四种状态，`files` 的 status 与 old_path 正确
- [x] 二进制文件的 `binary = true`、add/del 为 0，patch 段不含该文件正文
- [x] 空仓库（unborn HEAD）下 `staged_diff` 仍能返回新增文件的 diff（git 以空树为基准）
- [x] 暂存区为空时返回空 files + 空 patch，不报错
- [x] `recent_subjects` 按新→旧返回，数量受 `n` 限制，排除合并提交
- [x] 空仓库下 `recent_subjects` 返回空 vec
- [x] `cargo test -- --test-threads=1` 全绿

**Comments**
- 2026-11-26 完成。`staged_diff` / `commit_diff` 都返回 `DiffSource { files, patch }`，复用既有私有解析器 `parse_show_raw_numstat_patch`（与 `get_compare` 同一条路径，已核实不依赖 `show` 头）。`recent_subjects` 返回 `Vec<String>` 且**不返回 Result**：取不到历史只影响风格样例，不该阻断生成。
- 单测 7 条：四状态同屏、二进制标记且 patch 不含正文、空 index 非错误、unborn HEAD 仍能拿到新增文件 patch、`commit_diff` 单提交、非十六进制 rev 被拒、subject 新→旧且排除合并提交 + 空仓库返回空。
