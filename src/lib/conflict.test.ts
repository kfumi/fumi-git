import { describe, expect, it } from "vitest";
import { parseConflictBlocks } from "./conflict";

const content = [
  "header",
  "<<<<<<< HEAD",
  "ours 1",
  "ours 2",
  "=======",
  "theirs 1",
  ">>>>>>> feat",
  "middle",
  "<<<<<<< HEAD",
  "ours B",
  "=======",
  "theirs B",
  ">>>>>>> feat",
  "footer",
].join("\n");

describe("parseConflictBlocks", () => {
  it("解析多个冲突块，标记行不进内容", () => {
    const { blocks, wellFormed } = parseConflictBlocks(content);
    expect(wellFormed).toBe(true);
    expect(blocks).toHaveLength(2);
    expect(blocks[0].oursLines).toEqual(["ours 1", "ours 2"]);
    expect(blocks[0].theirsLines).toEqual(["theirs 1"]);
    expect(blocks[1].oursLines).toEqual(["ours B"]);
  });

  it("CRLF 行尾的标记也能解析", () => {
    const CR = String.fromCharCode(13);
    const LF = String.fromCharCode(10);
    const crlf = ["h" + CR, "<<<<<<< HEAD" + CR, "ours" + CR, "=======" + CR, "theirs" + CR, ">>>>>>> f" + CR, "" + CR].join(LF);
    const { blocks, wellFormed } = parseConflictBlocks(crlf);
    expect(wellFormed).toBe(true);
    expect(blocks).toHaveLength(1);
    expect(blocks[0].oursLines).toEqual(["ours" + CR]);
  });

  it("空块（两侧都无内容）解析", () => {
    const LF = String.fromCharCode(10);
    const empty = ["a", "<<<<<<< HEAD", "=======", ">>>>>>> f", "b"].join(LF) + LF;
    const { blocks } = parseConflictBlocks(empty);
    expect(blocks[0].oursLines).toEqual([]);
    expect(blocks[0].theirsLines).toEqual([]);
  });

  it("无标记 / 标记不配对：blocks 为空或 wellFormed=false", () => {
    expect(parseConflictBlocks("no markers here").blocks).toHaveLength(0);
    const broken = ["<<<<<<< HEAD", "ours", "footer"].join("\n");
    const r = parseConflictBlocks(broken);
    expect(r.wellFormed).toBe(false);
  });
});
