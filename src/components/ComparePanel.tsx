// 右栏「比较」模式（工单 08 / ui-spec §4 增补）：HEAD ↔ 所选提交。
// 文件行复用提交详情的 FileRow、patch 复用 DiffView —— 不复制一份解析/着色实现。
import { useState } from "react";
import { useRepo } from "../stores/repo";
import type { FileStat } from "../lib/types";
import { DiffView } from "./DiffView";
import { FileRow } from "./StagePanel";
import { ContextMenu } from "./ContextMenu";

export function ComparePanel() {
  const compare = useRepo((s) => s.compare);
  const revealFile = useRepo((s) => s.revealFile);
  const openWorktreeFileWith = useRepo((s) => s.openWorktreeFileWith);
  const openInEditor = useRepo((s) => s.openInEditor);
  const openFileHistory = useRepo((s) => s.openFileHistory);
  const copyText = useRepo((s) => s.copyText);
  const [fileMenu, setFileMenu] = useState<{ x: number; y: number; file: FileStat } | null>(null);
  if (!compare) return null;
  const { base, head, data, loading } = compare;
  const baseLabel = base === "HEAD" && data ? `HEAD (${data.base.short_id})` : data ? data.base.short_id : base.slice(0, 7);
  const title = data
    ? `${baseLabel} ↔ ${data.head.short_id} ${data.head.subject}`
    : `${baseLabel} ↔ ${head.slice(0, 7)}`;

  return (
    <div className="h-full min-h-0 overflow-y-auto bg-panel p-4 pt-5">
      <div className="mb-3 flex items-center gap-2 pr-8 text-xs text-dim">
        <span className="shrink-0 rounded-[4px] bg-accent-soft px-1.5 py-0.5 font-mono text-[0.5625rem] font-medium tracking-wide text-accent-ink">
          比较
        </span>
        <span className="truncate" title={title}>
          {loading ? title + " 加载中…" : title}
        </span>
      </div>
      {loading && <p className="text-xs text-faint">正在比较…</p>}
      {!loading && !data && <p className="text-xs text-faint">比较失败，请重试</p>}
      {!loading && data && (
        <>
          {data.files.length === 0 ? (
            <p className="rounded-lg border border-brd bg-panel2 p-3 text-xs text-faint">
              两次提交之间无差异
            </p>
          ) : (
            <>
              <div className="mb-3 overflow-hidden rounded-xl border border-brd bg-panel2/60">
                {data.files.map((f) => (
                  <FileRow
                    key={f.path + (f.old_path ?? "")}
                    file={f}
                    active={false}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      setFileMenu({ x: e.clientX, y: e.clientY, file: f });
                    }}
                  />
                ))}
              </div>
              {fileMenu && (
                <ContextMenu
                  x={fileMenu.x}
                  y={fileMenu.y}
                  items={[
                    {
                      label: "在资源管理器中定位",
                      disabled: fileMenu.file.status === "D",
                      onSelect: () => void revealFile(fileMenu.file.path),
                    },
                    {
                      label: "用外部编辑器打开",
                      disabled: fileMenu.file.status === "D",
                      submenu: [
                        {
                          label: "VS Code",
                          onSelect: () => void openWorktreeFileWith(fileMenu.file.path, "vscode"),
                        },
                        {
                          label: "Cursor",
                          onSelect: () => void openWorktreeFileWith(fileMenu.file.path, "cursor"),
                        },
                        {
                          label: "系统默认程序",
                          onSelect: () => void openInEditor(fileMenu.file.path),
                        },
                      ],
                    },
                    {
                      label: "查看此文件历史",
                      onSelect: () => openFileHistory(fileMenu.file.path),
                    },
                    { kind: "separator" },
                    {
                      label: "复制文件路径",
                      onSelect: () => void copyText(fileMenu.file.path, "文件路径"),
                    },
                  ]}
                  onClose={() => setFileMenu(null)}
                />
              )}
              {data.patch ? (
                <DiffView patch={data.patch} filePath={data.files[0]?.path} />
              ) : (
                <p className="text-xs text-faint">无文本差异（二进制或仅模式变更）</p>
              )}
            </>
          )}
          <p className="mt-3 text-[10.5px] text-faint">
            基准 {base} · {data.files.length} 个文件
          </p>
        </>
      )}
    </div>
  );
}
