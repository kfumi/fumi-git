# FumiGit — Agent 指南

## Agent skills

### Issue tracker

本地 markdown：spec 与工单以文件形式存于 `.scratch/<feature-slug>/`。See `docs/agents/issue-tracker.md`.

### Triage labels

默认五角色词汇（`needs-triage` / `needs-info` / `ready-for-agent` / `ready-for-human` / `wontfix`），在本地跟踪器中体现为文件顶部 `Status:` 行。See `docs/agents/triage-labels.md`.

### Domain docs

Single-context：根 `CONTEXT.md` + `docs/adr/`（按需惰性创建）。See `docs/agents/domain.md`.

## 项目速览

- 面向开发者的开源 Git 可视化客户端；**提交图谱是主角**，其它功能围绕它组织。
- Tauri 2（Rust 后端 + React 19 前端）；**git CLI 是唯一 Git 后端**（spawn + porcelain 解析，禁止引入 libgit2/gitoxide 作为行为源）。
- 首发平台 Windows；代码保持平台中立（不写死路径分隔符与平台专属 API）。
- 设计令牌与布局定稿：`docs/design/ui-spec.md`（变体 A 三栏工作台，2026-11「墨与朱砂」视觉基线 + 2026-12 增补）。
- 领域术语与不变量：`CONTEXT.md`。
- 命名：目录/仓库 `fumi-git`，应用名 `FumiGit`，Rust 包 `fumi-git`（lib 名 `fumi_git_lib`），identifier `com.fumigit.app`。

## 常用命令

```bash
pnpm install        # 用 pnpm，勿用 npm/yarn
pnpm tauri dev      # 桌面开发运行（默认端口 1422）
pnpm dev:app        # 同上，但支持 FUMIGIT_DEV_PORT 换端口避开本地多项目冲突
pnpm build          # 前端构建，含 tsc 类型检查（无独立 typecheck 脚本，也无 ESLint/Prettier）
pnpm test           # 前端单测（vitest run）：graph / lib / stores 纯函数
cargo test          # 在 src-tauri/ 下：真实 git + tempfile 构造夹具仓库，不 mock git
```

- 性能验收夹具大仓库：`scripts/gen-perf-repo.sh <目标目录> [提交数]`（git fast-import 生成）。
- 应用图标改后需重新生成全套尺寸：`pnpm tauri icon docs/design/brand/app-icon.png`。

## 架构边界

- **Git 唯一入口：`src-tauri/src/git.rs`**。所有 Git 读写都 spawn 真实 git 进程、解析 porcelain 输出（由此继承用户 gitconfig/hooks/credential helper）；禁止引入 libgit2/gitoxide 作为行为源。
- **AI 唯一入口：`src-tauri/src/ai.rs`**。网络调用只在这里；提示词构造 / 请求组装 / SSE 解析 / 错误分类一律纯函数（`cargo test` 直测）。API 密钥只经 `src-tauri/src/secrets.rs` 存系统凭据库，**禁止写入 config.json 或回传前端**。AI 功能默认关闭，且只读：不写 git、不占 `write_lock`、不触发仓库刷新。
- **AI 冲突建议的边界**：冲突区划分归前端 `src/lib/merge3.ts`（唯一权威实现，Rust 侧没有也不该有第二套 diff3），Rust 只接收区数据并返回「选哪一侧」。建议**只进内存**（`conflictSuggestions`），用户点「应用」才由前端写一次工作区文件；**AI 永不 `git add`、永不 `--continue`**，也永不自动改变选区。
- **前端 IPC 唯一出口：`src/lib/ipc.ts`**。组件禁止直接 `invoke` 裸字符串命令。新增 Tauri 命令三处同步：`commands.rs` 定义 → `src-tauri/src/lib.rs` 的 `invoke_handler` 注册 → `ipc.ts` 加类型化包装。
- **IPC 类型契约：`src/lib/types.ts`**（与 Rust serde 结构对应；`GitError` 是 `kind/message` tagged enum，前端经 `asGitError` 规整）。`src/stores/repo.ts`（zustand）是核心仓库业务状态源；独立于单仓库的 AI 状态与命令日志抽屉分别归 `src/stores/ai.ts` 与 `src/stores/commandLog.ts`。
- **菜单与筛选单点定义**：分支 / 远程 / 提交 / 仓库 / 工作树右键菜单由 `src/lib/menus.ts` 单点构建，图谱筛选下拉由 `src/lib/filterMenu.ts` 单点构建；组件不得自带文案或重复判定禁用条件。
- **外部打开与系统集成：`src-tauri/src/open_target.rs` + `src-tauri/src/shell_integration.rs`**。打开外部编辑器 / 终端 / 文件管理器以及 Windows 资源管理器右键菜单（HKCU）均不占 `write_lock`、不触发仓库刷新。
- **图谱布局：`src/graph/layoutAlgorithm.ts` + `src/graph/lane.ts`** 纯函数（ZCode 式 branch-walk + 长边折叠）；规则以 `docs/design/ui-spec.md` 为准，改行为先改规则再改代码。

## UI / 设计

- 动任何 UI 前先读 `docs/design/ui-spec.md`（三栏工作台布局、主题令牌、图谱配色已定稿，勿自行发明样式值）；主题与强调色一律走 CSS 变量（`html[data-mode]` / `html[data-accent]`）。
- 右栏（工作文件 diff / 提交详情）默认不渲染、上下文感知显隐；侧栏宽度像素级持久化。细节见 ui-spec 的逐条增补说明。

## 已知坑

- 首发平台 Windows，但代码保持平台中立：不写死路径分隔符、不用平台专属 API。
- Vite 端口默认 1422（strictPort，被占用直接失败），可用 `FUMIGIT_DEV_PORT` 覆盖；换端口须走 `pnpm dev:app`（同时同步 tauri 的 devUrl）。`src-tauri/**` 已从 Vite watch 排除。
- 前端测试只覆盖纯逻辑（lane/refs/store）；涉及真实 git 行为的验证在 Rust 侧 `cargo test`。
