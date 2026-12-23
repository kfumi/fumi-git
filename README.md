<div align="center">
  <img src="src-tauri/icons/128x128@2x.png" alt="FumiGit" width="96">
  <h1>FumiGit</h1>
  <p>面向开发者的开源 Git 桌面客户端 —— <b>提交图谱是主角</b>，图形是第一操作面，其余功能围绕它组织。</p>
  <p>
    <img alt="license" src="https://img.shields.io/badge/license-Apache--2.0-blue.svg">
    <img alt="platform" src="https://img.shields.io/badge/platform-Windows-0078D4.svg">
    <img alt="tauri" src="https://img.shields.io/badge/Tauri-2-24C8DB.svg">
    <img alt="git" src="https://img.shields.io/badge/backend-git%20CLI-F05032.svg">
  </p>
</div>

- **形态**：Tauri 2 桌面应用（Rust 后端 + React 19 前端）
- **Git 接入**：`git` CLI 是唯一后端（spawn 子进程 + porcelain 解析），行为与你本机的 git 完全一致
- **本地优先**：不绑定任何账号或云服务，直接打开本地仓库目录即可使用。AI 辅助功能**默认关闭**，开启后密钥仅存系统凭据库（不进配置文件）
- **首发平台**：Windows（架构保持平台中立，跨平台只差打包层）
- **许可**：Apache-2.0

---

## 界面

提交图谱 + 提交详情 + 语法高亮 Diff 同屏（下图均为 FumiGit 自身仓库的真实运行界面）。

![FumiGit 深色主题：提交图谱、提交详情与文件 Diff](docs/screens/01-graph-commit-detail.png)

读图要点：

- **顶部工作台**：多仓库标签页栏 + 动作工具栏（仓库切换、分支下拉、拉取 / 分裂推送 / 抓取、`Ctrl+K` 命令面板、外部程序打开、Reflog、命令日志、主题与设置）+ 下推 git 的多维筛选栏（分支 / 提交者 / 日期 / 路径 + 搜索）
- **左栏（侧栏）**：分支（按 `/` 自动分组折叠）、工作树（`git worktree`）、贮藏（stash）、标签与远程，支持像素级拖拽调宽
- **中栏（主角）**：「改动 / 历史」双 tab；历史页为 Canvas 提交图谱与行内元信息（提交信息 / 引用徽章 / 作者 / 绝对时间 / 短哈希）
- **右栏（上下文感知）**：默认收起；选中提交后展示提交详情与变更文件列表，点击文件在下半区展开多 tab Diff（支持行内 / 并排、词级差异、语法高亮与忽略空白）

### 浅色主题与实时 Git 命令日志

<details open>
<summary>浅色主题（深色 / 浅色 / 跟随系统三态切换，另提供 6 套强调色预设）</summary>

![FumiGit 浅色主题](docs/screens/02-graph-light.png)

</details>

<details>
<summary>底部 Git 命令日志抽屉（Ctrl+` 呼出，实时展示每次 spawn 的真实 git 命令、耗时与退出码）</summary>

![FumiGit Git 命令日志抽屉](docs/screens/03-command-log.png)

</details>

---

## 为什么又造一个 Git 客户端

大多数 Git GUI 把「文件列表」当第一操作面，历史被塞进二级视图；另一些重写 Git 实现（libgit2 等），行为和你在终端里用的 git 并不完全一致，遇到 hook、credential helper、LFS、签名、属性文件时就会露馅。

FumiGit 的两条硬约束：

1. **图谱优先**。历史、图谱、分支拓扑是主工作面，文件列表作为工作区与提交详情的一部分围绕它组织。
2. **不重写 Git**。所有读写都是 spawn 真实 `git` 进程、解析 porcelain 输出。`core.hooksPath`、自定义 filters、`~/.gitconfig`、SSH agent、credential helper 全部天然生效 —— 因为用的就是你的 git。

---

## 功能

### 提交图谱与历史检索

- 全分支提交图谱（侧栏可见的本地 / 远程 / 标签引用），ZCode 式 branch-walk 逐行连接槽布局，多分支仓库不膨胀
- 按 `--date-order` 排序（保持父子拓扑且按提交时间倒序），跨度 `>= 30` 行的长边自动折叠为可点击跳转的同色 `↓`/`↑` 箭头
- 下推 git 的多维筛选：**分支 / 提交者 / 日期 / 文件或目录路径**，叠加当前页过滤、全量提交信息搜索（`--grep`）与代码内容 Pickaxe 搜索（`-S` 固定串 / `-G` 正则）
- **单文件历史**（`git log --follow` 跨重命名跟踪）、**任意两提交 / 与 HEAD 比较**、按短哈希直达定位、GPG / SSH 提交签名校验展示
- 侧栏分支与远程按 `/` 前缀折叠成文件夹，点击引用自动跳到历史 tab 并定位 tip 提交

### 工作区与 Diff 增强

- 「改动 / 历史」双 tab；已暂存 / 未暂存分组可折叠，支持 Ctrl 多选、Shift 范围选择与右键批量操作
- **增强 Diff 视图**：行内 / 并排（Split）切换、词级差异高亮、多语言语法高亮、忽略空白（`-w`）
- **局部暂存与丢弃**：支持按 **Hunk** 或按**单行 / 多行**进行暂存、取消暂存与丢弃改动
- **二进制 Diff 视图**：图片前后对比预览与二进制文件体积元信息展示
- 丢弃改动覆盖四种粒度（未暂存、已暂存、已暂存新增、全部含未跟踪文件）；支持修正上一次提交（`amend`）、跳过校验（`--no-verify`）与右键快捷加入 `.gitignore`

### 分支、标签、远程与贮藏

- 新建 / 检出 / 重命名 / 删除分支，删除前校验未合并提交数；支持删除本地时可选同步删远程、删除远程时可选同步删已合入的本地分支
- 合并（支持默认 / `--no-ff` / `--squash`）、变基（rebase）、reset（soft / mixed / hard）
- 标签创建 / 删除 / 推送（含删除远程标签与推送全部标签）
- 远程仓库管理（添加 / 修改 URL / 重命名 / 移除）、多远程分裂推送按钮、一键复制远程 Git 地址
- 贮藏（stash）push / list / diff / apply / pop / drop

### 工作树（Worktree）

- 侧栏列出仓库的全部 `git worktree`（目录 / 分支 / 当前 / 锁定 / 失效），点击即切换过去
- 新建（已存在的分支直接检出，不存在的从当前 HEAD 创建）、移除、锁定 / 解锁、清理失效条目
- 移除前检查**目标**工作树是否脏，有未提交改动时列出文件并要求显式强制
- 在 linked worktree 里自动刷新同样有效（同时监听 `gitdir`、`common_dir` 与工作区目录）

### 历史改写、后悔药与冲突解决

- **交互式变基（Interactive Rebase）**：可视化编排 `pick` / `reword` / `squash` / `fixup` / `drop`
- **操作记录（Reflog 后悔药）**：浏览 HEAD / 分支移动历史，快速检出、建分支或重置恢复误操作
- 拣选（cherry-pick，空提交可 skip 或 keep）、反转提交（revert）、撤销上一次提交（Undo Commit：软重置到父提交，改动保留在暂存区）
- **独立三方冲突解决弹窗**：base / ours / theirs 并排逐块取舍、整文件采用我方 / 对方、写回工作区、继续 / 中止进行中的合并或变基，支持用外部编辑器打开手动编辑

### 工作台效率与集成

- **多仓库标签页**：同时打开多个仓库，切换时保留各自的滚动位置、筛选条件与提交草稿；支持克隆远程仓库与初始化本地仓库
- **快速命令面板（`Ctrl+K`）**：一键切换仓库、检出分支、触发 Git 操作、外部打开或切换主题
- **Git 命令日志抽屉（`Ctrl+\``）**：透明展示每次执行的真实 `git` 命令、耗时、退出码与 stderr，支持过滤失败项与复制命令
- **外部程序打开与系统集成**：一键用 VS Code / Cursor / File Explorer / Terminal / Git Bash 打开当前仓库、工作树或定位指定文件；支持 Windows 资源管理器右键「用 FumiGit 打开」（安装钩子 + 设置内即时开关，无需管理员权限）与命令行传参直达仓库
- **自动更新与多平台发布**：内置 `tauri-plugin-updater` 签名校验自动更新（设置 → 关于 → 检查更新），配置 GitHub Actions 多平台打包（Windows / macOS / Linux）
- **仓库配置中心**：在设置内直接配置当前仓库的提交身份（`user.name` / `user.email`）、编辑 `.gitignore` 与预览已启用的 Git Hooks

### AI 辅助（默认关闭，可选接入）

- **AI 生成提交信息**：根据已暂存改动与仓库最近提交风格流式生成提交信息，可随时停止；生成前自动快照草稿，支持一键「撤销生成」
- **AI 冲突解决建议**：为每个冲突区给出取舍建议与理由，支持逐区采纳、整文件应用及多文件串行批量生成（单文件失败不影响其他文件）
- **只出建议、不写 git**：提交信息只写输入框、不自动提交；冲突建议先进内存，用户确认「应用」后才写工作区文件，永不自动 `git add` 或 `--continue`，也不占写锁、不触发仓库刷新
- 支持 **Anthropic Messages API** 与 **OpenAI 兼容端点**（可接 DeepSeek / Ollama 等）；API 密钥仅存系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），不进配置文件

### 外观与环境

- 深色 / 浅色 / 跟随系统三态主题 + 6 套强调色预设，CSS 变量驱动
- 界面 / 等宽字体预设、字号比例与 WebView 整体缩放（`Ctrl+=` / `Ctrl+-` / `Ctrl+0`）
- 监听 `.git` 与工作区：终端或其他工具改动仓库后自动刷新（500ms 防抖）
- 侧栏宽度像素级拖拽并持久化，右栏按上下文自动显隐

---

## 常用快捷键

| 快捷键 | 功能 |
| --- | --- |
| `Ctrl+K` | 打开 / 关闭快速命令面板 |
| `Ctrl+\`` | 展开 / 收起 Git 命令日志抽屉 |
| `Ctrl+Enter` | 提交已暂存改动（提交框聚焦时） |
| `Ctrl+=` / `Ctrl+-` / `Ctrl+0` | 放大 / 缩小 / 还原界面缩放 |
| `Escape` | 关闭当前弹窗、菜单或命令面板 |

---

## 架构

```
React 19 前端（src/）
  components/         UI（Sidebar / GraphList / StagePanel / DiffView / MergeView3 / CommandPalette …）
  stores/             zustand 状态源：repo.ts（核心业务） / ai.ts（AI 配置与流） / commandLog.ts（命令日志）
  graph/              layoutAlgorithm.ts（ZCode 式 branch-walk + 长边折叠） / lane.ts（适配与几何，纯函数）
  lib/                ipc.ts（IPC 唯一出口） / types.ts（类型契约） / merge3.ts（唯一权威 diff3）
                      menus.ts & filterMenu.ts（菜单与筛选单点定义） / patch.ts & wordDiff.ts & syntax.ts
         │ invoke
         ▼
Rust 后端（src-tauri/src/）
  commands.rs         Tauri 命令层、参数校验、write_lock 写协调与 GitError 规整
  git.rs              git 子进程封装与 porcelain 解析（唯一 Git 入口）
  ai.rs               AI 提示词 / SSE 解析 / 流式 HTTP（纯函数可测）
  secrets.rs          API 密钥 → 系统凭据库
  watcher.rs          gitdir / common_dir / root 三路径监听 → repo-changed 事件
  open_target.rs      外部编辑器 / 终端 / 文件管理器打开
  shell_integration.rs Windows 资源管理器右键集成与启动路径参数解析
  config.rs           应用配置与最近仓库持久化
```

两条核心边界，改代码前先看：

- **Git 只能从 `src-tauri/src/git.rs` 进入**。所有读写走真实 git 进程 + porcelain 解析，不引入 libgit2 / gitoxide 作为行为源。
- **前端只能从 `src/lib/ipc.ts` 调用后端**。组件不直接 `invoke` 裸字符串。新增命令三处同步：`commands.rs` 定义 → `lib.rs` 注册 `invoke_handler` → `ipc.ts` 加类型化包装；数据结构在 `src/lib/types.ts`。

---

## 开发

```bash
pnpm install
pnpm tauri dev      # 桌面开发运行（默认端口 1422）
pnpm dev:app        # 同上，支持 FUMIGIT_DEV_PORT 换端口避开本地冲突
pnpm build          # 前端构建（含 tsc 类型检查）
pnpm tauri build    # 桌面端打包（Windows）
```

改完图标源文件（`docs/design/brand/app-icon.png`）后重新生成全套尺寸：

```bash
pnpm tauri icon docs/design/brand/app-icon.png
```

### 测试

```bash
pnpm test           # 前端单测（vitest）：图谱 lane / merge3 / patch / menus / store 纯逻辑
cargo test          # 在 src-tauri/ 下：真实 git + tempfile 构造夹具仓库，不 mock git
```

前端测试只覆盖纯逻辑；涉及真实 git 行为的验证一律在 Rust 侧，用真实仓库跑。

### 性能验收

大仓库图谱性能用生成的夹具仓库验收（`git fast-import`）：

```bash
scripts/gen-perf-repo.sh <目标目录> [提交数]
```

---

## 文档

- [领域模型](CONTEXT.md) —— 核心术语、架构边界与不变量
- [UI 设计规范](docs/design/ui-spec.md) —— 三栏工作台布局、主题令牌、图谱配色与交互基元
- [发布与签名指南](docs/release.md) —— 多平台 GitHub Actions 打包、更新签名密钥配置与 Windows 右键集成
- [Agent 开发指南](AGENTS.md) —— 常用命令、架构边界与协作约定
- UI 原型全量归档（含落选变体）：分支 `prototype/ui-variants`

---

## 路线

v0.1 已打通日常开发全链路：多仓库标签页 → 提交图谱与多维筛选 → 增强 Diff（并排 / 词级 / 语法高亮 / 局部暂存）→ 分支 / 标签 / 远程 / 工作树 / 贮藏 → 交互式变基 / Reflog / 三方冲突解决 → 可选 AI 辅助。

计划中（按优先级）：

- 大仓库虚拟滚动与图谱渲染性能持续收敛
- Submodule 与 Git LFS 状态展示

---

## 参与

Issue 和 PR 都欢迎。动手前建议先读 [AGENTS.md](AGENTS.md)（架构边界与项目约定）、[CONTEXT.md](CONTEXT.md)（领域术语与不变量）和 [UI 设计规范](docs/design/ui-spec.md)（改 UI 前必读，勿自行发明样式值）。

## 许可

Apache-2.0
