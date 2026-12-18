// 可拖拽分隔线：1px 极细视觉线 + 隐形扩展命中区，悬停/拖拽时柔和亮起
import { useRef } from "react";
import { PanelResizeHandle } from "react-resizable-panels";

// 竖直分隔线（横向拖拽）
export function VDivider() {
  return (
    <PanelResizeHandle className="group relative z-10 w-px cursor-col-resize bg-brd outline-none transition-colors after:absolute after:inset-y-0 after:-left-[3px] after:-right-[3px] after:content-[''] hover:bg-accent/70 data-[resize-handle-state=drag]:bg-accent" />
  );
}

// 水平分隔线（纵向拖拽）
export function HDivider() {
  return (
    <PanelResizeHandle className="group relative z-10 h-px cursor-row-resize bg-brd outline-none transition-colors after:absolute after:inset-x-0 after:-top-[3px] after:-bottom-[3px] after:content-[''] hover:bg-accent/70 data-[resize-handle-state=drag]:bg-accent" />
  );
}

// 侧栏宽度手柄（像素级，独立于 PanelGroup —— 右栏显隐不影响侧栏宽度）
export function SidebarHandle({
  width,
  onWidthChange,
}: {
  width: number;
  onWidthChange: (w: number) => void;
}) {
  const dragRef = useRef<{ startX: number; startW: number } | null>(null);
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="调整侧栏宽度"
      className="group relative z-10 w-px shrink-0 cursor-col-resize touch-none bg-brd outline-none transition-colors after:absolute after:inset-y-0 after:-left-[3px] after:-right-[3px] after:content-[''] hover:bg-accent/70"
      onPointerDown={(e) => {
        (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
        dragRef.current = { startX: e.clientX, startW: width };
      }}
      onPointerMove={(e) => {
        if (dragRef.current) onWidthChange(dragRef.current.startW + e.clientX - dragRef.current.startX);
      }}
      onPointerUp={(e) => {
        dragRef.current = null;
        (e.currentTarget as HTMLElement).releasePointerCapture(e.pointerId);
      }}
    />
  );
}
