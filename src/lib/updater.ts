// 自动更新纯函数工具：体积格式化、进度计算、错误分类（可单测）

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
  if (lower.includes("404") || lower.includes("not found") || lower.includes("no release")) {
    return "远端尚未发布可自动更新的版本清单（latest.json）";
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
