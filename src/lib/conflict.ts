// 冲突标记解析（二阶段票 03）—— 纯函数，vitest 直测。
// 只识别 git 标准冲突标记：`<<<<<<< ` 开行 / `=======` 独立行 / `>>>>>>> ` 开行。不处理嵌套（git 不产生）。
// 块级取舍拼装已由三方合并模型 lib/merge3.ts 取代（选区即写工作区，不再基于标记文本改）。

/** 标记行判定容忍行尾 CR（CRLF 文件，autocrlf 下 Windows 常见） */
const trimCr = (line: string) => line.replace(String.fromCharCode(13), "");
const isSep = (line: string) => trimCr(line) === "=======";
const isStart = (line: string) => trimCr(line).startsWith("<<<<<<<");
const isEnd = (line: string) => trimCr(line).startsWith(">>>>>>>");

export interface ConflictBlock {
  /** 冲突块我方内容（不含 <<<<<<< / ======= 标记行） */
  oursLines: string[];
  /** 冲突块对方内容（不含 ======= / >>>>>>> 标记行） */
  theirsLines: string[];
}

export interface ParsedConflict {
  blocks: ConflictBlock[];
  /** 非法结构（标记不配对等）时为 false，调用方应回退为普通文本展示 */
  wellFormed: boolean;
}

/**
 * 把含冲突标记的文件内容解析为块列表。
 * 标记外内容不进入结果（视图只展示冲突块）。
 */
export function parseConflictBlocks(content: string): ParsedConflict {
  const lines = content.split("\n");
  const blocks: ConflictBlock[] = [];
  let wellFormed = true;

  let i = 0;
  while (i < lines.length) {
    if (!isStart(lines[i])) {
      i++;
      continue;
    }
    // 进入冲突块：找 ======= 与 >>>>>>> 
    let sep = -1;
    let end = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (sep === -1 && isSep(lines[j])) {
        sep = j;
      } else if (isEnd(lines[j])) {
        end = j;
        break;
      }
    }
    if (sep === -1 || end === -1 || end < sep) {
      wellFormed = false;
      break;
    }
    blocks.push({
      oursLines: lines.slice(i + 1, sep),
      theirsLines: lines.slice(sep + 1, end),
    });
    i = end + 1;
  }
  return { blocks, wellFormed };
}
