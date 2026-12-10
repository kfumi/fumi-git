// 设置对话框（工具栏齿轮）：外观（主题）/ 字体 / 字号 / 缩放。
// 即时生效即时持久化，无保存按钮（与主题切换的行为一致）。
// 视觉沿用 ui-spec §4 模态基元；表单内容不走 DialogHost（那是确认动作流）。
import { useEffect, useRef, useState } from "react";
import { LoaderCircle, Minus, Plus, RotateCcw, X } from "lucide-react";
import { useTheme, THEME_LABELS } from "../theme";
import {
  useAppearance,
  UI_FONT_PRESETS,
  MONO_FONT_PRESETS,
  FONT_SCALE,
  ZOOM,
} from "../appearance";
import { aiErrorText, useAi } from "../stores/ai";
import { useRepo } from "../stores/repo";
import { normalizeOpenTarget, OPEN_TARGET_OPTIONS } from "../lib/openTargets";
import type {
  AiConfig,
  AiConfigView,
  AiLanguage,
  AiProvider,
  OpenTarget,
  ThemeMode,
} from "../lib/types";

export function SettingsDialog() {
  const open = useAppearance((s) => s.settingsOpen);
  const close = useAppearance((s) => s.closeSettings);

  // Escape 关闭（捕获阶段，避免输入框焦点拦截）
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, close]);

  if (!open) return null;
  return (
    <div
      className="overlay-in fixed inset-0 z-[60] flex items-center justify-center bg-[var(--overlay)] backdrop-blur-[2px]"
      role="dialog"
      aria-modal="true"
      aria-label="设置"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) close();
      }}
    >
      <div className="dialog-in w-[440px] max-h-[76vh] overflow-y-auto rounded-[14px] border border-brd bg-panel shadow-card">
        <header className="sticky top-0 z-10 flex items-center justify-between border-b border-brd bg-panel/95 px-5 py-3.5 backdrop-blur-sm">
          <h3 className="text-[0.875rem] font-semibold tracking-[-0.01em]">设置</h3>
          <button
            onClick={close}
            aria-label="关闭设置"
            className="flex h-6 w-6 items-center justify-center rounded-md text-faint transition-colors hover:bg-hover hover:text-ink"
          >
            <X size={14} aria-hidden />
          </button>
        </header>

        <ThemeSection />
        <FontSection />
        <ScaleSection />
        <OpenTargetSection />
        <AiSection />
      </div>
    </div>
  );
}

function Row({ label, children }: { label: string; children: React.ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-3 py-1.5">
      <span className="shrink-0 text-xs text-dim">{label}</span>
      {children}
    </div>
  );
}

function SectionTitle({ label }: { label: string }) {
  return <h4 className="section-label pb-1 pt-4">{label}</h4>;
}

function ThemeSection() {
  const mode = useTheme((s) => s.mode);
  const setMode = useTheme((s) => s.setMode);
  return (
    <section className="px-5 pb-1">
      <SectionTitle label="外观" />
      <div className="flex gap-0.5 rounded-lg border border-brd bg-panel2 p-0.5">
        {(Object.keys(THEME_LABELS) as ThemeMode[]).map((m) => (
          <button
            key={m}
            onClick={() => setMode(m)}
            aria-pressed={mode === m}
            className={
              "h-7 flex-1 rounded-md text-xs transition-colors " +
              (mode === m
                ? "bg-accent-soft font-medium text-accent-ink shadow-[inset_0_0_0_1px_var(--accent)]"
                : "text-dim hover:bg-hover hover:text-ink")
            }
          >
            {THEME_LABELS[m]}
          </button>
        ))}
      </div>
    </section>
  );
}

function FontSection() {
  const uiFont = useAppearance((s) => s.uiFont);
  const monoFont = useAppearance((s) => s.monoFont);
  const setUiFont = useAppearance((s) => s.setUiFont);
  const setMonoFont = useAppearance((s) => s.setMonoFont);
  const selectCls =
    "h-8 min-w-0 flex-1 rounded-lg border border-brd bg-panel2 px-2.5 text-xs text-ink outline-none transition-colors focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]";
  return (
    <section className="px-5 pb-1">
      <SectionTitle label="字体" />
      <Row label="界面字体">
        <select
          value={uiFont ?? ""}
          onChange={(e) => setUiFont(e.target.value || null)}
          className={selectCls}
          aria-label="界面字体"
        >
          {UI_FONT_PRESETS.map((p) => (
            <option key={p.key ?? "default"} value={p.key ?? ""}>
              {p.label}
            </option>
          ))}
        </select>
      </Row>
      <Row label="等宽字体">
        <select
          value={monoFont ?? ""}
          onChange={(e) => setMonoFont(e.target.value || null)}
          className={selectCls}
          aria-label="等宽字体"
        >
          {MONO_FONT_PRESETS.map((p) => (
            <option key={p.key ?? "default"} value={p.key ?? ""}>
              {p.label}
            </option>
          ))}
        </select>
      </Row>
      {/* 预览：hash 用等宽、正文用界面字体，选中即换 */}
      <div className="mt-2 rounded-lg border border-brd-soft bg-panel2 px-3 py-2.5 text-xs text-dim">
        提交图谱是主角 <span className="font-mono text-accent-ink">5d16d09</span> AaBb 与国
      </div>
    </section>
  );
}

function Stepper({
  value,
  min,
  max,
  onBump,
  onReset,
  hint,
  ariaLabel,
}: {
  value: number;
  min: number;
  max: number;
  onBump: (dir: 1 | -1) => void;
  onReset: () => void;
  hint?: string;
  ariaLabel: string;
}) {
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  return (
    <div className="flex items-center gap-1">
      <button
        className="btn-ghost icon-btn"
        aria-label={`${ariaLabel}减小`}
        disabled={value <= min}
        onClick={() => onBump(-1)}
      >
        <Minus size={12} aria-hidden />
      </button>
      <span className="tnum w-11 text-center text-xs font-medium">{pct(value)}</span>
      <button
        className="btn-ghost icon-btn"
        aria-label={`${ariaLabel}增大`}
        disabled={value >= max}
        onClick={() => onBump(1)}
      >
        <Plus size={12} aria-hidden />
      </button>
      <button
        className="btn-ghost icon-btn"
        aria-label={`${ariaLabel}还原`}
        title="还原 100%"
        disabled={value === 1}
        onClick={onReset}
      >
        <RotateCcw size={12} aria-hidden />
      </button>
      {hint && <span className="pl-1 text-[0.65625rem] text-faint">{hint}</span>}
    </div>
  );
}

function ScaleSection() {
  const fontScale = useAppearance((s) => s.fontScale);
  const zoom = useAppearance((s) => s.zoom);
  const bumpFontScale = useAppearance((s) => s.bumpFontScale);
  const resetFontScale = useAppearance((s) => s.resetFontScale);
  const bumpZoom = useAppearance((s) => s.bumpZoom);
  const resetZoom = useAppearance((s) => s.resetZoom);
  return (
    <section className="px-5 pb-1">
      <SectionTitle label="大小" />
      <Row label="字号">
        <Stepper
          value={fontScale}
          min={FONT_SCALE.min}
          max={FONT_SCALE.max}
          onBump={bumpFontScale}
          onReset={resetFontScale}
          ariaLabel="字号"
          hint="只缩放文字"
        />
      </Row>
      <Row label="缩放">
        <Stepper
          value={zoom}
          min={ZOOM.min}
          max={ZOOM.max}
          onBump={bumpZoom}
          onReset={resetZoom}
          ariaLabel="缩放"
          hint="Ctrl+= / - / 0"
        />
      </Row>
    </section>
  );
}

function OpenTargetSection() {
  const configured = useRepo((s) => s.config?.default_open_target);
  const setDefaultOpenTarget = useRepo((s) => s.setDefaultOpenTarget);
  const current = normalizeOpenTarget(configured);
  const selectCls =
    "h-8 min-w-0 flex-1 rounded-lg border border-brd bg-panel2 px-2.5 text-xs text-ink outline-none transition-colors focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)]";
  return (
    <section className="px-5 pb-1">
      <SectionTitle label="外部打开" />
      <Row label="默认程序">
        <select
          value={current}
          onChange={(e) => void setDefaultOpenTarget(e.target.value as OpenTarget)}
          className={selectCls}
          aria-label="默认外部打开程序"
        >
          {OPEN_TARGET_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>
              {opt.label}
            </option>
          ))}
        </select>
      </Row>
    </section>
  );
}

/** 各服务商的官方端点（placeholder 与默认值提示共用） */
const PROVIDER_HINT: Record<AiProvider, { base: string; models: string[] }> = {
  anthropic: {
    base: "https://api.anthropic.com",
    models: ["claude-sonnet-5-5", "claude-opus-5-5", "claude-haiku-5-5"],
  },
  openai: {
    base: "https://api.openai.com/v1",
    models: ["gpt-4.1", "gpt-4o", "deepseek-chat"],
  },
};

const inputCls =
  "h-8 min-w-0 flex-1 rounded-lg border border-brd bg-panel2 px-2.5 font-mono text-xs text-ink outline-none transition-colors placeholder:text-faint focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] disabled:opacity-40";
const selectCls =
  "h-8 min-w-0 flex-1 rounded-lg border border-brd bg-panel2 px-2.5 text-xs text-ink outline-none transition-colors focus:border-accent focus:shadow-[0_0_0_3px_var(--accent-soft)] disabled:opacity-40";

/**
 * AI 提交信息生成（ui-spec §4 增补）。
 *
 * 本区是「设置即时生效、无保存按钮」规则的**唯一例外**：API 密钥不可回读，
 * 填错必须能立刻看到错误，所以配置与密钥走同一个显式「保存」。
 */
function AiSection() {
  const cfg = useAi((s) => s.config);
  const status = useAi((s) => s.status);
  const error = useAi((s) => s.error);
  const saveConfig = useAi((s) => s.saveConfig);
  const testConnection = useAi((s) => s.testConnection);

  const [form, setForm] = useState<AiConfig>(() => toForm(cfg));
  const [apiKey, setApiKey] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [testResult, setTestResult] = useState<"ok" | "fail" | null>(null);

  // 首次拿到配置（hydrate 是异步的）时回填表单
  const hydrated = useRef(false);
  useEffect(() => {
    if (cfg && !hydrated.current) {
      hydrated.current = true;
      setForm(toForm(cfg));
    }
  }, [cfg]);

  // 打开设置时清掉上一次的失败（提交卡片的生成错误不该在这里一直挂着红字）
  useEffect(() => {
    useAi.getState().clearError();
  }, []);

  const patch = (p: Partial<AiConfig>) => {
    setForm((f) => ({ ...f, ...p }));
    setSaved(false);
    setTestResult(null);
  };

  const doSave = async () => {
    setSaving(true);
    const ok = await saveConfig(form, apiKey.trim() || null);
    setSaving(false);
    if (ok) {
      setApiKey("");
      setSaved(true);
      setTestResult(null);
    }
  };

  const doTest = async () => {
    setTestResult(null);
    // 用**眼前这套表单值**测，而不是磁盘上已保存的：用户改完还没保存时，
    // 他期望验证的就是刚填的端点与密钥。
    const ok = await testConnection(form, apiKey.trim() || null);
    setTestResult(ok ? "ok" : "fail");
  };

  const hint = PROVIDER_HINT[form.provider];
  const busy = saving || status === "testing";
  // 已保存的密钥，或刚在输入框里填的（还没保存）都算「有密钥可测」
  const hasAnyKey = !!cfg?.has_key || apiKey.trim().length > 0;

  return (
    <section className="px-5 pb-5">
      <SectionTitle label="AI 提交信息" />
      <Row label="启用">
        <label className="flex cursor-pointer items-center gap-2 text-xs text-dim">
          <input
            type="checkbox"
            checked={form.enabled}
            onChange={(e) => patch({ enabled: e.target.checked })}
            className="accent-accent"
          />
          根据暂存改动生成
        </label>
      </Row>

      <Row label="服务商">
        <select
          value={form.provider}
          onChange={(e) => {
            const provider = e.target.value as AiProvider;
            // 切服务商时把模型重置为该家的默认，避免留下另一家的模型名
            patch({ provider, model: PROVIDER_HINT[provider].models[0], base_url: "" });
          }}
          disabled={!form.enabled}
          className={selectCls}
          aria-label="服务商"
        >
          <option value="anthropic">Anthropic</option>
          <option value="openai">OpenAI 兼容</option>
        </select>
      </Row>

      <Row label="Base URL">
        <input
          value={form.base_url}
          onChange={(e) => patch({ base_url: e.target.value })}
          disabled={!form.enabled}
          placeholder={hint.base}
          spellCheck={false}
          className={inputCls}
          aria-label="Base URL"
        />
      </Row>

      <Row label="模型">
        <input
          value={form.model}
          onChange={(e) => patch({ model: e.target.value })}
          disabled={!form.enabled}
          list="ai-models"
          spellCheck={false}
          className={inputCls}
          aria-label="模型"
        />
        <datalist id="ai-models">
          {hint.models.map((m) => (
            <option key={m} value={m} />
          ))}
        </datalist>
      </Row>

      <Row label="语言">
        <select
          value={form.language}
          onChange={(e) => patch({ language: e.target.value as AiLanguage })}
          disabled={!form.enabled}
          className={selectCls}
          aria-label="生成语言"
        >
          <option value="auto">跟随仓库历史</option>
          <option value="zh">简体中文</option>
          <option value="en">English</option>
        </select>
      </Row>

      <Row label="API 密钥">
        <input
          type="password"
          value={apiKey}
          onChange={(e) => {
            setApiKey(e.target.value);
            setSaved(false);
          }}
          disabled={!form.enabled}
          placeholder={cfg?.has_key ? "已保存（留空则不改）" : "粘贴密钥"}
          autoComplete="off"
          className={inputCls}
          aria-label="API 密钥"
        />
      </Row>

      <p className="mt-1 text-[0.625rem] leading-relaxed text-faint">
        密钥存进系统凭据库（Windows 凭据管理器 / macOS 钥匙串 / Linux Secret Service），
        不写进配置文件、不回传界面。
      </p>

      <div className="mt-2.5 flex flex-wrap items-center gap-2">
        <button onClick={() => void doSave()} disabled={busy} className="btn-primary h-8 px-3">
          {saving ? <LoaderCircle size={12} className="animate-spin" aria-hidden /> : null}
          保存
        </button>
        <button
          onClick={() => void doTest()}
          disabled={busy || !hasAnyKey}
          title={hasAnyKey ? "发一次极小的请求验证密钥与端点" : "先填写或保存密钥"}
          className="btn-ghost h-8"
        >
          {status === "testing" && <LoaderCircle size={12} className="animate-spin" aria-hidden />}
          测试连接
        </button>
        {cfg?.has_key && (
          <button
            onClick={() => void saveConfig(form, null, true).then(() => setSaved(true))}
            disabled={busy}
            className="btn-ghost h-8 text-bad"
          >
            清除密钥
          </button>
        )}
        <span className="ml-auto text-[0.625rem] text-faint">
          {saved ? "已保存" : testResult === "ok" ? "连接正常" : ""}
        </span>
      </div>

      {(error || testResult === "fail") && (
        <p className="mt-2 rounded-lg border border-bad/30 bg-bad-soft px-2.5 py-1.5 text-[0.65625rem] leading-relaxed text-bad">
          {error ? aiErrorText(error) : "连接失败，请检查密钥与端点"}
        </p>
      )}
    </section>
  );
}

/** 后端视图 → 表单（丢掉 has_key，它不参与编辑） */
function toForm(view: AiConfigView | null): AiConfig {
  if (!view) {
    return {
      enabled: false,
      provider: "anthropic",
      base_url: "",
      model: "claude-sonnet-5-5",
      language: "auto",
    };
  }
  return {
    enabled: view.enabled,
    provider: view.provider,
    base_url: view.base_url,
    model: view.model,
    language: view.language,
  };
}
