// 自动更新纯函数工具：体积格式化、进度计算、错误分类、自动检查调度与弹窗显示策略（可单测）

/** 启动后首次静默检查延迟（避开首屏渲染峰值） */
export const AUTO_CHECK_INITIAL_DELAY_MS = 2_500;
/** 后台定时轮询间隔（2 小时） */
export const AUTO_CHECK_INTERVAL_MS = 2 * 60 * 60 * 1000;
/** 窗口切回前台 / 网络恢复触发检查的最小节流间隔（30 分钟） */
export const AUTO_CHECK_FOCUS_MIN_GAP_MS = 30 * 60 * 1000;
/** 启动/定时静默检查遇到瞬时网络错误时的退避重试间隔 */
export const AUTO_CHECK_RETRY_DELAYS_MS = [30_000, 120_000] as const;

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  const digits = idx === 0 ? 0 : val >= 100 ? 0 : 1;
  return `${val.toFixed(digits)} ${units[idx]}`;
}

export function computeProgress(downloaded: number, total: number | null): number | null {
  if (!total || total <= 0 || !Number.isFinite(downloaded)) return null;
  const pct = Math.round((downloaded / total) * 100);
  return Math.max(0, Math.min(100, pct));
}

export function classifyUpdaterError(err: unknown): string {
  const raw =
    typeof err === "string"
      ? err
      : err instanceof Error
        ? err.message
        : String(err ?? "");
  const lower = raw.toLowerCase();

  if (lower.includes("__tauri_internals__") || lower.includes("not running in tauri")) {
    return "仅桌面端支持自动更新检查";
  }
  if (lower.includes("pubkey") || lower.includes("public key") || lower.includes("empty")) {
    return "尚未配置更新签名公钥（pubkey），请从 GitHub Releases 手动下载或配置签名后重新打包";
  }
  if (lower.includes("signature") || lower.includes("minisign")) {
    return "更新包签名校验失败，已中止安装";
  }
  if (
    lower.includes("could not fetch a valid release json") ||
    lower.includes("valid release json") ||
    lower.includes("404") ||
    lower.includes("not found") ||
    lower.includes("no release")
  ) {
    return "远端暂无已公开发布的更新清单（latest.json），请确认 GitHub Releases 中存在已发布的正式版本（非 Draft）或检查网络连接";
  }
  if (
    lower.includes("network") ||
    lower.includes("dns") ||
    lower.includes("timed out") ||
    lower.includes("connection") ||
    lower.includes("error sending request")
  ) {
    return "无法连接更新服务器，请检查网络连接或代理设置";
  }
  return raw ? `检查更新失败：${raw}` : "检查更新失败";
}

/** 决定右下角悬浮更新卡是否应展示 */
export function shouldShowUpdateCard(opts: {
  status: string;
  availableVersion: string | null;
  cardDismissed: boolean;
  skippedVersion: string | null;
}): boolean {
  if (opts.cardDismissed) return false;
  if (opts.status === "downloading" || opts.status === "ready") return true;
  if (opts.status === "available" && opts.availableVersion) {
    return opts.availableVersion !== opts.skippedVersion;
  }
  return false;
}

/** 决定当前时机是否应发起一次静默自动检查更新 */
export function shouldTriggerAutoCheck(opts: {
  autoCheck: boolean;
  status: string;
  checkedAt: number | null;
  now: number;
  minGapMs: number;
  force?: boolean;
}): boolean {
  if (!opts.autoCheck) return false;
  if (
    opts.status === "checking" ||
    opts.status === "downloading" ||
    opts.status === "ready" ||
    opts.status === "available"
  ) {
    return false;
  }
  if (opts.force) return true;
  if (opts.checkedAt === null) return true;
  return opts.now - opts.checkedAt >= opts.minGapMs;
}
