// 菜单基元（ui-spec §4）：受控组件，调用方持 {x, y, items} 状态。
// 三份右键菜单、图谱筛选下拉（§1）与分支下拉共用：checked 勾选项 / active 当前行 /
// kind:"header" 分组标题 / footer 底部扩展槽 / maxListH 长列表内滚 / anchor 锚点 / width /
// submenu 二级菜单（提交行上的「分支 'x'」展开该分支的操作，只支持一层）。
// 点击外部 / Escape / 窗口失焦自动关闭；面板内滚动不误关闭；出现位置避让视口边缘。
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Check, ChevronRight } from "lucide-react";

export type MenuItem = MenuAction | MenuSeparator | MenuHeader;

export interface MenuAction {
  kind?: "item";
  label: string;
  /** 左侧图标（如外部打开方式的程序图标） */
  icon?: React.ReactNode;
  /** 右侧灰字提示（快捷键 / 说明 / 提交数等） */
  hint?: string;
  /** 勾选态（筛选下拉用）；只有列表里出现过 checked 才占左侧勾选位 */
  checked?: boolean;
  disabled?: boolean;
  danger?: boolean;
  /** 当前行标记：左侧 ✓ + 文字加重（分支下拉的「当前分支」） */
  active?: boolean;
  /** 悬停 tooltip（如提交者邮箱、分支完整名 → 短 hash） */
  title?: string;
  /** 行内右键（分支下拉对单个分支呼出操作菜单）；面板自身随之关闭 */
  onContextMenu?: (x: number, y: number) => void;
  /** 二级菜单：悬停或点击本行时展开到右侧；只支持一层 */
  submenu?: MenuItem[];
  onSelect?: () => void;
}

/** 分组分隔线：把「移动引用 / 派生改动 / 破坏性」几类动作隔开 */
export interface MenuSeparator {
  kind: "separator";
}

/** 分组标题行：不可交互的小节标签（如「本地分支 / 远程分支」） */
export interface MenuHeader {
  kind: "header";
  label: string;
}

function isSeparator(item: MenuItem): item is MenuSeparator {
  return item.kind === "separator";
}

function isHeader(item: MenuItem): item is MenuHeader {
  return item.kind === "header";
}

const MARGIN = 6;

/** 面板定位：先按期望位置摆，再避让视口边缘；给了 flipAt 且右侧放不下时翻到它左边 */
function usePanelPos(
  panelRef: React.RefObject<HTMLDivElement | null>,
  x: number,
  y: number,
  flipAt?: number,
) {
  const [pos, setPos] = useState({ x, y });
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    let px = x;
    if (flipAt !== undefined && x + r.width > window.innerWidth - MARGIN) {
      px = flipAt - r.width;
    }
    setPos({
      x: Math.max(MARGIN, Math.min(px, window.innerWidth - r.width - MARGIN)),
      y: Math.max(MARGIN, Math.min(y, window.innerHeight - r.height - MARGIN)),
    });
  }, [x, y, flipAt, panelRef]);
  return pos;
}

/** 一组条目（主面板与二级面板共用）：勾选位、禁用、危险、右侧 hint / chevron */
function MenuRows({
  items,
  onPick,
  onOpenSub,
  onHoverPlain,
}: {
  items: MenuItem[];
  onPick: (item: MenuAction) => void;
  /** 悬停/点击带二级菜单的行：把行元素交出去算位置 */
  onOpenSub: (item: MenuAction, row: HTMLElement) => void;
  /** 悬停到没有二级菜单的行：收起已展开的二级菜单 */
  onHoverPlain: () => void;
}) {
  // 勾选位：checked（筛选下拉）或 active（当前分支）出现时才占位，纯动作菜单排版不受影响
  const showCheck = items.some(
    (i) => !isSeparator(i) && !isHeader(i) && (i.checked !== undefined || i.active),
  );
  // checked 走 ✓ 文本（筛选下拉），active 走图标（分支下拉的当前分支）
  const checkSlot = (item: MenuAction) =>
    item.checked ? (
      <span className="w-3.5 shrink-0 text-accent-ink">✓</span>
    ) : item.active ? (
      <Check size={12} className="shrink-0 text-accent" aria-hidden />
    ) : (
      <span className="w-3.5 shrink-0" aria-hidden />
    );

  return (
    <>
      {items.map((item, i) =>
        isSeparator(item) ? (
          <div
            key={i}
            role="separator"
            className="mx-3 my-1.5 h-px bg-gradient-to-r from-transparent via-brd to-transparent"
          />
        ) : isHeader(item) ? (
          <div key={i} role="presentation" className="section-label px-3 pb-1 pt-2 text-[0.59375rem]">
            {item.label}
          </div>
        ) : item.disabled ? (
          // 禁用项不挂子菜单：展开出来也点不动，chevron 反而误导
          <button
            key={i}
            disabled
            role="menuitem"
            title={item.title}
            className="flex h-8 w-full items-center gap-2 px-3 text-left text-xs text-dim opacity-40"
          >
            {showCheck && checkSlot(item)}
            {item.icon}
            <span className={item.active ? "truncate font-medium text-ink" : "truncate"}>
              {item.label}
            </span>
            {item.hint && (
              <span className="ml-auto pl-3 font-mono text-[0.59375rem]">{item.hint}</span>
            )}
          </button>
        ) : (
          <button
            key={i}
            role="menuitem"
            aria-haspopup={item.submenu ? "menu" : undefined}
            title={item.title}
            onClick={(e) => {
              if (item.submenu) onOpenSub(item, e.currentTarget);
              else onPick(item);
            }}
            onMouseEnter={(e) => {
              if (item.submenu) onOpenSub(item, e.currentTarget);
              else onHoverPlain();
            }}
            onContextMenu={(e) => item.onContextMenu?.(e.clientX, e.clientY)}
            className={
              "flex h-8 w-full items-center gap-2 px-3 text-left text-xs transition-colors " +
              (item.danger
                ? "text-bad hover:bg-bad-soft"
                : "text-dim hover:bg-hover hover:text-ink")
            }
          >
            {showCheck && checkSlot(item)}
            {item.icon}
            <span className={item.active ? "truncate font-medium text-ink" : "truncate"}>
              {item.label}
            </span>
            {item.hint && (
              <span className="ml-auto shrink-0 pl-3 font-mono text-[0.59375rem] text-faint">
                {item.hint}
              </span>
            )}
            {item.submenu && (
              <ChevronRight
                size={12}
                className={(item.hint ? "" : "ml-auto ") + "shrink-0 text-faint"}
                aria-hidden
              />
            )}
          </button>
        ),
      )}
    </>
  );
}

const PANEL_CLASS =
  "menu-in fixed z-50 max-h-[70vh] min-w-[168px] overflow-y-auto rounded-[10px] border border-brd bg-panel py-1.5 shadow-card";

export function ContextMenu({
  x,
  y,
  items,
  onClose,
  footer,
  maxListH,
  anchor,
  width,
}: {
  x: number;
  y: number;
  items: MenuItem[];
  onClose: () => void;
  /** 面板底部扩展槽（筛选下拉的输入框走这里） */
  footer?: React.ReactNode;
  /** 列表区最大高度（px）：超出内滚，分支多时下拉不越出视口 */
  maxListH?: number;
  /** 锚点元素：它上面的按下不算「点击外部」，按钮才能做正常的开/关 toggle */
  anchor?: React.RefObject<HTMLElement | null>;
  /** 固定宽度（分支下拉等长列表用）；缺省自适应 min-w-[150px] */
  width?: number;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const subRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x, y });
  const [sub, setSub] = useState<{ label: string; x: number; y: number; items: MenuItem[] } | null>(
    null,
  );

  // 首帧按实际尺寸避让视口边缘
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    setPos({
      x: Math.max(MARGIN, Math.min(x, window.innerWidth - r.width - MARGIN)),
      y: Math.max(MARGIN, Math.min(y, window.innerHeight - r.height - MARGIN)),
    });
  }, [x, y]);

  useEffect(() => {
    // 面板内（含二级面板、或锚点上）的事件不算「外部」；window/document 之类的非 Node 事件源一律算外部
    const inside = (t: EventTarget | null) =>
      t instanceof Node &&
      (!!ref.current?.contains(t) ||
        !!subRef.current?.contains(t) ||
        !!anchor?.current?.contains(t));
    const onDown = (e: MouseEvent) => {
      if (!inside(e.target)) onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    // 只有面板**外**的滚动才关闭：长列表内滚不该把菜单滚没了
    const onScroll = (e: Event) => {
      if (!inside(e.target)) onClose();
    };
    // 捕获阶段监听：容器内滚动也能关闭
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("contextmenu", onDown, true);
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onClose);
    window.addEventListener("blur", onClose);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("contextmenu", onDown, true);
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onClose);
      window.removeEventListener("blur", onClose);
    };
  }, [onClose, anchor]);

  const pick = (item: MenuAction) => {
    onClose();
    item.onSelect?.();
  };

  // 二级菜单贴在行右缘（略微压住 4px），右侧放不下时由子面板翻到主面板左边。
  // items 每次渲染都是新数组，用 label 判同一行，避免悬停时反复重置位置。
  const openSub = (item: MenuAction, row: HTMLElement) => {
    if (!item.submenu || item.submenu.length === 0) return;
    const r = row.getBoundingClientRect();
    setSub((prev) =>
      prev?.label === item.label
        ? prev
        : { label: item.label, x: r.right - 4, y: r.top - 6, items: item.submenu! },
    );
  };

  // 被视口下缘顶上去（向上翻转）→ 缩放锚点换到底边，进场动画从底部展开
  const origin = pos.y < y ? "bottom left" : "top left";

  return (
    <>
      <div
        ref={ref}
        role="menu"
        style={{ left: pos.x, top: pos.y, transformOrigin: origin, ...(width ? { width } : {}) }}
        onContextMenu={(e) => e.preventDefault()}
        className={PANEL_CLASS}
      >
        <div
          style={maxListH ? { maxHeight: maxListH, overflowY: "auto" } : undefined}
          // 悬停到任何普通行都收起二级菜单：禁用的行不派发 mouseenter，
          // 所以在容器上按「目标不是带 submenu 的行」判断，覆盖禁用行
          onMouseOver={(e) => {
            const row = (e.target as HTMLElement).closest("[aria-haspopup='menu']");
            if (!row) setSub(null);
          }}
          onScroll={() => setSub(null)}
        >
          <MenuRows items={items} onPick={pick} onOpenSub={openSub} onHoverPlain={() => setSub(null)} />
        </div>
        {footer && <div className="mt-1 border-t border-brd-soft px-3 py-2">{footer}</div>}
      </div>
      {sub && (
        <SubPanel
          panelRef={subRef}
          x={sub.x}
          y={sub.y}
          flipAt={pos.x}
          items={sub.items}
          onPick={pick}
        />
      )}
    </>
  );
}

/** 二级面板：与主面板同款外观，多一层「右侧放不下就翻到父面板左侧」的定位 */
function SubPanel({
  panelRef,
  x,
  y,
  flipAt,
  items,
  onPick,
}: {
  panelRef: React.RefObject<HTMLDivElement | null>;
  x: number;
  y: number;
  flipAt: number;
  items: MenuItem[];
  onPick: (item: MenuAction) => void;
}) {
  const pos = usePanelPos(panelRef, x, y, flipAt);
  // 只支持一层：二级面板里的条目即使带 submenu 也剥掉，避免出现「点了没反应」的 chevron
  const flat = items.map((i) =>
    i.kind === "separator" || i.kind === "header" ? i : { ...i, submenu: undefined },
  );
  return (
    <div
      ref={panelRef}
      role="menu"
      style={{ left: pos.x, top: pos.y, transformOrigin: "top left" }}
      onContextMenu={(e) => e.preventDefault()}
      className={PANEL_CLASS}
    >
      <MenuRows items={flat} onPick={onPick} onOpenSub={() => {}} onHoverPlain={() => {}} />
    </div>
  );
}
