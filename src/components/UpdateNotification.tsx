// 桌面级应用更新提醒：
// 1. UpdateNotification — 右下角悬浮更新卡（墨与朱砂风格，含版本对比、更新说明预览、进度条与一键重启）
// 2. ToolbarUpdatePill  — 工具栏紧凑胶囊徽标（收起悬浮卡后仍优雅可见，点击重新展开或直接更新）
import {
  ArrowRight,
  ArrowUpCircle,
  Download,
  LoaderCircle,
  RotateCcw,
  Sparkles,
  X,
} from "lucide-react";
import { useUpdater } from "../stores/updater";
import { useAppearance } from "../appearance";
import { computeProgress, formatBytes, shouldShowUpdateCard } from "../lib/updater";

export function UpdateNotification() {
  const currentVersion = useUpdater((s) => s.currentVersion);
  const status = useUpdater((s) => s.status);
  const availableVersion = useUpdater((s) => s.availableVersion);
  const releaseNotes = useUpdater((s) => s.releaseNotes);
  const downloadedBytes = useUpdater((s) => s.downloadedBytes);
  const totalBytes = useUpdater((s) => s.totalBytes);
  const cardDismissed = useUpdater((s) => s.cardDismissed);
  const skippedVersion = useUpdater((s) => s.skippedVersion);
  const dismissCard = useUpdater((s) => s.dismissCard);
  const skipCurrentVersion = useUpdater((s) => s.skipCurrentVersion);
  const downloadAndInstall = useUpdater((s) => s.downloadAndInstall);
  const relaunchApp = useUpdater((s) => s.relaunchApp);
  const openSettings = useAppearance((s) => s.openSettings);

  const visible = shouldShowUpdateCard({
    status,
    availableVersion,
    cardDismissed,
    skippedVersion,
  });
  if (!visible || !availableVersion) return null;

  const progress = computeProgress(downloadedBytes, totalBytes);
  const isDownloading = status === "downloading";
  const isReady = status === "ready";

  return (
    <div
      role="status"
      aria-live="polite"
      className="dialog-in fixed bottom-5 right-5 z-[65] w-[356px] max-w-[calc(100vw-2rem)] overflow-hidden rounded-2xl border border-brd bg-panel/95 shadow-card backdrop-blur-xl"
    >
      {/* 左侧 2px 强调色竖条（与 Toast / 选中行同源设计语言） */}
      <div className="absolute inset-y-0 left-0 w-[2px] bg-accent" aria-hidden />

      <div className="p-4 pl-[18px]">
        {/* 头部：图标 + 标题 + 版本胶囊 + 关闭 */}
        <div className="flex items-start gap-3">
          <span className="mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-xl bg-accent-soft text-accent-ink ring-1 ring-accent/25">
            {isDownloading ? (
              <LoaderCircle size={15} className="animate-spin" aria-hidden />
            ) : isReady ? (
              <Sparkles size={15} aria-hidden />
            ) : (
              <ArrowUpCircle size={15} aria-hidden />
            )}
          </span>

          <div className="min-w-0 flex-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[0.8125rem] font-semibold leading-tight text-ink">
                {isDownloading
                  ? "正在下载 FumiGit 更新"
                  : isReady
                    ? "更新已准备就绪"
                    : "发现 FumiGit 新版本"}
              </span>
              <button
                type="button"
                onClick={dismissCard}
                title={isDownloading ? "隐藏到工具栏后台下载" : "稍后提醒"}
                aria-label="收起更新提醒"
                className="flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
              >
                <X size={12} aria-hidden />
              </button>
            </div>

            <div className="mt-1.5 flex items-center gap-1.5 font-mono text-[0.65625rem]">
              <span className="rounded-md bg-panel2 px-1.5 py-0.5 text-faint">
                v{currentVersion}
              </span>
              <ArrowRight size={10} className="text-faint" aria-hidden />
              <span className="rounded-md bg-accent-soft px-1.5 py-0.5 font-medium text-accent-ink">
                v{availableVersion}
              </span>
            </div>
          </div>
        </div>

        {/* 中部：更新说明预览或下载进度条 */}
        {isDownloading ? (
          <div className="mt-3.5">
            <div className="mb-1.5 flex items-center justify-between font-mono text-[0.65625rem] text-dim">
              <span>
                {totalBytes
                  ? `${formatBytes(downloadedBytes)} / ${formatBytes(totalBytes)}`
                  : `已下载 ${formatBytes(downloadedBytes)}`}
              </span>
              <span>{progress !== null ? `${progress}%` : "下载中…"}</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-panel3">
              <div
                className="h-full rounded-full bg-accent transition-all duration-150"
                style={{ width: `${progress ?? 20}%` }}
              />
            </div>
          </div>
        ) : isReady ? (
          <p className="mt-3 text-[0.71875rem] leading-relaxed text-dim">
            新版本已通过签名校验并完成安装，重启应用即可切换到 v{availableVersion}。
          </p>
        ) : (
          <div className="mt-3">
            {releaseNotes ? (
              <p className="line-clamp-3 whitespace-pre-wrap rounded-lg border border-brd-soft bg-panel2/60 px-2.5 py-2 text-[0.6875rem] leading-relaxed text-dim">
                {releaseNotes}
              </p>
            ) : (
              <p className="text-[0.71875rem] leading-relaxed text-dim">
                已通过签名校验的新版本可供下载，更新过程不改动任何本地仓库数据。
              </p>
            )}
          </div>
        )}

        {/* 底部操作行 */}
        <div className="mt-3.5 flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {!isDownloading && !isReady && (
              <>
                <button
                  type="button"
                  onClick={() => openSettings("about")}
                  className="text-[0.6875rem] text-dim transition-colors hover:text-ink"
                >
                  查看详情
                </button>
                <span className="text-brd-strong">·</span>
                <button
                  type="button"
                  onClick={skipCurrentVersion}
                  className="text-[0.6875rem] text-faint transition-colors hover:text-dim"
                >
                  跳过此版本
                </button>
              </>
            )}
            {isDownloading && (
              <button
                type="button"
                onClick={dismissCard}
                className="text-[0.6875rem] text-dim transition-colors hover:text-ink"
              >
                后台下载
              </button>
            )}
            {isReady && (
              <button
                type="button"
                onClick={dismissCard}
                className="text-[0.6875rem] text-dim transition-colors hover:text-ink"
              >
                稍后重启
              </button>
            )}
          </div>

          <div className="flex items-center gap-1.5">
            {!isDownloading && !isReady && (
              <>
                <button
                  type="button"
                  onClick={dismissCard}
                  className="btn-ghost h-7 px-2.5 text-[0.6875rem]"
                >
                  稍后
                </button>
                <button
                  type="button"
                  onClick={() => void downloadAndInstall()}
                  className="btn-primary h-7 px-3 text-[0.6875rem]"
                >
                  <Download size={12} aria-hidden />
                  立即更新
                </button>
              </>
            )}
            {isReady && (
              <button
                type="button"
                onClick={() => void relaunchApp()}
                className="btn-primary h-7 px-3 text-[0.6875rem]"
              >
                <RotateCcw size={12} aria-hidden />
                立即重启
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 顶部工具栏紧凑更新胶囊：有可用更新 / 正在下载 / 待重启时优雅展示，替代简陋红点 */
export function ToolbarUpdatePill() {
  const status = useUpdater((s) => s.status);
  const availableVersion = useUpdater((s) => s.availableVersion);
  const downloadedBytes = useUpdater((s) => s.downloadedBytes);
  const totalBytes = useUpdater((s) => s.totalBytes);
  const skippedVersion = useUpdater((s) => s.skippedVersion);
  const reopenCard = useUpdater((s) => s.reopenCard);
  const relaunchApp = useUpdater((s) => s.relaunchApp);

  const active =
    status === "downloading" ||
    status === "ready" ||
    (status === "available" &&
      availableVersion !== null &&
      availableVersion !== skippedVersion);

  if (!active || !availableVersion) return null;

  const progress = computeProgress(downloadedBytes, totalBytes);
  const isDownloading = status === "downloading";
  const isReady = status === "ready";

  return (
    <button
      type="button"
      onClick={() => {
        if (isReady) void relaunchApp();
        else reopenCard();
      }}
      title={
        isDownloading
          ? `正在下载 FumiGit v${availableVersion}（点击查看进度）`
          : isReady
            ? `FumiGit v${availableVersion} 已就绪，点击立即重启更新`
            : `发现新版本 v${availableVersion}，点击查看更新`
      }
      className="flex h-7 items-center gap-1.5 rounded-full border border-accent/35 bg-accent-soft px-2.5 text-[0.6875rem] font-medium text-accent-ink transition-colors hover:border-accent/60 hover:bg-accent/20"
    >
      {isDownloading ? (
        <LoaderCircle size={11} className="animate-spin" aria-hidden />
      ) : isReady ? (
        <RotateCcw size={11} aria-hidden />
      ) : (
        <ArrowUpCircle size={11} aria-hidden />
      )}
      <span className="font-mono">
        {isDownloading
          ? progress !== null
            ? `${progress}%`
            : "下载中"
          : isReady
            ? "重启更新"
            : `v${availableVersion}`}
      </span>
    </button>
  );
}
