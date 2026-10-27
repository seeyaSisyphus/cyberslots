/**
 * WebExternalAnnotateDialog — 来源 2「日常浏览器批注」浮层（V1.5 无 CDP 降级形态）。
 * 挂载在 App 根部，数据来自 webExternalAnnotateStore：
 *   pick — 系统窗口网格（desktopCapturer 枚举，缩略图 + 窗口名）；
 *   edit — 整窗截图平铺展示（适配宽度、可滚动），拖框（≥6px，与注入层框选
 *          同手感）+ 每框一句指令（Enter 确认），底部「发送」。
 * 框坐标一律截图像素系：显示层按 scale = 图像宽 / 显示宽换算，无 DOM 信息
 * （刻意降级）。样式沿用 WebSendConfirmDialog/WebAcceptCompareDialog 的全局
 * 浮层模式；Esc/点遮罩关闭。
 */

import { useEffect, useRef, useState } from 'react';

import { Tip } from './Tip';
import { AppWindow, RotateCw, Send, Trash2, X } from 'lucide-react';
import { BrandSpinner } from './brand';

import { useEscClose } from '../hooks/useEscClose';
import { usePasteImages } from '../hooks/usePasteImages';
import { PastedImageTray } from './PastedImageTray';
import OverlaySurface from './OverlaySurface';
import { useT } from '../i18n';
import { useWebExternalAnnotateStore } from '../store/webExternalAnnotateStore';

/** 拖框生效阈值（显示 px，与注入层 annotationLayer 的 6px 位移同手感）。 */
const DRAG_MIN_PX = 6;

/** 编辑相：截图 + 拖框层。框在 store 里存图像像素，这里按显示宽度换算渲染。 */
function EditCanvas(): JSX.Element {
  const t = useT();
  const capture = useWebExternalAnnotateStore((s) => s.capture);
  const regions = useWebExternalAnnotateStore((s) => s.regions);
  const addRegion = useWebExternalAnnotateStore((s) => s.addRegion);
  const setActiveRegion = useWebExternalAnnotateStore((s) => s.setActiveRegion);
  const wrapRef = useRef<HTMLDivElement>(null);
  /** 拖拽起点（显示 px，相对截图左上角）；非 null = 拖拽中。 */
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  /** 位移超阈值后的在拖框（显示 px）。 */
  const [draft, setDraft] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  /** 截图显示宽度（CSS px；ResizeObserver 跟随）。 */
  const [dispW, setDispW] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setDispW(el.clientWidth));
    ro.observe(el);
    setDispW(el.clientWidth);
    return () => ro.disconnect();
  }, []);

  // 显示 px → 截图像素的换算系数（图像适配容器宽度，高度等比；capture 缺席时取 1 占位）
  const scale = capture && dispW > 0 ? capture.width / dispW : 1;

  /** 事件坐标 → 截图内显示 px（钳在图内）。 */
  const toLocal = (e: MouseEvent | React.MouseEvent): { x: number; y: number } => {
    const r = wrapRef.current!.getBoundingClientRect();
    return {
      x: Math.min(Math.max(e.clientX - r.left, 0), r.width),
      y: Math.min(Math.max(e.clientY - r.top, 0), r.height),
    };
  };

  const onMouseDown = (e: React.MouseEvent): void => {
    if (e.button !== 0) return;
    dragStart.current = toLocal(e);
    setDraft(null);
    e.preventDefault(); // 禁掉图片拖拽/文本选中
  };

  // 拖拽期间移动/松开挂 window：指针滑出截图区也能连续收尾
  useEffect(() => {
    const onMove = (e: MouseEvent): void => {
      const start = dragStart.current;
      if (!start) return;
      const cur = toLocal(e);
      const dx = cur.x - start.x;
      const dy = cur.y - start.y;
      if (Math.abs(dx) < DRAG_MIN_PX && Math.abs(dy) < DRAG_MIN_PX) return;
      setDraft({ x: Math.min(start.x, cur.x), y: Math.min(start.y, cur.y), w: Math.abs(dx), h: Math.abs(dy) });
    };
    const onUp = (e: MouseEvent): void => {
      const start = dragStart.current;
      dragStart.current = null;
      if (!start) return;
      const cur = toLocal(e);
      const w = Math.abs(cur.x - start.x);
      const h = Math.abs(cur.y - start.y);
      setDraft(null);
      if (w < DRAG_MIN_PX && h < DRAG_MIN_PX) return; // 微小位移 = 误触，不成框
      addRegion({
        x: Math.round(Math.min(start.x, cur.x) * scale),
        y: Math.round(Math.min(start.y, cur.y) * scale),
        width: Math.max(1, Math.round(w * scale)),
        height: Math.max(1, Math.round(h * scale)),
      });
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
    // scale 随窗口 resize 变化；闭包每拍重建代价可忽略
  });

  // capture 必在（edit 相由 store 保证）；守卫放所有 hooks 之后
  if (!capture) return <></>;

  return (
    <div className="min-h-0 min-w-0 flex-1 overflow-auto bg-bg-input p-2">
      <Tip content={t('webExtEditHint')}>
      <div
        ref={wrapRef}
        className="relative cursor-crosshair select-none"
        onMouseDown={onMouseDown}
      >
        <img src={capture.dataUrl} alt={capture.windowTitle} draggable={false} className="block h-auto w-full" />
        {/* 已成框（图像像素 → 显示 px 换算渲染） */}
        {dispW > 0 && regions.map((r, i) => (
          <Tip content={r.instruction || t('webExtInstructionPlaceholder')}>
          <button
            key={r.id}
            className="absolute rounded-md border-2 border-accent bg-accent/10 transition hover:bg-accent/20"
            style={{ left: r.box.x / scale, top: r.box.y / scale, width: r.box.width / scale, height: r.box.height / scale }}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={() => setActiveRegion(r.id)}
          >
            <span className="absolute -left-1 -top-2.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-accent px-1 text-[10px] font-semibold text-white">
              {i + 1}
            </span>
          </button>
          </Tip>
        ))}
        {/* 在拖框（虚线预览） */}
        {draft && (
          <div
            className="pointer-events-none absolute rounded-md border-[1.5px] border-dashed border-accent bg-accent/5"
            style={{ left: draft.x, top: draft.y, width: draft.w, height: draft.h }}
          />
        )}
      </div>
      </Tip>
    </div>
  );
}

export default function WebExternalAnnotateDialog(): JSX.Element | null {
  const t = useT();
  const phase = useWebExternalAnnotateStore((s) => s.phase);
  const windows = useWebExternalAnnotateStore((s) => s.windows);
  const loading = useWebExternalAnnotateStore((s) => s.loading);
  const captureFailed = useWebExternalAnnotateStore((s) => s.captureFailed);
  const capture = useWebExternalAnnotateStore((s) => s.capture);
  const regions = useWebExternalAnnotateStore((s) => s.regions);
  const activeRegionId = useWebExternalAnnotateStore((s) => s.activeRegionId);
  const sending = useWebExternalAnnotateStore((s) => s.sending);
  const close = useWebExternalAnnotateStore((s) => s.close);
  const refresh = useWebExternalAnnotateStore((s) => s.refresh);
  const pick = useWebExternalAnnotateStore((s) => s.pick);
  const updateRegion = useWebExternalAnnotateStore((s) => s.updateRegion);
  const removeRegion = useWebExternalAnnotateStore((s) => s.removeRegion);
  const send = useWebExternalAnnotateStore((s) => s.send);
  useEscClose(!!phase && !sending, close);
  // 指令输入框贴图：随外部批注消息附件发送（托盘可见才带）
  const paste = usePasteImages();
  useEffect(() => { if (!phase) paste.clear(); }, [phase]);

  /** 指令输入框引用（activeRegionId 变化时聚焦对应行）。 */
  const inputRefs = useRef(new Map<string, HTMLInputElement>());
  useEffect(() => {
    if (activeRegionId) inputRefs.current.get(activeRegionId)?.focus();
  }, [activeRegionId]);

  if (!phase) return null;
  const sendDisabled = !regions.length || regions.some((r) => !r.instruction.trim()) || sending;

  // 编辑类弹窗：点击空白处不关闭（防误触丢失未保存的标注草稿）；仅 Esc / 关闭按钮可关
  return (
    <OverlaySurface mode="window" z="z-50" source="web.extAnnotate" className="flex items-center justify-center modal-backdrop">
      <div className="flex h-[86vh] w-[min(1100px,94vw)] flex-col rounded-2xl border border-line bg-bg shadow-2xl">
        {/* 头行：标题 + 窗口名 + 操作 */}
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 py-2.5">
          <AppWindow size={15} className="shrink-0 text-accent" />
          <span className="text-sm font-semibold">
            {phase === 'pick' ? t('webExtPickTitle') : t('webExtEditTitle')}
          </span>
          {phase === 'edit' && capture && (
            <Tip content={capture.windowTitle}>
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink-faint">
              {capture.windowTitle} · {capture.width}×{capture.height}px
            </span>
            </Tip>
          )}
          {phase === 'pick' && (
            <Tip content={t('webExtPickRefresh')} side="bottom">
            <button
              className="ml-auto shrink-0 rounded p-1 text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:opacity-40"
              disabled={loading}
              onClick={() => void refresh()}
            >
              {loading ? <BrandSpinner size={13} color="var(--accent)" /> : <RotateCw size={13} />}
            </button>
            </Tip>
          )}
          <Tip content={t('cancel')} side="bottom">
          <button
            className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink active:scale-95 ${phase === 'pick' ? '' : 'ml-auto'}`}
            onClick={close}
            aria-label={t('cancel')}
          >
            <X size={14} />
          </button>
          </Tip>
        </div>

        {phase === 'pick' ? (
          <div className="min-h-0 flex-1 overflow-y-auto p-4">
            {captureFailed && (
              <div className="mb-3 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2 text-[12px] text-warn">
                {t('webExtCaptureFailed')}
              </div>
            )}
            {loading && !windows.length ? (
              <div className="flex items-center justify-center gap-2 py-16 text-ui text-ink-soft">
                <BrandSpinner size={15} color="var(--accent)" />
                {t('webExtPickLoading')}
              </div>
            ) : !windows.length ? (
              <div className="py-16 text-center text-ui text-ink-faint">{t('webExtPickEmpty')}</div>
            ) : (
              <div className="grid grid-cols-3 gap-3">
                {windows.map((w) => (
                  <button
                    key={w.id}
                    className="flex min-w-0 flex-col overflow-hidden rounded-lg border border-line bg-bg-input transition hover:border-accent hover:shadow-md"
                    onClick={() => void pick(w.id)}
                  >
                    <div className="flex aspect-video items-center justify-center bg-black/20">
                      {w.thumbDataUrl
                        ? <img src={w.thumbDataUrl} alt="" className="h-full w-full object-contain" />
                        : <AppWindow size={22} className="text-ink-faint" />}
                    </div>
                    <Tip content={w.name}>
                    <span className="truncate px-2 pt-1.5 text-left text-[12px] text-ink-soft">
                      {w.name}
                    </span>
                    </Tip>
                    {(w.app || w.minimized) && (
                      <span className="truncate px-2 pb-1 text-left text-[10.5px] text-ink-faint">
                        {w.app}{w.minimized ? ` · ${t('webExtMinimized')}` : ''}
                      </span>
                    )}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {/* 降级形态说明（无 DOM 信息，坐标为截图像素——消息里也会明说） */}
            <div className="shrink-0 border-b border-line bg-warn/10 px-4 py-1.5 text-[11.5px] leading-4 text-warn">
              {t('webExtNoDomNote')}
            </div>
            <div className="flex min-h-0 flex-1">
              <EditCanvas />
              {/* 框列表：序号 + 指令输入（Enter 确认）+ 删除 */}
              <div className="flex w-64 shrink-0 flex-col border-l border-line">
                <div className="border-b border-line px-3 py-1.5 text-[11px] font-medium text-ink-soft">
                  {t('webExtRegionCount', { n: regions.length })}
                </div>
                <div className="min-h-0 flex-1 overflow-y-auto">
                  {regions.map((r, i) => (
                    <div key={r.id} className="flex items-start gap-1.5 border-b border-line/50 px-2.5 py-2">
                      <span className="mt-1 flex h-4 min-w-4 shrink-0 items-center justify-center rounded-full bg-accent/15 px-1 text-[10px] font-semibold text-accent">
                        {i + 1}
                      </span>
                      <div className="min-w-0 flex-1">
                        <input
                          ref={(el) => {
                            if (el) inputRefs.current.set(r.id, el);
                            else inputRefs.current.delete(r.id);
                          }}
                          value={r.instruction}
                          placeholder={t('webExtInstructionPlaceholder')}
                          className="w-full rounded border border-line bg-bg px-1.5 py-1 text-[12px] text-ink outline-none focus:border-accent"
                          onChange={(e) => updateRegion(r.id, e.target.value)}
                          onPaste={paste.paste}
                          onKeyDown={(e) => { if (e.key === 'Enter') e.currentTarget.blur(); }}
                        />
                        <div className="mt-0.5 text-[10.5px] text-ink-faint">
                          {r.box.x},{r.box.y} · {r.box.width}×{r.box.height}px
                        </div>
                      </div>
                      <Tip content={t('webExtDeleteRegion')}>
                      <button
                        className="mt-1 shrink-0 rounded p-0.5 text-ink-faint transition hover:bg-bg-hover hover:text-err"
                        onClick={() => removeRegion(r.id)}
                      >
                        <Trash2 size={12} />
                      </button>
                      </Tip>
                    </div>
                  ))}
                  {!regions.length && (
                    <div className="px-3 py-6 text-center text-[11.5px] leading-5 text-ink-faint">
                      {t('webExtEditHint')}
                    </div>
                  )}
                </div>
                <div className="shrink-0 border-t border-line p-2.5">
                  <PastedImageTray images={paste.images} onRemove={paste.remove} className="mb-2" />
                  <button
                    className="flex w-full items-center justify-center gap-1.5 rounded-lg bg-accent px-3 py-1.5 text-ui font-medium text-white transition hover:opacity-90 disabled:opacity-40"
                    disabled={sendDisabled}
                    onClick={() => void send(paste.paths)}
                  >
                    {sending ? <BrandSpinner size={13} color="#fff" /> : <Send size={12} />}
                    {t('webExtSend', { n: regions.length })}
                  </button>
                </div>
              </div>
            </div>
          </>
        )}
      </div>
    </OverlaySurface>
  );
}
