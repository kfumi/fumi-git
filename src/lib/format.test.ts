import { describe, expect, it } from "vitest";
import { absTime, avatarColor } from "./format";

describe("absTime", () => {
  it("输出 yyyy/MM/dd HH:mm 且月日时分补零", () => {
    const t = new Date(2026, 0, 5, 9, 7).getTime() / 1000;
    expect(absTime(t)).toBe("2026/01/05 09:07");
  });

  it("时间为 0 时返回空串", () => {
    expect(absTime(0)).toBe("");
  });
});

describe("avatarColor", () => {
  it("仍从 6 色头像板取色（与图谱 4 色解耦）", () => {
    const avatarPalette = new Set([
      "#FF8A30",
      "#4099FF",
      "#46BF72",
      "#B085F5",
      "#F2708A",
      "#3ECFB2",
    ]);
    for (const name of ["kuangdi", "sunson", "vzi777", "a", "b", "c"]) {
      expect(avatarPalette.has(avatarColor(name))).toBe(true);
    }
  });
});
