// 渲染冒烟（ui-spec「冲突解决三方视图」增补）：mock store 后断言三栏结构的关键可见元素。
// store 流转（选区写回/清空等）由 repo.test.ts 与 lib/merge3.test.ts 覆盖，这里只保证不渲染崩。
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { ConflictVersions } from "../lib/types";

const versions: ConflictVersions = {
  base: "h\nb\ntail\n",
  ours: "h\nours\ntail\n",
  theirs: "h\ntheirs\ntail\n",
};

type CvState = {
  path: string;
  versions: ConflictVersions | null;
  result: string | null;
  loading: boolean;
} | null;

const baseState = {
  conflictView: {
    path: "a.txt",
    versions,
    result: "h\n<<<<<<<\nours\n=======\ntheirs\n>>>>>>>\ntail\n",
    loading: false,
  } as CvState,
  conflictChoices: {} as Record<string, Record<number, "ours" | "theirs" | "both">>,
  resolveTakeFlow: vi.fn(),
  markResolvedFlow: vi.fn(),
  openConflictInEditor: vi.fn(),
  openConflictDialog: vi.fn(),
  closeConflictDialog: vi.fn(),
  chooseConflictSide: vi.fn(),
};

vi.mock("../stores/repo", () => ({
  useRepo: (selector: (s: typeof baseState) => unknown) => selector(baseState),
}));

import { ConflictHeaderBar, MergeView3 } from "./MergeView3";

describe("三栏合并视图渲染冒烟（SSR + mock store）", () => {
  it("冲突区操作条 / 导航计数 / clean 区内容都渲染", () => {
    const html = renderToStaticMarkup(<MergeView3 />);
    expect(html).toContain("冲突 1/1");
    expect(html).toContain("已解决 0/1");
    expect(html).toContain("两者都要");
    expect(html).toContain("未解决");
    expect(html).toContain("ours"); // 我方列内容
    expect(html).toContain("theirs"); // 对方列内容
    expect(html).toContain("h"); // clean 区上下文
  });

  it("已选区显示「已采用某侧」，未决占位消失", () => {
    baseState.conflictChoices = { "a.txt": { 0: "theirs" } };
    const html = renderToStaticMarkup(<MergeView3 />);
    expect(html).toContain("已解决 1/1");
    expect(html).toContain("已采用对方");
    expect(html).not.toContain("未解决");
    baseState.conflictChoices = {};
  });

  it("modify/delete：缺失侧显示占位说明", () => {
    baseState.conflictView = {
      path: "a.txt",
      versions: { base: "h\nb\n", ours: "h\nours\n", theirs: null },
      result: "",
      loading: false,
    };
    const html = renderToStaticMarkup(<MergeView3 />);
    expect(html).toContain("（对方没有此文件）");
    baseState.conflictView = { path: "a.txt", versions, result: "", loading: false };
  });

  it("头部工具条：文件级动作 + 关闭弹窗按钮", () => {
    const html = renderToStaticMarkup(<ConflictHeaderBar />);
    expect(html).toContain("标记已解决");
    expect(html).toContain("关闭冲突解决弹窗");
    expect(html).not.toContain("放大");
  });

  it("三方内容缺失（二进制回退态由宿主渲染；此处验证 loading 态）", () => {
    baseState.conflictView = { path: "a.bin", versions: null, result: null, loading: true };
    expect(renderToStaticMarkup(<MergeView3 />)).toBe("");
    baseState.conflictView = { path: "a.txt", versions, result: "", loading: false };
  });
});
