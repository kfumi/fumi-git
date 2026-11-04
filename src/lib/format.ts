// 展示格式化工具

/** 头像色板：与图谱的 4 色解耦，保留 6 色避免作者头像只剩 4 种颜色。 */
const AVATAR_PALETTE = ["#FF8A30", "#4099FF", "#46BF72", "#B085F5", "#F2708A", "#3ECFB2"];

export function relTime(unixSec: number): string {
  if (!unixSec) return "";
  const diff = Date.now() / 1000 - unixSec;
  if (diff < 60) return "刚刚";
  if (diff < 3600) return `${Math.floor(diff / 60)} 分钟前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} 小时前`;
  if (diff < 86400 * 30) return `${Math.floor(diff / 86400)} 天前`;
  if (diff < 86400 * 365) return `${Math.floor(diff / 86400 / 30)} 个月前`;
  return `${Math.floor(diff / 86400 / 365)} 年前`;
}

/** 绝对时间：yyyy/MM/dd HH:mm（本地时区，固定宽度便于表格对齐） */
export function absTime(unixSec: number): string {
  if (!unixSec) return "";
  const d = new Date(unixSec * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}/${pad(d.getMonth() + 1)}/${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 头像底色：按名字哈希取 6 色板（与图谱的 4 色循环分开，避免头像色太少） */
export function avatarColor(name: string): string {
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.codePointAt(0)!) & 0x7fffffff;
  return AVATAR_PALETTE[h % AVATAR_PALETTE.length];
}

export function shortHash(id: string): string {
  return id.slice(0, 7);
}
