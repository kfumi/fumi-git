import { describe, expect, it } from "vitest";
import { shouldUseGraphWorker, WORKER_THRESHOLD } from "./useGraphLayout";

describe("useGraphLayout", () => {
  it("keeps small commit lists synchronous below or at threshold", () => {
    expect(shouldUseGraphWorker(0)).toBe(false);
    expect(shouldUseGraphWorker(WORKER_THRESHOLD)).toBe(false);
  });

  it("falls back to synchronous mode when Worker is unavailable (jsdom/node)", () => {
    // Vitest 默认无全局 Worker，大批量应优雅回退同步而不是抛错
    const hasGlobalWorker = typeof Worker !== "undefined";
    expect(shouldUseGraphWorker(WORKER_THRESHOLD + 50)).toBe(hasGlobalWorker);
  });
});
