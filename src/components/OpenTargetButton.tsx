// 工具栏「用外部程序打开仓库」分裂按钮（参考 codeMUX ProjectOpenTargetButton）：
// 左侧图标按钮 = 用当前默认程序直开；右侧 chevron = 展开目标列表，点选即打开并记住为默认。
import { useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import { ContextMenu, type MenuItem } from "./ContextMenu";
import {
  getOpenTargetOption,
  normalizeOpenTarget,
  OPEN_TARGET_OPTIONS,
} from "../lib/openTargets";
import { useRepo } from "../stores/repo";
import type { OpenTarget } from "../lib/types";

const MENU_WIDTH = 168;

export function OpenTargetButton() {
  const configured = useRepo((s) => s.config?.default_open_target);
  const openRepoWith = useRepo((s) => s.openRepoWith);
  const setDefaultOpenTarget = useRepo((s) => s.setDefaultOpenTarget);
  const [menuPos, setMenuPos] = useState<{ x: number; y: number } | null>(null);
  const groupRef = useRef<HTMLDivElement>(null);

  const defaultTarget = normalizeOpenTarget(configured);
  const defaultOption = getOpenTargetOption(defaultTarget);
  const DefaultIcon = defaultOption.Icon;

  const launch = (target: OpenTarget, remember: boolean) => {
    if (remember && target !== defaultTarget) {
      void setDefaultOpenTarget(target);
    }
    void openRepoWith(target);
  };

  const menuItems: MenuItem[] = OPEN_TARGET_OPTIONS.map((option) => {
    const Icon = option.Icon;
    return {
      label: option.label,
      icon: <Icon className="h-4 w-4" />,
      onSelect: () => launch(option.value, true),
    };
  });

  const toggleMenu = () => {
    if (menuPos) {
      setMenuPos(null);
      return;
    }
    const r = groupRef.current?.getBoundingClientRect();
    if (!r) return;
    // 右缘对齐分裂按钮右缘，与 codeMUX 视觉一致；ContextMenu 内部仍会避让视口边缘
    setMenuPos({ x: r.right - MENU_WIDTH, y: r.bottom + 4 });
  };

  return (
    <div
      ref={groupRef}
      className={
        "flex h-7 shrink-0 items-center overflow-hidden rounded-md transition-colors " +
        (menuPos ? "bg-accent-soft" : "hover:bg-hover")
      }
    >
      <button
        type="button"
        onClick={() => launch(defaultTarget, false)}
        title={`用 ${defaultOption.label} 打开仓库`}
        aria-label={`用 ${defaultOption.label} 打开仓库`}
        className="flex h-full w-7 items-center justify-center rounded-l-md transition-colors hover:bg-hover"
      >
        <DefaultIcon className="h-3.5 w-3.5" />
      </button>
      <button
        type="button"
        onClick={toggleMenu}
        title="选择打开方式"
        aria-label="选择打开方式"
        aria-haspopup="menu"
        aria-expanded={menuPos !== null}
        className="flex h-full w-4 items-center justify-center rounded-r-md text-faint transition-colors hover:bg-hover hover:text-ink"
      >
        <ChevronDown
          size={10}
          aria-hidden
          className={"transition-transform duration-150 " + (menuPos ? "rotate-180" : "")}
        />
      </button>
      {menuPos && (
        <ContextMenu
          x={menuPos.x}
          y={menuPos.y}
          width={MENU_WIDTH}
          anchor={groupRef}
          items={menuItems}
          onClose={() => setMenuPos(null)}
        />
      )}
    </div>
  );
}
