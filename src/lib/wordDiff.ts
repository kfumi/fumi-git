// 词级差异高亮（Word Diff）：基于词元 LCS，纯函数零依赖

export interface WordSegment {
  text: string;
  changed: boolean;
}

const TOKEN_RE = /[A-Za-z0-9_]+|\s+|[^\sA-Za-z0-9_]/g;
// 防止超长压缩单行（如 minified JS）引发 O(n*m) 卡顿
const MAX_TOKENS = 280;

function tokenize(line: string): string[] {
  return line.match(TOKEN_RE) ?? [];
}

function mergeSegments(segs: WordSegment[]): WordSegment[] {
  const out: WordSegment[] = [];
  for (const s of segs) {
    if (!s.text) continue;
    const last = out[out.length - 1];
    if (last && last.changed === s.changed) {
      last.text += s.text;
    } else {
      out.push({ ...s });
    }
  }
  return out;
}

/**
 * 计算旧行与新行的词级差异。
 * 返回各自的分段数组；超出阈值时退化为整行标记，保证渲染流畅。
 */
export function computeWordDiff(
  oldLine: string,
  newLine: string,
): { oldSegs: WordSegment[]; newSegs: WordSegment[] } {
  if (oldLine === newLine) {
    return {
      oldSegs: oldLine ? [{ text: oldLine, changed: false }] : [],
      newSegs: newLine ? [{ text: newLine, changed: false }] : [],
    };
  }
  const a = tokenize(oldLine);
  const b = tokenize(newLine);
  if (a.length === 0 || b.length === 0 || a.length > MAX_TOKENS || b.length > MAX_TOKENS) {
    return {
      oldSegs: oldLine ? [{ text: oldLine, changed: true }] : [],
      newSegs: newLine ? [{ text: newLine, changed: true }] : [],
    };
  }

  // 裁剪公共前后缀，大幅缩小 DP 表
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;

  let suffix = 0;
  while (
    suffix < minLen - prefix &&
    a[a.length - 1 - suffix] === b[b.length - 1 - suffix]
  ) {
    suffix++;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const m = aMid.length;
  const n = bMid.length;

  // LCS DP
  const dp: Uint16Array[] = Array.from({ length: m + 1 }, () => new Uint16Array(n + 1));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (aMid[i] === bMid[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = dp[i + 1][j] >= dp[i][j + 1] ? dp[i + 1][j] : dp[i][j + 1];
      }
    }
  }

  const oldSegs: WordSegment[] = [];
  const newSegs: WordSegment[] = [];

  if (prefix > 0) {
    const t = a.slice(0, prefix).join("");
    oldSegs.push({ text: t, changed: false });
    newSegs.push({ text: t, changed: false });
  }

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    if (aMid[i] === bMid[j]) {
      oldSegs.push({ text: aMid[i], changed: false });
      newSegs.push({ text: bMid[j], changed: false });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      oldSegs.push({ text: aMid[i], changed: true });
      i++;
    } else {
      newSegs.push({ text: bMid[j], changed: true });
      j++;
    }
  }
  while (i < m) {
    oldSegs.push({ text: aMid[i++], changed: true });
  }
  while (j < n) {
    newSegs.push({ text: bMid[j++], changed: true });
  }

  if (suffix > 0) {
    const t = a.slice(a.length - suffix).join("");
    oldSegs.push({ text: t, changed: false });
    newSegs.push({ text: t, changed: false });
  }

  return {
    oldSegs: mergeSegments(oldSegs),
    newSegs: mergeSegments(newSegs),
  };
}
