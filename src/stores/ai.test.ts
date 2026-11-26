// ai store 单测：打桩 IPC（与 repo.test.ts 同一姿势），只测状态流转。
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AiChunk, AiConfigView } from "../lib/types";

vi.mock("../lib/ipc", () => {
  const ipcMock = {
    getAiConfig: vi.fn(),
    setAiConfig: vi.fn(),
    testAiConnection: vi.fn(),
    generateCommitMessage: vi.fn(),
    cancelAiGeneration: vi.fn(),
  };
  return {
    ipc: ipcMock,
    asAiError: async (e: unknown) =>
      e && typeof e === "object" && "kind" in e
        ? e
        : { kind: "Api", message: String(e) },
  };
});

const { ipc } = (await import("../lib/ipc")) as unknown as {
  ipc: Record<string, ReturnType<typeof vi.fn>>;
};
const { aiErrorText, aiReady, useAi } = await import("./ai");

const VIEW: AiConfigView = {
  enabled: true,
  provider: "anthropic",
  base_url: "",
  model: "claude-sonnet-5-5",
  language: "auto",
  has_key: true,
};

/** 让 generateCommitMessage 按脚本逐条推 chunk，然后 resolve / reject */
function scriptChunks(chunks: AiChunk[], rejectWith?: unknown) {
  ipc.generateCommitMessage.mockImplementation(
    async (_id: number, _amend: boolean, onChunk: (c: AiChunk) => void) => {
      for (const c of chunks) onChunk(c);
      if (rejectWith !== undefined) throw rejectWith;
    },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  useAi.setState({
    config: null,
    status: "idle",
    error: null,
    requestId: 0,
    truncated: false,
  });
});

describe("ai store", () => {
  it("hydrate 读取配置；失败时保持 null 不抛", async () => {
    ipc.getAiConfig.mockResolvedValue(VIEW);
    await useAi.getState().hydrate();
    expect(useAi.getState().config).toEqual(VIEW);

    ipc.getAiConfig.mockRejectedValue(new Error("boom"));
    await useAi.getState().hydrate();
    expect(useAi.getState().config).toEqual(VIEW); // 保留上一次成功的结果
  });

  it("流式增量按顺序回调，结束后回到 idle", async () => {
    ipc.getAiConfig.mockResolvedValue(VIEW);
    await useAi.getState().hydrate();
    scriptChunks([
      { type: "meta", files: 3, truncated: false },
      { type: "delta", text: "feat: " },
      { type: "delta", text: "新增" },
      { type: "delta", text: "筛选" },
      { type: "done" },
    ]);

    const got: string[] = [];
    const outcome = await useAi.getState().generate(false, (t) => got.push(t));

    expect(outcome).toBe("ok");
    expect(got.join("")).toBe("feat: 新增筛选");
    expect(useAi.getState().status).toBe("idle");
    expect(useAi.getState().error).toBeNull();
    expect(ipc.generateCommitMessage).toHaveBeenCalledWith(1, false, expect.any(Function));
  });

  it("meta 的截断标记落到 store", async () => {
    scriptChunks([
      { type: "meta", files: 40, truncated: true },
      { type: "delta", text: "x" },
      { type: "done" },
    ]);
    await useAi.getState().generate(false, () => {});
    expect(useAi.getState().truncated).toBe(true);
  });

  it("error chunk 记到 error 并返回 false", async () => {
    scriptChunks([
      { type: "error", kind: "Auth", message: "invalid key" },
    ]);
    const outcome = await useAi.getState().generate(false, () => {});
    expect(outcome).toBe("error");
    expect(useAi.getState().error).toEqual({ kind: "Auth", message: "invalid key" });
    expect(useAi.getState().status).toBe("idle");
  });

  it("invoke 拒绝（命令层抛错）也归为 error", async () => {
    scriptChunks([], { kind: "NotConfigured", message: "未启用" });
    const outcome = await useAi.getState().generate(false, () => {});
    expect(outcome).toBe("error");
    expect(useAi.getState().error).toMatchObject({ kind: "NotConfigured" });
  });

  it("用户主动停止不算错误：不写 error、已生成的文本保留", async () => {
    scriptChunks([
      { type: "delta", text: "feat: 半截" },
      { type: "error", kind: "Cancelled", message: "已停止生成" },
    ]);
    const got: string[] = [];
    const outcome = await useAi.getState().generate(false, (t) => got.push(t));
    expect(outcome).toBe("ok"); // 停止视作正常收尾，调用方保留部分文本
    expect(useAi.getState().error).toBeNull();
    expect(got.join("")).toBe("feat: 半截");

    // 命令层以 Cancelled 拒绝时同样不写 error，且返回 cancelled
    scriptChunks([], { kind: "Cancelled", message: "已停止生成" });
    const cancelled = await useAi.getState().generate(false, () => {});
    expect(cancelled).toBe("cancelled");
    expect(useAi.getState().error).toBeNull();
  });

  it("cancel 只在生成中发命令", async () => {
    await useAi.getState().cancel();
    expect(ipc.cancelAiGeneration).not.toHaveBeenCalled();

    useAi.setState({ status: "streaming", requestId: 7 });
    await useAi.getState().cancel();
    expect(ipc.cancelAiGeneration).toHaveBeenCalledWith(7);
  });

  it("reset 让进行中的请求失效并停掉它（换仓库时用）", async () => {
    ipc.cancelAiGeneration.mockResolvedValue(undefined);
    useAi.setState({ status: "streaming", requestId: 3, truncated: true, error: null });

    useAi.getState().reset();

    expect(useAi.getState().status).toBe("idle");
    expect(useAi.getState().truncated).toBe(false);
    // requestId 必须推进：否则旧请求的迟到推送仍会写进新仓库的草稿
    expect(useAi.getState().requestId).toBe(4);
    expect(ipc.cancelAiGeneration).toHaveBeenCalledWith(3);
  });

  it("reset 在空闲时不动 requestId", () => {
    useAi.setState({ status: "idle", requestId: 5 });
    useAi.getState().reset();
    expect(useAi.getState().requestId).toBe(5);
    expect(ipc.cancelAiGeneration).not.toHaveBeenCalled();
  });

  it("新一轮生成丢弃上一轮的迟到推送", async () => {
    let pushFirst: ((c: AiChunk) => void) | null = null;
    let resolveSecond: (() => void) | null = null;
    ipc.generateCommitMessage.mockImplementation(
      async (_id: number, _amend: boolean, onChunk: (c: AiChunk) => void) => {
        if (pushFirst === null) {
          pushFirst = onChunk;
          return; // 第一轮立刻结束（模拟取消 / 快速完成）
        }
        // 第二轮挂起，等测试放行
        await new Promise<void>((r) => (resolveSecond = r));
      },
    );

    const got: string[] = [];
    await useAi.getState().generate(false, (t) => got.push(t)); // 第一轮：requestId = 1
    const second = useAi.getState().generate(false, (t) => got.push(t)); // 第二轮：requestId = 2
    expect(useAi.getState().status).toBe("streaming");

    // 第一轮的迟到推送：requestId 已推进，不应进入回调
    pushFirst!({ type: "delta", text: "stale" });
    expect(got).toEqual([]);

    resolveSecond!();
    await second;
    expect(got).toEqual([]);
  });

  it("saveConfig / testConnection 的成功与失败", async () => {
    ipc.setAiConfig.mockResolvedValue({ ...VIEW, has_key: false });
    const saved = await useAi.getState().saveConfig(
      {
        enabled: true,
        provider: "openai",
        base_url: "",
        model: "gpt-4.1",
        language: "en",
      },
      "sk-x",
    );
    expect(saved).toBe(true);
    expect(useAi.getState().config?.has_key).toBe(false);

    ipc.setAiConfig.mockRejectedValue({ kind: "NotConfigured", message: "凭据库不可用" });
    const failed = await useAi.getState().saveConfig(
      { enabled: true, provider: "openai", base_url: "", model: "gpt-4.1", language: "en" },
      "sk-x",
    );
    expect(failed).toBe(false);
    expect(useAi.getState().error?.message).toContain("凭据库不可用");

    ipc.testAiConnection.mockResolvedValue(undefined);
    expect(await useAi.getState().testConnection()).toBe(true);
    expect(useAi.getState().status).toBe("idle");

    // 测试可以带未保存的表单值：测的应是眼前这套，而不是磁盘上那套
    const draft = {
      enabled: true,
      provider: "openai" as const,
      base_url: "http://localhost:11434/v1",
      model: "qwen3",
      language: "zh" as const,
    };
    await useAi.getState().testConnection(draft, "sk-draft");
    expect(ipc.testAiConnection).toHaveBeenLastCalledWith(draft, "sk-draft");

    ipc.testAiConnection.mockRejectedValue({ kind: "Network", message: "超时" });
    expect(await useAi.getState().testConnection()).toBe(false);
    expect(useAi.getState().error?.kind).toBe("Network");
  });

  it("clearError 清掉上一次失败", () => {
    useAi.setState({ error: { kind: "Auth", message: "bad" } });
    useAi.getState().clearError();
    expect(useAi.getState().error).toBeNull();
  });
});

describe("aiReady / aiErrorText", () => {
  it("需要启用 + 密钥 + 模型三者齐备", () => {
    expect(aiReady(VIEW)).toBe(true);
    expect(aiReady({ ...VIEW, enabled: false })).toBe(false);
    expect(aiReady({ ...VIEW, has_key: false })).toBe(false);
    expect(aiReady({ ...VIEW, model: "  " })).toBe(false);
    expect(aiReady(null)).toBe(false);
  });

  it("未配置与无改动的文案不加「生成失败」前缀", () => {
    expect(aiErrorText({ kind: "NotConfigured", message: "未启用" })).toBe("未启用");
    expect(aiErrorText({ kind: "NoStagedChanges", message: "没改动" })).toBe("没改动");
    expect(aiErrorText({ kind: "Auth", message: "bad key" })).toBe("生成失败：bad key");
    expect(aiErrorText({ kind: "Cancelled", message: "x" })).toBe("已停止生成");
  });
});
