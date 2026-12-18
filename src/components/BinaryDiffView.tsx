// 图片与二进制文件 Diff 视图：
// - 二进制文件：展示变更前后体积与差值/百分比
// - 图片文件：支持并排（Side-by-Side）、滑块（Swipe）、洋葱皮（Onion Skin）三种对比模式
import { useEffect, useState } from "react";
import { Columns2, FileArchive, Layers, LoaderCircle, SlidersHorizontal } from "lucide-react";
import { ipc } from "../lib/ipc";
import type { BinaryDiffInfo } from "../lib/types";

export type BinaryDiffSource =
  | { mode: "worktree"; staged: boolean; path: string }
  | { mode: "commit"; hash: string; path: string; oldPath?: string | null };

type CompareMode = "side" | "swipe" | "onion";

/** 判断 unified diff 文本是否为二进制差异 */
export function isBinaryPatch(patch: string | null): boolean {
  if (!patch) return false;
  return (
    /(?:^|\n)Binary files .+ differ(?:\r?\n|$)/.test(patch) ||
    /(?:^|\n)GIT binary patch(?:\r?\n|$)/.test(patch)
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatDelta(oldSize: number | null, newSize: number | null): {
  text: string;
  tone: "ok" | "bad" | "dim";
} {
  if (oldSize === null && newSize !== null) {
    return { text: `新增 +${formatBytes(newSize)}`, tone: "ok" };
  }
  if (oldSize !== null && newSize === null) {
    return { text: `删除 −${formatBytes(oldSize)}`, tone: "bad" };
  }
  if (oldSize === null || newSize === null) {
    return { text: "无变更", tone: "dim" };
  }
  const diff = newSize - oldSize;
  if (diff === 0) return { text: "体积无变化", tone: "dim" };
  const sign = diff > 0 ? "+" : "−";
  const pct = oldSize > 0 ? ` (${sign}${((Math.abs(diff) / oldSize) * 100).toFixed(1)}%)` : "";
  return {
    text: `${sign}${formatBytes(Math.abs(diff))}${pct}`,
    tone: diff > 0 ? "ok" : "bad",
  };
}

const CHECKER_STYLE: React.CSSProperties = {
  backgroundImage:
    "repeating-conic-gradient(var(--panel2) 0% 25%, var(--bg) 0% 50%)",
  backgroundSize: "14px 14px",
};

export function BinaryDiffView(props: BinaryDiffSource) {
  const [info, setInfo] = useState<BinaryDiffInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [compareMode, setCompareMode] = useState<CompareMode>("side");
  const [swipePos, setSwipePos] = useState(50);
  const [onionOpacity, setOnionOpacity] = useState(50);
  const [oldDim, setOldDim] = useState<{ w: number; h: number } | null>(null);
  const [newDim, setNewDim] = useState<{ w: number; h: number } | null>(null);

  const key =
    props.mode === "worktree"
      ? `w:${props.staged}:${props.path}`
      : `c:${props.hash}:${props.path}:${props.oldPath ?? ""}`;

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setOldDim(null);
    setNewDim(null);
    const req =
      props.mode === "worktree"
        ? ipc.getWorktreeBinaryDiff(props.staged, props.path)
        : ipc.getCommitBinaryDiff(props.hash, props.path, props.oldPath);
    req
      .then((res) => {
        if (alive) {
          setInfo(res);
          setLoading(false);
        }
      })
      .catch((e) => {
        if (alive) {
          setError(String(e));
          setLoading(false);
        }
      });
    return () => {
      alive = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);

  if (loading) {
    return (
      <div className="flex items-center gap-2 rounded-xl border border-brd bg-panel2/50 p-4 text-xs text-faint">
        <LoaderCircle size={14} className="animate-spin" aria-hidden />
        正在加载二进制文件信息…
      </div>
    );
  }

  if (error || !info) {
    return (
      <div className="rounded-xl border border-bad/25 bg-bad-soft p-3 text-xs text-bad">
        无法读取二进制文件对比信息{error ? `：${error}` : ""}
      </div>
    );
  }

  const oldSize = info.old?.size ?? null;
  const newSize = info.new?.size ?? null;
  const delta = formatDelta(oldSize, newSize);
  const hasBothImages = Boolean(info.old?.data_url && info.new?.data_url);
  const hasAnyImage = Boolean(info.old?.data_url || info.new?.data_url);

  const deltaClass =
    delta.tone === "ok"
      ? "text-ok"
      : delta.tone === "bad"
        ? "text-bad"
        : "text-dim";

  return (
    <div className="overflow-hidden rounded-xl border border-brd bg-bg">
      {/* 头部：体积变化 + 图片模式切换 */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-brd-soft bg-panel/70 px-3 py-2">
        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="rounded-[4px] bg-panel2 px-1.5 py-0.5 font-mono text-[0.625rem] text-dim">
            {info.is_image ? "图片" : "二进制"}
          </span>
          <span className="tnum font-mono text-[0.6875rem] text-dim">
            {oldSize !== null ? formatBytes(oldSize) : "无"}
            <span className="mx-1.5 text-faint">→</span>
            {newSize !== null ? formatBytes(newSize) : "已删除"}
          </span>
          <span className={`tnum font-mono text-[0.65625rem] font-medium ${deltaClass}`}>
            {delta.text}
          </span>
        </div>

        {hasBothImages && (
          <div className="flex items-center gap-0.5 rounded-md bg-panel2 p-0.5">
            {(
              [
                { id: "side", label: "并排", icon: Columns2 },
                { id: "swipe", label: "滑块", icon: SlidersHorizontal },
                { id: "onion", label: "洋葱皮", icon: Layers },
              ] as const
            ).map(({ id, label, icon: Icon }) => (
              <button
                key={id}
                type="button"
                onClick={() => setCompareMode(id)}
                className={
                  "flex h-5 items-center gap-1 rounded-[4px] px-2 text-[0.65625rem] transition-colors " +
                  (compareMode === id
                    ? "bg-panel font-medium text-ink shadow-xs"
                    : "text-dim hover:text-ink")
                }
              >
                <Icon size={11} aria-hidden />
                {label}
              </button>
            ))}
          </div>
        )}
      </div>

      {/* 主体：图片对比 或 二进制体积详情卡片 */}
      {hasAnyImage ? (
        <div className="p-3">
          {hasBothImages ? (
            compareMode === "side" ? (
              <div className="grid grid-cols-2 gap-3">
                <ImageCard
                  label="变更前"
                  tone="del"
                  src={info.old!.data_url!}
                  size={oldSize!}
                  dim={oldDim}
                  onLoad={(w, h) => setOldDim({ w, h })}
                />
                <ImageCard
                  label="变更后"
                  tone="add"
                  src={info.new!.data_url!}
                  size={newSize!}
                  dim={newDim}
                  onLoad={(w, h) => setNewDim({ w, h })}
                />
              </div>
            ) : compareMode === "swipe" ? (
              <SwipeCompare
                oldSrc={info.old!.data_url!}
                newSrc={info.new!.data_url!}
                pos={swipePos}
                onChange={setSwipePos}
              />
            ) : (
              <OnionCompare
                oldSrc={info.old!.data_url!}
                newSrc={info.new!.data_url!}
                opacity={onionOpacity}
                onChange={setOnionOpacity}
              />
            )
          ) : info.new?.data_url ? (
            <ImageCard
              label="新增图片"
              tone="add"
              src={info.new.data_url}
              size={newSize!}
              dim={newDim}
              onLoad={(w, h) => setNewDim({ w, h })}
            />
          ) : (
            <ImageCard
              label="已删除图片"
              tone="del"
              src={info.old!.data_url!}
              size={oldSize!}
              dim={oldDim}
              onLoad={(w, h) => setOldDim({ w, h })}
            />
          )}
        </div>
      ) : (
        <div className="flex flex-col items-center justify-center gap-2.5 p-6 text-center">
          <span className="flex h-11 w-11 items-center justify-center rounded-xl border border-brd-soft bg-panel2 text-faint">
            <FileArchive size={19} strokeWidth={1.5} aria-hidden />
          </span>
          <p className="text-xs font-medium text-ink">
            {info.too_large ? "图片体积超过 8 MB，已跳过预览" : "二进制文件，不支持文本 Diff"}
          </p>
          <div className="tnum flex flex-wrap items-center justify-center gap-3 rounded-lg border border-brd-soft bg-panel2/60 px-3.5 py-2 font-mono text-[0.6875rem] text-dim">
            <span>变更前：{oldSize !== null ? formatBytes(oldSize) : "无（新增）"}</span>
            <span className="text-faint">·</span>
            <span>变更后：{newSize !== null ? formatBytes(newSize) : "无（已删除）"}</span>
            <span className="text-faint">·</span>
            <span className={`font-medium ${deltaClass}`}>{delta.text}</span>
          </div>
        </div>
      )}
    </div>
  );
}

function ImageCard({
  label,
  tone,
  src,
  size,
  dim,
  onLoad,
}: {
  label: string;
  tone: "add" | "del";
  src: string;
  size: number;
  dim: { w: number; h: number } | null;
  onLoad: (w: number, h: number) => void;
}) {
  return (
    <div className="flex flex-col overflow-hidden rounded-lg border border-brd-soft bg-panel2/40">
      <div className="flex items-center justify-between gap-2 border-b border-brd-soft px-2.5 py-1.5 text-[0.65625rem]">
        <span
          className={
            "rounded-[4px] px-1.5 py-0.5 font-medium " +
            (tone === "add" ? "bg-ok-soft text-ok" : "bg-bad-soft text-bad")
          }
        >
          {label}
        </span>
        <span className="tnum font-mono text-[0.625rem] text-faint">
          {dim ? `${dim.w} × ${dim.h} · ` : ""}
          {formatBytes(size)}
        </span>
      </div>
      <div
        style={CHECKER_STYLE}
        className="flex min-h-[140px] max-h-[360px] items-center justify-center overflow-auto p-3"
      >
        <img
          src={src}
          alt={label}
          onLoad={(e) => onLoad(e.currentTarget.naturalWidth, e.currentTarget.naturalHeight)}
          className="max-h-[320px] max-w-full object-contain"
        />
      </div>
    </div>
  );
}

function SwipeCompare({
  oldSrc,
  newSrc,
  pos,
  onChange,
}: {
  oldSrc: string;
  newSrc: string;
  pos: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div
        style={CHECKER_STYLE}
        className="relative flex min-h-[180px] max-h-[380px] items-center justify-center overflow-hidden rounded-lg border border-brd-soft p-3"
      >
        <div className="relative inline-block max-h-[340px] max-w-full">
          {/* 底层：变更后 */}
          <img
            src={newSrc}
            alt="变更后"
            draggable={false}
            className="block max-h-[340px] max-w-full select-none object-contain"
          />
          {/* 上层：变更前，按滑块位置裁切右侧 */}
          <img
            src={oldSrc}
            alt="变更前"
            draggable={false}
            style={{ clipPath: `inset(0 ${100 - pos}% 0 0)` }}
            className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
          />
          {/* 分割线 */}
          <div
            style={{ left: `${pos}%` }}
            className="pointer-events-none absolute bottom-0 top-0 w-0.5 -translate-x-1/2 bg-accent shadow-sm"
          />
        </div>
      </div>
      <div className="flex items-center gap-3 px-1 text-[0.65625rem] text-dim">
        <span className="shrink-0 text-bad">变更前</span>
        <input
          type="range"
          min={0}
          max={100}
          value={pos}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label="滑块对比位置"
          className="flex-1 accent-[var(--accent)]"
        />
        <span className="shrink-0 text-ok">变更后</span>
        <span className="tnum w-9 text-right font-mono text-[0.625rem] text-faint">{pos}%</span>
      </div>
    </div>
  );
}

function OnionCompare({
  oldSrc,
  newSrc,
  opacity,
  onChange,
}: {
  oldSrc: string;
  newSrc: string;
  opacity: number;
  onChange: (v: number) => void;
}) {
  return (
    <div className="flex flex-col gap-2.5">
      <div
        style={CHECKER_STYLE}
        className="relative flex min-h-[180px] max-h-[380px] items-center justify-center overflow-hidden rounded-lg border border-brd-soft p-3"
      >
        <div className="relative inline-block max-h-[340px] max-w-full">
          <img
            src={oldSrc}
            alt="变更前"
            draggable={false}
            className="block max-h-[340px] max-w-full select-none object-contain"
          />
          <img
            src={newSrc}
            alt="变更后"
            draggable={false}
            style={{ opacity: opacity / 100 }}
            className="pointer-events-none absolute inset-0 h-full w-full select-none object-contain"
          />
        </div>
      </div>
      <div className="flex items-center gap-3 px-1 text-[0.65625rem] text-dim">
        <span className="shrink-0 text-bad">变更前 (0%)</span>
        <input
          type="range"
          min={0}
          max={100}
          value={opacity}
          onChange={(e) => onChange(Number(e.target.value))}
          aria-label="洋葱皮透明度"
          className="flex-1 accent-[var(--accent)]"
        />
        <span className="shrink-0 text-ok">变更后 (100%)</span>
        <span className="tnum w-9 text-right font-mono text-[0.625rem] text-faint">
          {opacity}%
        </span>
      </div>
    </div>
  );
}
