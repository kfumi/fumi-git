// 模态层级冒烟（SSR + mock store）：确认框必须能盖在其它弹窗之上。
//
// 背景（2026-11-26 实测踩到）：冲突弹窗里点「应用」，若文件已被外部修改，
// store 会开一个确认框。DialogHost 原本是 z-40、冲突弹窗是 z-60 —— 确认框被完全遮住，
// 用户看到的是「点了按钮没反应」，而文件也确实没被写。这里把层级钉住。
import { describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";

const dialogDesc = {
  title: "文件已在外部修改",
  message: "继续应用会覆盖这些改动",
  actions: [{ label: "覆盖并应用", kind: "danger" as const, run: () => {} }],
};

vi.mock("../stores/repo", () => ({
  useRepo: (selector: (s: unknown) => unknown) =>
    selector({ dialog: dialogDesc, closeDialog: () => {} }),
}));

import { DialogHost } from "./DialogHost";

/** 从 class 里取出 Tailwind 的 z 值（支持 z-40 与 z-[70] 两种写法） */
function zIndexOf(html: string): number {
  const m = html.match(/z-\[?(\d+)\]?/);
  return m ? Number(m[1]) : Number.NaN;
}

describe("确认框层级", () => {
  it("DialogHost 必须高于 z-60 的独立弹窗（冲突 / 设置 / 工作树）", () => {
    const z = zIndexOf(renderToStaticMarkup(<DialogHost />));
    expect(Number.isNaN(z)).toBe(false);
    expect(z).toBeGreaterThan(60);
  });

  it("有 dialog 时渲染标题与动作", () => {
    const html = renderToStaticMarkup(<DialogHost />);
    expect(html).toContain("文件已在外部修改");
    expect(html).toContain("覆盖并应用");
  });
});
