import { describe, expect, it } from "vitest";
import {
  classifyUpdaterError,
  computeProgress,
  formatBytes,
  shouldShowUpdateCard,
  shouldTriggerAutoCheck,
} from "./updater";

describe("updater helpers", () => {
  it("formats byte sizes cleanly", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(-10)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(1536)).toBe("1.5 KB");
    expect(formatBytes(12 * 1024 * 1024)).toBe("12.0 MB");
    expect(formatBytes(128 * 1024 * 1024)).toBe("128 MB");
  });

  it("computes clamped download progress", () => {
    expect(computeProgress(0, null)).toBeNull();
    expect(computeProgress(100, 0)).toBeNull();
    expect(computeProgress(50, 200)).toBe(25);
    expect(computeProgress(300, 200)).toBe(100);
    expect(computeProgress(-5, 200)).toBe(0);
  });

  it("classifies updater errors into Chinese user-facing messages", () => {
    expect(classifyUpdaterError("Updater pubkey is empty")).toContain("公钥");
    expect(classifyUpdaterError("signature verification failed")).toContain("签名");
    expect(classifyUpdaterError("HTTP 404 Not Found")).toContain("latest.json");
    expect(
      classifyUpdaterError("Could not fetch a valid release JSON from the remote"),
    ).toContain("非 Draft");
    expect(classifyUpdaterError("error sending request for url")).toContain("网络");
    expect(classifyUpdaterError("unexpected boom")).toBe("检查更新失败：unexpected boom");
  });

  it("determines update card visibility respecting dismiss and skipped version", () => {
    expect(
      shouldShowUpdateCard({
        status: "available",
        availableVersion: "0.2.0",
        cardDismissed: false,
        skippedVersion: null,
      }),
    ).toBe(true);
    expect(
      shouldShowUpdateCard({
        status: "available",
        availableVersion: "0.2.0",
        cardDismissed: false,
        skippedVersion: "0.2.0",
      }),
    ).toBe(false);
    expect(
      shouldShowUpdateCard({
        status: "available",
        availableVersion: "0.2.0",
        cardDismissed: true,
        skippedVersion: null,
      }),
    ).toBe(false);
    expect(
      shouldShowUpdateCard({
        status: "ready",
        availableVersion: "0.2.0",
        cardDismissed: false,
        skippedVersion: "0.2.0",
      }),
    ).toBe(true);
  });

  it("gates background auto-check by setting, status, and throttle interval", () => {
    const now = 1_000_000;
    const gap = 30 * 60 * 1000;
    expect(
      shouldTriggerAutoCheck({
        autoCheck: false,
        status: "idle",
        checkedAt: null,
        now,
        minGapMs: gap,
        force: true,
      }),
    ).toBe(false);
    expect(
      shouldTriggerAutoCheck({
        autoCheck: true,
        status: "available",
        checkedAt: null,
        now,
        minGapMs: gap,
        force: true,
      }),
    ).toBe(false);
    expect(
      shouldTriggerAutoCheck({
        autoCheck: true,
        status: "downloading",
        checkedAt: null,
        now,
        minGapMs: gap,
        force: true,
      }),
    ).toBe(false);
    expect(
      shouldTriggerAutoCheck({
        autoCheck: true,
        status: "idle",
        checkedAt: now - 10_000,
        now,
        minGapMs: gap,
      }),
    ).toBe(false);
    expect(
      shouldTriggerAutoCheck({
        autoCheck: true,
        status: "idle",
        checkedAt: now - gap,
        now,
        minGapMs: gap,
      }),
    ).toBe(true);
    expect(
      shouldTriggerAutoCheck({
        autoCheck: true,
        status: "idle",
        checkedAt: now - 10_000,
        now,
        minGapMs: gap,
        force: true,
      }),
    ).toBe(true);
  });
});
