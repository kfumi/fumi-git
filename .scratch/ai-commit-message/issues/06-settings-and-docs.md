# 06 — 前端：设置对话框 AI 区 + 文档

**What to build:** 让用户能配置 AI，并把规则写进设计规范。

`src/components/SettingsDialog.tsx` 新增 `AiSection`（放在「大小」之后；`ScaleSection` 的 `pb-5`
让给新末节）：
- 启用（复选框）/ 服务商（select：Anthropic / OpenAI 兼容）/ Base URL（input，placeholder 显示
  该服务商默认端点）/ 模型（input + datalist）/ 语言（自动 / 中文 / English）
- API Key（`type="password"` +「保存」+「测试连接」+「清除」），已保存时显示「已保存」状态
- 本区**保留显式保存**，是「设置即时生效无保存按钮」的唯一例外
- 未启用时其余字段置灰

文档：
- `docs/design/ui-spec.md` §4 增补：提交卡片「生成」按钮与撤销、AI 设置区（含保存按钮例外）、
  流式输出时输入框的只读态与停止按钮
- `README.md` 功能列表增一条；「本地优先」处补一句「AI 功能默认关闭，密钥存系统凭据库」

**Blocked by:** 05

**Status:** done

- [x] 设置里能保存 provider / base_url / model / language，重开设置仍在
- [x] 保存 key 后显示「已保存」，「清除」后回到未保存态
- [x] 「测试连接」成功给成功提示，失败给结构化错误（401 / 网络 / 其它）
- [x] 未启用时其余字段置灰
- [x] ui-spec 与 README 已更新
- [x] `pnpm build` 通过

**Comments**
- 2026-11-26 完成。`AiSection` 放在「大小」之后（原 `ScaleSection` 的 `pb-5` 让给它）；切换服务商时把模型重置为该家默认，避免留下另一家的模型名。
- 文档：ui-spec §4 增补两条（提交卡片生成/停止/撤销、AI 设置区与保存按钮例外）、README 功能列表与架构图、AGENTS.md 增「AI 唯一入口」边界。
- 未验证：真实服务商的端到端（需要用户自己的密钥）。回环测试已覆盖 SSE 解析与错误分类，剩余风险只在服务商实际返回格式上。
