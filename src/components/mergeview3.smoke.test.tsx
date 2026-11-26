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
  conflictSuggestions: {} as Record<string, { index: number; choice: "ours" | "theirs" | "both"; reason: string }[]>,
  conflictAi: { path: null, loading: false, batch: null, failures: [] } as {
    path: string | null;
    loading: boolean;
    batch: { done: number; total: number } | null;
    failures: { path: string; message: string }[];
  },
  suggestConflictAi: vi.fn(),
  suggestAllConflictsAi: vi.fn(),
  applyConflictSuggestions: vi.fn(),
  discardConflictSuggestions: vi.fn(),
  cancelConflictAi: vi.fn(),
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

// AI 配置与设置入口：AI 未配置时建议条只显示入口文案，不发起请求
vi.mock("../stores/ai", () => ({
  useAi: (selector: (s: { config: null }) => unknown) => selector({ config: null }),
  aiReady: () => false,
}));

vi.mock("../appearance", () => ({
  useAppearance: (selector: (s: { openSettings: () => void }) => unknown) =>
    selector({ openSettings: () => {} }),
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

  it("AI 建议条：未生成时给入口，生成后逐区给建议与采纳按钮", () => {
    // 未配置：入口文案在，且不出现「应用」
    let html = renderToStaticMarkup(<MergeView3 />);
    expect(html).toContain("AI 建议");
    expect(html).toContain("生成建议");
    expect(html).not.toContain(">应用<");

    // 有建议：区级建议条出现，理由可见，已选区与建议一致时不再提示
    baseState.conflictSuggestions = {
      "a.txt": [{ index: 0, choice: "theirs", reason: "对方修了这里的空指针" }],
    };
    html = renderToStaticMarkup(<MergeView3 />);
    expect(html).toContain("建议采用对方");
    expect(html).toContain("对方修了这里的空指针");
    expect(html).toContain("采纳");
    expect(html).toContain("应用");

    // 已采纳同一条建议 → 提示条消失（不重复打扰）
    baseState.conflictChoices = { "a.txt": { 0: "theirs" } };
    html = renderToStaticMarkup(<MergeView3 />);
    expect(html).not.toContain("建议采用对方");
    expect(html).toContain("已采用对方");

    baseState.conflictChoices = {};
    baseState.conflictSuggestions = {};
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
