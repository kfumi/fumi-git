import { describe, expect, it } from "vitest";
import { classifyRef, groupBranches, groupRemotes, isRealBranchRef, splitRemoteRef } from "./refs";

describe("classifyRef", () => {
  it("HEAD / 标签 / 本地分支各归各类", () => {
    expect(classifyRef("HEAD")).toBe("head");
    expect(classifyRef("tag:v1.0", ["origin"])).toBe("tag");
    expect(classifyRef("feat/login", ["origin"])).toBe("branch");
  });

  it("多远程：各远程前缀都判为远程 ref", () => {
    const remotes = ["origin", "gitee"];
    expect(classifyRef("origin/main", remotes)).toBe("remote");
    expect(classifyRef("gitee/main", remotes)).toBe("remote");
    // 同名本地分支不受远程列表影响
    expect(classifyRef("gitee", remotes)).toBe("branch");
    // 未列出的前缀仍按本地分支处理
    expect(classifyRef("upstream/main", remotes)).toBe("branch");
  });

  it("缺省沿用 origin 兜底（远程列表未就绪时）", () => {
    expect(classifyRef("origin/main")).toBe("remote");
    expect(classifyRef("gitee/main")).toBe("branch");
  });
});

describe("isRealBranchRef（提交装饰里的可操作分支）", () => {
  it("本地分支与远程分支为真；HEAD / 标签不是", () => {
    const remotes = ["origin", "gitee"];
    expect(isRealBranchRef("feat/a", remotes)).toBe(true);
    expect(isRealBranchRef("origin/feat/a", remotes)).toBe(true);
    expect(isRealBranchRef("gitee/main", remotes)).toBe(true);
    expect(isRealBranchRef("HEAD", remotes)).toBe(false);
    expect(isRealBranchRef("tag:v1.0", remotes)).toBe(false);
  });

  it("origin/HEAD 是符号引用（远端默认分支的别名），不能当分支操作", () => {
    expect(isRealBranchRef("origin/HEAD", ["origin"])).toBe(false);
    expect(isRealBranchRef("gitee/HEAD", ["origin", "gitee"])).toBe(false);
    // 只是恰好以 HEAD 开头的真实分支不受影响
    expect(isRealBranchRef("origin/HEADLESS", ["origin"])).toBe(true);
    expect(isRealBranchRef("origin/HEAD/feat", ["origin"])).toBe(false);
  });
});

describe("groupBranches", () => {  it("无 / 的根分支留在 roots；同前缀分组并排序", () => {
    const g = groupBranches([
      ["fix/b", "3"],
      ["master", "1"],
      ["feat/a", "2"],
      ["fix/a", "4"],
    ]);
    expect(g.roots).toEqual([["master", "1"]]);
    expect(g.groups).toEqual([
      ["feat", [["a", "2"]]],
      ["fix", [["a", "4"], ["b", "3"]]],
    ]);
  });

  it("多级前缀只按第一级分组，剩余名整体保留", () => {
    const g = groupBranches([
      ["gitee/feat/x", "1"],
      ["gitee/fix/y", "2"],
      ["main", "3"],
    ]);
    expect(g.groups).toEqual([
      ["gitee", [["feat/x", "1"], ["fix/y", "2"]]],
    ]);
    expect(g.roots).toEqual([["main", "3"]]);
  });

  it("空输入返回空结构", () => {
    expect(groupBranches([])).toEqual({ roots: [], groups: [] });
  });
});

describe("splitRemoteRef", () => {
  it("按真实远程列表做最长前缀匹配", () => {
    expect(splitRemoteRef("origin/master", ["origin", "gitee"])).toEqual(["origin", "master"]);
    expect(splitRemoteRef("gitee/feat/a", ["origin", "gitee"])).toEqual(["gitee", "feat/a"]);
  });

  it("未知远端退化为首个 / 切分，不丢展示", () => {
    expect(splitRemoteRef("upstream/main", ["origin"])).toEqual(["upstream", "main"]);
    expect(splitRemoteRef("lonely", ["origin"])).toEqual(["lonely", ""]);
  });
});

describe("groupRemotes", () => {
  it("先按远端名分组，第二层复用分支式 / 分层", () => {
    const g = groupRemotes(
      [
        ["origin/master", "1"],
        ["gitee/master", "2"],
        ["gitee/feat/agent-task-board", "3"],
        ["gitee/feat/daemon-boundary", "4"],
      ],
      ["origin", "gitee"],
    );
    expect(g.map(([r]) => r)).toEqual(["gitee", "origin"]);
    const gitee = g.find(([r]) => r === "gitee")![1];
    expect(gitee.roots).toEqual([["master", "2"]]);
    expect(gitee.groups).toEqual([
      ["feat", [["agent-task-board", "3"], ["daemon-boundary", "4"]]],
    ]);
    const origin = g.find(([r]) => r === "origin")![1];
    expect(origin.roots).toEqual([["master", "1"]]);
    expect(origin.groups).toEqual([]);
  });

  it("空输入返回空数组", () => {
    expect(groupRemotes([], ["origin"])).toEqual([]);
  });
});
