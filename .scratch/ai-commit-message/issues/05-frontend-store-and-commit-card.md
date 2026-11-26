# 05 — 前端：ai store 与提交卡片「生成 / 停止 / 撤销」

**What to build:** 用户可触达的生成入口。

`src/stores/ai.ts`（新 zustand store）：
- 状态：`config: AiConfigView | null`、`status: "idle" | "streaming"`、`error: AiError | null`、
  `requestId: number`
- `hydrate()` → `ipc.getAiConfig()`；`saveConfig(...)`、`testConnection()`、`clearKey()`
- `generate({ amend, onDelta })`：`++requestId`，绑定 `Channel` 回调把 `delta` 交给 `onDelta`，
  `error` 落到 `error` 并 toast，`done` 复位 `status`
- `cancel()` → `ipc.cancelAiGeneration(requestId)`
- **不碰** `repo` store 的 `writeBusy` / `markWrite` / `refresh`

`src/components/StagePanel.tsx` 提交卡片：
- 标题行右侧加 ghost 按钮：`Sparkles` +「生成」；`status === "streaming"` 时变 `LoaderCircle` +「停止」
- 生成前快照 `message`；成功后「撤销生成」恢复；失败立即恢复并 toast
- 生成中 textarea `readOnly`，`Ctrl+Enter` 不触发提交
- 禁用：无已暂存改动且非 amend；AI 未启用 / 未配置时禁用并给 tooltip 指向设置

`src/App.tsx`：在既有 `hydrate()` 链后补 `useAi.getState().hydrate()`

`src/stores/ai.test.ts`：打桩 `ipc`，覆盖流式拼接 / 取消 / 错误 / 未配置

**Blocked by:** 04

**Status:** done

- [x] 点「生成」后 textarea 被流式内容逐步替换，按钮变「停止」
- [x] 「停止」后不再追加文本，状态回到 idle
- [x] 「撤销生成」恢复生成前的草稿；未生成过时该入口不出现
- [x] 生成失败恢复原草稿并给错误 toast
- [x] 无暂存改动且未勾 amend 时按钮禁用
- [x] AI 未启用时按钮禁用，tooltip 指向设置
- [x] 生成中 `Ctrl+Enter` 不提交
- [x] `pnpm test` 全绿；`pnpm build` 类型检查通过

**Comments**
- 2026-11-26 完成。`generate()` 返回 `"ok" | "cancelled" | "error"` 而不是布尔：调用方要区分「停止（保留已生成文本）」与「失败（恢复原草稿）」。
- 撤销快照保留**最早**那份：连续生成且用户没动过手时，「撤销」回到用户自己写的东西，而不是上一次 AI 的产出；用户一编辑 `onChange` 就清掉快照。
- 与计划的一处偏差：AI 未配置时按钮**不禁用**，点击直接打开设置——否则这个功能没有发现入口。
- 单测 11 条（`src/stores/ai.test.ts`），含迟到推送丢弃、取消不写 error、`aiReady` / `aiErrorText` 纯函数。
