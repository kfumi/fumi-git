// 欢迎页：首启引导 + 最近仓库（票 01）
// 背景母题 = 一幅极简提交图谱（与 Canvas 图谱同一套 lane 几何 / 分支调色板 / 空心节点），
// 边缘用 mask 融进底色——只留氛围，不与前景争夺注意力。
// 2026-11 重构：主干改用品牌朱砂，侧枝取图谱调色板；标题 / CTA / 最近列表按「墨与朱砂」体系重排。
import { ArrowRight, Folder, FolderOpen, FolderPlus, GitFork, X } from "lucide-react";
import { useRepo } from "../stores/repo";
import logo from "../assets/logo.png";

export function Welcome() {
  const config = useRepo((s) => s.config);
  const openRepo = useRepo((s) => s.openRepo);
  const removeRecent = useRepo((s) => s.removeRecent);
  const pickAndOpen = useRepo((s) => s.pickAndOpenRepo);
  const openCloneDialog = useRepo((s) => s.openCloneDialog);
  const pickAndInit = useRepo((s) => s.pickAndInitRepo);
  const recent = config?.recent_repos ?? [];

  return (
    <main
      className="relative flex h-full flex-col items-center justify-center overflow-hidden bg-bg px-6 text-ink"
      style={{
        backgroundImage:
          "radial-gradient(680px 400px at 50% 34%, var(--accent-soft), transparent 72%), radial-gradient(900px 600px at 50% 110%, var(--panel2), transparent 70%)",
      }}
    >
      <div className="relative z-10 flex w-full max-w-[560px] flex-col items-center">
        <div className="rise-in relative text-center">
          <p className="mb-5 font-mono text-[0.59375rem] tracking-[0.28em] text-faint">
            本地 Git 工作台
          </p>
          <img
            src={logo}
            alt=""
            className="mx-auto mb-5 h-[58px] w-[58px] rounded-[14px] shadow-[0_12px_32px_rgba(0,0,0,0.28)]"
          />
          <h1 className="text-[2.5rem] font-semibold leading-none tracking-[-0.045em]">
            Fumi<span className="text-accent-ink">Git</span>
          </h1>
          <p className="mt-3.5 text-[0.8125rem] tracking-[0.01em] text-dim">
            提交图谱是主角 —— 打开一个仓库开始
          </p>
        </div>

        <div
          style={{ animationDelay: "70ms" }}
          className="rise-in relative mt-8 flex flex-wrap items-center justify-center gap-2.5"
        >
          <button
            onClick={() => void pickAndOpen()}
            className="btn-primary group h-10 rounded-[9px] px-5 text-[0.8125rem]"
          >
            <FolderOpen size={15} aria-hidden />
            打开仓库目录
            <ArrowRight
              size={14}
              aria-hidden
              className="ml-1 opacity-70 transition-transform duration-200 group-hover:translate-x-0.5"
            />
          </button>
          <button
            onClick={openCloneDialog}
            className="btn-ghost h-10 rounded-[9px] border border-brd bg-panel px-4 text-[0.8125rem]"
          >
            <GitFork size={14} aria-hidden />
            从 URL 克隆…
          </button>
          <button
            onClick={() => void pickAndInit()}
            className="btn-ghost h-10 rounded-[9px] border border-brd bg-panel px-4 text-[0.8125rem]"
          >
            <FolderPlus size={14} aria-hidden />
            初始化仓库
          </button>
        </div>

        {recent.length > 0 && (
          <div
            style={{ animationDelay: "140ms" }}
            className="rise-in relative mt-10 w-full"
          >
            <div className="mb-2 flex items-baseline justify-between px-1">
              <h4 className="section-label">最近打开</h4>
              <span className="tnum font-mono text-[0.59375rem] text-faint">{recent.length}</span>
            </div>
            <div className="max-h-[min(48vh,380px)] overflow-y-auto rounded-xl border border-brd bg-panel shadow-card">
              {recent.map((e) => (
                <div
                  key={e.path}
                  className="group relative flex items-center border-b border-brd-soft last:border-b-0"
                >
                  <button
                    onClick={() => void openRepo(e.path)}
                    className="flex min-w-0 flex-1 items-center gap-3 px-3.5 py-3 text-left transition-colors hover:bg-hover"
                    title={e.path}
                  >
                    <span className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-brd-soft bg-panel2 text-faint transition-colors group-hover:border-accent/30 group-hover:text-accent-ink">
                      <Folder size={13} aria-hidden />
                    </span>
                    <span className="min-w-0">
                      <span className="block truncate text-xs font-medium">{e.name}</span>
                      <span className="mt-0.5 block truncate font-mono text-[0.59375rem] text-faint">
                        {e.path}
                      </span>
                    </span>
                    <ArrowRight
                      size={13}
                      aria-hidden
                      className="ml-auto shrink-0 text-faint opacity-0 transition-all duration-200 group-hover:translate-x-0.5 group-hover:opacity-60"
                    />
                  </button>
                  <button
                    onClick={() => void removeRecent(e.path)}
                    className="mr-2 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-faint opacity-0 transition-colors hover:bg-bad-soft hover:text-bad group-hover:opacity-100"
                    title="从列表移除"
                    aria-label={`从列表移除 ${e.name}`}
                  >
                    <X size={12} aria-hidden />
                  </button>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>

      <p className="pointer-events-none absolute bottom-5 z-10 text-[0.59375rem] tracking-[0.16em] text-faint">
        真实 git 命令行驱动 · 本地优先
      </p>
      <GraphMotif />
    </main>
  );
}

/* 背景图谱：行距对齐真实图谱节奏（112px = 2 行），lane 间距放大为背景尺度的 90px。
   曲线沿用应用的限幅贝塞尔（控制点近端点），节点空心圆环 r=5、描边 1.6。
   主干取品牌朱砂；侧枝取图谱调色板（绿 / 金 / 蓝 / 紫 / 粉），低透明度只作氛围。 */
const LANE_STROKE = 1.6;
const MOTIF_PATHS = [
  // 主干
  { d: "M520 40 V720", c: "var(--accent)", o: 0.34 },
  // 右侧分支：分出 → 空行 → 并回主干
  { d: "M520 152 C520 192 610 192 610 232 L610 520 C610 560 520 560 520 600", c: "#46BF72", o: 0.26 },
  // 右侧长分支：一路下行（在视野外继续）
  { d: "M520 264 C520 304 700 304 700 344 L700 720", c: "#D6A04A", o: 0.26 },
  // 左侧分支：不并回
  { d: "M520 376 C520 416 430 416 430 456 L430 720", c: "#B085F5", o: 0.26 },
  // 右上汇入：外部 lane 并进主干
  { d: "M790 40 L790 408 C790 448 520 448 520 488", c: "#4099FF", o: 0.26 },
  // 左侧二级分支（从左侧分支再分出）
  { d: "M430 600 C430 640 340 640 340 680 L340 720", c: "#F2708A", o: 0.22 },
];
const MOTIF_NODES: Array<[number, number, string]> = [
  [520, 152, "var(--accent)"],
  [520, 264, "var(--accent)"],
  [520, 376, "var(--accent)"],
  [520, 600, "var(--accent)"],
  [520, 712, "var(--accent)"],
  [610, 376, "#46BF72"],
  [610, 488, "#46BF72"],
  [700, 432, "#D6A04A"],
  [700, 544, "#D6A04A"],
  [430, 544, "#B085F5"],
  [790, 152, "#4099FF"],
  [790, 264, "#4099FF"],
  [340, 712, "#F2708A"],
];

function GraphMotif() {
  return (
    <svg
      aria-hidden
      viewBox="0 0 1200 760"
      preserveAspectRatio="xMidYMid slice"
      className="pointer-events-none absolute inset-0 z-0 h-full w-full opacity-[0.34]"
      style={{
        WebkitMaskImage:
          "radial-gradient(ellipse 46% 42% at 50% 40%, #000 18%, transparent 72%)",
        maskImage: "radial-gradient(ellipse 46% 42% at 50% 40%, #000 18%, transparent 72%)",
      }}
    >
      <g fill="none" strokeWidth={LANE_STROKE}>
        {MOTIF_PATHS.map((p, i) => (
          <path key={i} d={p.d} stroke={p.c} opacity={p.o} />
        ))}
        {MOTIF_NODES.map(([x, y, c], i) => (
          <circle key={i} cx={x} cy={y} r={5} stroke={c} opacity={0.36} />
        ))}
        {/* 主干 HEAD：填充 + 同色柔光晕（与图谱 HEAD 画法一致） */}
        <circle cx={520} cy={488} r={11} stroke="none" fill="var(--accent)" opacity={0.13} />
        <circle cx={520} cy={488} r={5} stroke="none" fill="var(--accent)" opacity={0.5} />
      </g>
    </svg>
  );
}
