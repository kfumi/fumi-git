import { describe, expect, it } from "vitest";
import { absTime } from "./format";

describe("absTime", () => {
  it("输出 yyyy/MM/dd HH:mm 且月日时分补零", () => {
    const t = new Date(2026, 0, 5, 9, 7).getTime() / 1000;
    expect(absTime(t)).toBe("2026/01/05 09:07");
  });

  it("时间为 0 时返回空串", () => {
    expect(absTime(0)).toBe("");
  });
});
