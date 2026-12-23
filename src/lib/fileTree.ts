// 文件变更目录树纯函数：将平铺路径列表构造成带单链目录压缩的树结构，
// 供工作区改动面板与提交详情文件列表共用。

export interface PathItem {
  path: string;
  old_path?: string | null;
}

export interface FileTreeDir<T extends PathItem> {
  kind: "dir";
  /** 唯一折叠键（完整目录路径，使用 `/` 分隔） */
  key: string;
  /** 显示名称（单链压缩后可能形如 `src/components`） */
  name: string;
  children: FileTreeNode<T>[];
  /** 该目录子树下包含的全部文件条目（用于整目录暂存/取消暂存/计数） */
  files: T[];
}

export interface FileTreeFile<T extends PathItem> {
  kind: "file";
  key: string;
  /** 仅文件名（basename） */
  name: string;
  file: T;
}

export type FileTreeNode<T extends PathItem> = FileTreeDir<T> | FileTreeFile<T>;

export type VisibleTreeRow<T extends PathItem> =
  | { kind: "dir"; depth: number; node: FileTreeDir<T> }
  | { kind: "file"; depth: number; node: FileTreeFile<T> };

interface MutableDir<T extends PathItem> {
  name: string;
  fullPath: string;
  dirs: Map<string, MutableDir<T>>;
  files: FileTreeFile<T>[];
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/** 按关键字过滤文件列表（不区分大小写，匹配 path 与 old_path） */
export function filterFileItems<T extends PathItem>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter(
    (item) =>
      item.path.toLowerCase().includes(q) ||
      (item.old_path ? item.old_path.toLowerCase().includes(q) : false),
  );
}

/** 构造目录树并做单链目录压缩（目录在前、文件在后，同级按名称排序） */
export function buildFileTree<T extends PathItem>(items: T[]): FileTreeNode<T>[] {
  const root: MutableDir<T> = {
    name: "",
    fullPath: "",
    dirs: new Map(),
    files: [],
  };

  for (const item of items) {
    const parts = normalizePath(item.path).split("/").filter(Boolean);
    if (parts.length === 0) continue;
    let cur = root;
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      let next = cur.dirs.get(seg);
      if (!next) {
        next = {
          name: seg,
          fullPath: cur.fullPath ? `${cur.fullPath}/${seg}` : seg,
          dirs: new Map(),
          files: [],
        };
        cur.dirs.set(seg, next);
      }
      cur = next;
    }
    const base = parts[parts.length - 1];
    cur.files.push({
      kind: "file",
      key: item.path,
      name: base,
      file: item,
    });
  }

  function finalizeDir(dir: MutableDir<T>): FileTreeDir<T> {
    // 单链压缩：没有直接文件且仅有一个子目录时，合并显示名称（如 src/components）
    let cur = dir;
    let displayName = dir.name;
    while (cur.files.length === 0 && cur.dirs.size === 1) {
      const onlyChild = [...cur.dirs.values()][0];
      displayName = `${displayName}/${onlyChild.name}`;
      cur = onlyChild;
    }

    const childDirs = [...cur.dirs.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(finalizeDir);
    const childFiles = [...cur.files].sort((a, b) => a.name.localeCompare(b.name));
    const children: FileTreeNode<T>[] = [...childDirs, ...childFiles];
    const allFiles: T[] = [
      ...childDirs.flatMap((d) => d.files),
      ...childFiles.map((f) => f.file),
    ];

    return {
      kind: "dir",
      key: cur.fullPath,
      name: displayName,
      children,
      files: allFiles,
    };
  }

  const topDirs = [...root.dirs.values()]
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(finalizeDir);
  const topFiles = [...root.files].sort((a, b) => a.name.localeCompare(b.name));
  return [...topDirs, ...topFiles];
}

/** 将树按折叠集合展平为带缩进深度的渲染行 */
export function flattenVisibleTree<T extends PathItem>(
  nodes: FileTreeNode<T>[],
  collapsedDirs: Set<string>,
  depth = 0,
  keyPrefix = "",
): VisibleTreeRow<T>[] {
  const out: VisibleTreeRow<T>[] = [];
  for (const node of nodes) {
    if (node.kind === "dir") {
      out.push({ kind: "dir", depth, node });
      if (!collapsedDirs.has(keyPrefix + node.key)) {
        out.push(...flattenVisibleTree(node.children, collapsedDirs, depth + 1, keyPrefix));
      }
    } else {
      out.push({ kind: "file", depth, node });
    }
  }
  return out;
}
