// AI 提交信息生成的状态（与 theme.ts / appearance.ts 同构：zustand 单点状态源）。
//
// 两条边界：
// - 这里**只管 AI**：不碰 repo store 的 writeBusy / markWrite / refresh —— 生成是只读操作，
//   打 watcher 抑制窗口戳会让用户紧接着的那次写操作漏掉自动刷新。
// - 流式文本不存进 store：它属于「当前草稿」，由提交框组件持有并通过 onDelta 写入。
//   store 只保存状态与错误，组件切换 tab 也不会丢（ChangesPanel 本就保持挂载）。
import { create } from "zustand";
import { asAiError, ipc } from "../lib/ipc";
import type { AiConfig, AiConfigView, AiError } from "../lib/types";

export type AiStatus = "idle" | "streaming" | "testing";

/** 一次生成的结果：调用方据此决定「保留已生成文本」还是「恢复原草稿」 */
export type GenerateOutcome = "ok" | "cancelled" | "error";

interface AiState {
  config: AiConfigView | null;
  status: AiStatus;
  /** 最近一次失败；成功或重新开始时清空 */
  error: AiError | null;
  /** 当前生成的请求号（0 = 从未生成） */
  requestId: number;
  /** 本次生成是否被截断（素材过大） */
  truncated: boolean;

  hydrate: () => Promise<void>;
  saveConfig: (config: AiConfig, apiKey?: string | null, clearKey?: boolean) => Promise<boolean>;
  /** 测试连接；可传未保存的表单值与临时密钥（设置页用） */
  testConnection: (config?: AiConfig, apiKey?: string | null) => Promise<boolean>;
  /** 清掉上一次的错误（打开设置 / 关闭设置时调用，避免旧红字一直挂着） */
  clearError: () => void;
  /** 仓库切换时复位：生成中的请求属于上一个仓库，不能把它的草稿带过来 */
  reset: () => void;
  /** 生成；`onDelta` 收到增量文本。 */
  generate: (amend: boolean, onDelta: (text: string) => void) => Promise<GenerateOutcome>;
  cancel: () => Promise<void>;
}

/** 已启用且已配置密钥，可以生成 */
export function aiReady(cfg: AiConfigView | null): boolean {
  return !!cfg && cfg.enabled && cfg.has_key && cfg.model.trim().length > 0;
}

/** 给用户看的失败文案（NotConfigured 直接说原因，其余加前缀） */
export function aiErrorText(e: AiError): string {
  if (e.kind === "NotConfigured" || e.kind === "NoStagedChanges") return e.message;
  if (e.kind === "Cancelled") return "已停止生成";
  return `生成失败：${e.message}`;
}

export const useAi = create<AiState>((set, get) => ({
  config: null,
  status: "idle",
  error: null,
  requestId: 0,
  truncated: false,

  hydrate: async () => {
    try {
      set({ config: await ipc.getAiConfig() });
    } catch {
      // 纯浏览器 dev / 后端不可用：保持 null，UI 按「未配置」处理
    }
  },

  saveConfig: async (config, apiKey, clearKey) => {
    try {
      const view = await ipc.setAiConfig(config, apiKey, clearKey);
      set({ config: view, error: null });
      return true;
    } catch (e) {
      set({ error: await asAiError(e) });
      return false;
    }
  },

  testConnection: async (config, apiKey) => {
    set({ status: "testing", error: null });
    try {
      await ipc.testAiConnection(config, apiKey);
      set({ status: "idle" });
      return true;
    } catch (e) {
      set({ status: "idle", error: await asAiError(e) });
      return false;
    }
  },

  generate: async (amend, onDelta) => {
    if (get().status === "streaming") return "error";
    const requestId = get().requestId + 1;
    set({ status: "streaming", error: null, requestId, truncated: false });
    try {
      await ipc.generateCommitMessage(requestId, amend, (chunk) => {
        // 迟到的推送（用户已开始新一轮）一律丢弃
        if (get().requestId !== requestId) return;
        if (chunk.type === "delta") {
          onDelta(chunk.text);
        } else if (chunk.type === "meta") {
          set({ truncated: chunk.truncated });
        } else if (chunk.type === "error") {
          // 用户主动停止不是错误：不落到 error（否则设置页会一直挂着一条红字）
          if (chunk.kind !== "Cancelled") {
            set({ error: { kind: chunk.kind, message: chunk.message } });
          }
        }
      });
      if (get().requestId === requestId) set({ status: "idle" });
      const err = get().error;
      if (err) return "error";
      return "ok";
    } catch (e) {
      const err = await asAiError(e);
      if (get().requestId === requestId) {
        set({ status: "idle", error: err.kind === "Cancelled" ? null : err });
      }
      return err.kind === "Cancelled" ? "cancelled" : "error";
    }
  },

  cancel: async () => {
    const id = get().requestId;
    if (get().status !== "streaming") return;
    try {
      await ipc.cancelAiGeneration(id);
    } catch {
      // 取消失败不阻塞 UI：用户再点一次即可
    }
  },

  clearError: () => {
    if (get().error) set({ error: null });
  },

  reset: () => {
    // 先让进行中的请求失效（推进 requestId），再停掉它并清状态。
    // 不推进 requestId 的话，旧请求的迟到推送仍会写进新的草稿。
    const { status, requestId } = get();
    set({
      status: "idle",
      error: null,
      truncated: false,
      requestId: status === "streaming" ? requestId + 1 : requestId,
    });
    // 注意：这里不能走 cancel()——它要求 status 仍是 streaming，上面已经置 idle 了
    if (status === "streaming") {
      void ipc.cancelAiGeneration(requestId).catch(() => {});
    }
  },
}));
