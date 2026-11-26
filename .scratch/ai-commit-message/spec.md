Status: done

# Spec：AI 提交信息生成

> 来源：2026-11-26 与用户的会话（「项目有哪些值得扩展的AI功能」→ 选定第一项「提交信息生成」）。
> 用户逐条确认：**Anthropic + OpenAI 兼容双协议**、**密钥存系统凭据库**、**流式输出**、
> **读最近提交模仿本仓库风格**、**覆盖草稿但可撤销**。

## Problem Statement

提交框（`src/components/StagePanel.tsx` 的「写」卡片）目前只有一块 textarea。用户刚写完代码，
最费神的一步是把「改了什么」压缩成一句符合本仓库风格的提交信息——要回忆改动范围、翻 diff、
还要对齐仓库既有的中英文与格式习惯。这个产品的主工作面是图谱与历史，提交信息是历史的第一公民，
质量直接决定图谱可读性。

## Solution

提交卡片标题行加一枚「生成」ghost 按钮。点击后由后端读取**已暂存改动**（`git diff --cached`）
与**最近提交 subject**，构造提示词调用模型，**流式**写回 textarea；生成中按钮变「停止」，
完成后旁边出现「撤销生成」回到生成前的草稿。

服务商支持 Anthropic Messages API 与 OpenAI 兼容 Chat Completions（自定义 base_url，可接
DeepSeek / Ollama / 任何兼容端点）。API 密钥存系统凭据库（Windows 凭据管理器 / macOS Keychain /
Linux Secret Service），`config.json` 只存 provider / model / base_url / language。
功能默认关闭。

**AI 不写 git**：生成是只读操作，不占写锁、不触发仓库刷新、不打 watcher 抑制窗口戳。
提交仍然只能由用户点按钮完成。

## User Stories

1. 作为开发者，我想在暂存改动后一键得到一条符合本仓库风格的提交信息，以便少花时间回忆改动。
2. 作为开发者，我想看到生成过程逐字出现并能随时停止，以便发现跑偏时不必等它说完。
3. 作为开发者，我想在生成不满意时一键恢复我原来写的草稿，以便不会因为试一次而丢掉输入。
4. 作为开发者，我想用自己常用的模型服务（官方 API / 兼容端点 / 本地 Ollama），以便不被迫换工具。
5. 作为开发者，我想密钥存在系统凭据库里，以便它不会随配置文件被备份或同步出去。
6. 作为开发者，我想在设置里「测试连接」，以便在真正生成前就知道 key 与端点对不对。
7. 作为开发者，我想在勾选「修正上一次提交」时也能生成，以便修正提交时同样省事。
8. 作为开发者，我想 AI 未配置时按钮给出明确指引，以便知道该去哪里开。
9. 作为开发者，我想超大 diff 被截断且有提示，以便知道生成依据并不完整。
10. 作为开发者，我想未暂存任何东西时不会被生成无意义的文案，以便不浪费时间。

## Implementation Decisions

- **协议抽象**：`build_request` 只产出 `(url, headers, body)`，两种协议共用同一套 SSE 解析入口
  （Anthropic 的 `content_block_delta.delta.text` 与 OpenAI 的 `choices[0].delta.content`）。
- **密钥**：`keyring` v3，按平台特性在 `Cargo.toml` 的 `[target.'cfg(...)'.dependencies]` 声明；
  读取顺序 keyring → 环境变量 `FUMIGIT_AI_API_KEY`（开发 / CI）→ 无。密钥永不回传前端。
- **流式传输**：Tauri 2 `Channel<AiChunk>`，是本仓库第一个流式 IPC。`AiChunk` 是 tagged enum：
  `meta`（文件数 / 是否截断）/ `delta`（增量文本）/ `done` / `error`。
- **取消**：`AppState.ai_cancels: Mutex<HashMap<u64, Arc<AtomicBool>>>`，前端每次生成递增
  `request_id`；`cancel_ai_generation` 置位后后端在下个 chunk 边界退出。
- **不占写锁**：`generate_commit_message` 走 `offload` 语义（只读 git），不碰 `write_lock`。
- **HTTP**：`reqwest` async + `rustls`（不用 native-tls，保持平台中立）；connect 15s / 总 120s。
- **取料**：`git diff --cached --raw --numstat --patch -M`，复用 `parse_show_raw_numstat_patch`
  （`git.rs` 既有解析器，`get_compare` 走同一条路径）。空仓库（unborn HEAD）下 `git diff --cached`
  仍可用；`recent_subjects` 失败时降级为空样例，不报错。
- **amend**：勾选「修正上一次提交」时，暂存区为空则以被修正提交的改动为素材（`commit_diff`）；
  暂存区非空则以暂存区为素材，提示词说明「本次修正会一并并入」。
- **覆盖语义**：生成前快照 textarea 内容；成功后「撤销生成」恢复；失败立即恢复并 toast。
- **设置**：AI 区保留显式「保存」按钮，是「设置即时生效无保存按钮」规则的唯一例外——
  密钥不可回读，错误必须立刻暴露。
- **提示词构造 / SSE 解析 / 错误分类 / 语言判定 / patch 截断** 全部是纯函数，`cargo test` 直测；
  网络壳不测。

## Testing Decisions

- Rust：`staged_diff`（M/A/D/R/二进制/空仓库）、`recent_subjects`（顺序、数量、空仓库降级）、
  `build_prompt`（含 subject / 文件清单 / 截断标记 / 无历史分支）、`build_request`（两家 URL 与
  鉴权头）、`parse_sse_line`（两家格式 + `[DONE]` + 非 data 行）、`classify_status`、`detect_language`、
  `truncate_patch`。全部走真实 git 夹具，不 mock git。
- 前端：`src/stores/ai.test.ts` 打桩 IPC，覆盖流式增量拼接 / 取消 / 错误 / 未配置。
- UI 组件不做单测（仓库既定约束）。

## Out of Scope

- 提交解释、冲突解决建议、自然语言筛选（后续批次，见会话中的功能排序）。
- 本地模型进程管理（用户自行起 Ollama，本功能只负责发请求）。
- 生成结果的仓库级缓存 / 多候选对比。
- 自动提交（永不自动提交，必须用户点击）。

## Further Notes

- 新增依赖会显著增加首次编译时间与产物体积（rustls + ring/aws-lc）。这是联网能力的必要成本。
- `keyring` 在 Linux 依赖 Secret Service；不可用时给出明确文案，不 panic。
