import { describe, expect, it } from "vitest";
import { buildFileTree, filterFileItems, flattenVisibleTree } from "./fileTree";

describe("fileTree", () => {
  it("builds a tree with single-child directory compaction and dir-first sorting", () => {
    const items = [
      { path: "README.md" },
      { path: "src/components/ui/Button.tsx" },
      { path: "src/components/ui/Input.tsx" },
      { path: "src/lib/ipc.ts" },
    ];
    const tree = buildFileTree(items);
    expect(tree).toHaveLength(2);
    expect(tree[0].kind).toBe("dir");
    expect(tree[1].kind).toBe("file");
    expect(tree[1].name).toBe("README.md");

    if (tree[0].kind === "dir") {
      expect(tree[0].name).toBe("src");
      expect(tree[0].files).toHaveLength(3);
      expect(tree[0].children).toHaveLength(2);
      // components/ui 应被压缩为一个目录节点
      const compUi = tree[0].children[0];
      expect(compUi.kind).toBe("dir");
      if (compUi.kind === "dir") {
        expect(compUi.name).toBe("components/ui");
        expect(compUi.key).toBe("src/components/ui");
        expect(compUi.files.map((f) => f.path)).toEqual([
          "src/components/ui/Button.tsx",
          "src/components/ui/Input.tsx",
        ]);
      }
    }
  });

  it("flattens visible rows and respects collapsed directories", () => {
    const tree = buildFileTree([
      { path: "a/b/c.ts" },
      { path: "a/b/d.ts" },
      { path: "root.ts" },
    ]);
    const expanded = flattenVisibleTree(tree, new Set());
    expect(expanded.map((r) => `${r.depth}:${r.kind}:${r.node.name}`)).toEqual([
      "0:dir:a/b",
      "1:file:c.ts",
      "1:file:d.ts",
      "0:file:root.ts",
    ]);

    const collapsed = flattenVisibleTree(tree, new Set(["a/b"]));
    expect(collapsed.map((r) => `${r.depth}:${r.kind}:${r.node.name}`)).toEqual([
      "0:dir:a/b",
      "0:file:root.ts",
    ]);
  });

  it("filters items case-insensitively by path and old_path", () => {
    const items = [
      { path: "src/App.tsx", old_path: null },
      { path: "src/NewName.ts", old_path: "src/LegacyName.ts" },
      { path: "docs/guide.md", old_path: null },
    ];
    expect(filterFileItems(items, "legacy").map((i) => i.path)).toEqual(["src/NewName.ts"]);
    expect(filterFileItems(items, "APP").map((i) => i.path)).toEqual(["src/App.tsx"]);
    expect(filterFileItems(items, "   ")).toHaveLength(3);
  });
});
