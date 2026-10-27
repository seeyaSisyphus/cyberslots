/**
 * WebSendConfirmDialog — 内置浏览器「工程环境数据外发」脱敏确认框（V1.5）。
 * 挂载在 App 根部，数据来自 webSendGateStore.pending（批注 / 调试抽屉 /
 * 一键报错三条发送路径过闸时设入）。展示外发内容摘要 + 敏感字段检测命中
 * （只列 key 名不列值），「仍要发送」放行、其余关闭途径均按取消兑现。
 * 样式沿用 UndoConfirmDialog/TrustDialog 的全局浮层模式。
 */

import { ShieldAlert } from 'lucide-react';

import { useEscClose } from '../hooks/useEscClose';
import { useT, type MsgKey } from '../i18n';
import { useWebSendGateStore, type WebSendKind } from '../store/webSendGateStore';
import OverlaySurface from './OverlaySurface';

/** 各类别的摘要文案 key（n = 主计数，m = 次计数，用不到的类别模板里不出现 {m}）。 */
const KIND_LABEL: Record<WebSendKind, MsgKey> = {
  annotations: 'webGateKindAnnotations',
  console: 'webGateKindConsole',
  network: 'webGateKindNetwork',
  storage: 'webGateKindStorage',
  dom: 'webGateKindDom',
  errorReport: 'webGateKindErrorReport',
  extShots: 'webGateKindExtShots',
  mixed: 'webGateKindMixed',
};

export default function WebSendConfirmDialog(): JSX.Element | null {
  const t = useT();
  const pending = useWebSendGateStore((s) => s.pending);
  const answer = useWebSendGateStore((s) => s.answer);
  const close = (): void => answer(false);
  useEscClose(!!pending, close);
  if (!pending) return null;
  return (
    <OverlaySurface
      mode="window"
      z="z-50"
      source="web.sendGate"
      className="flex items-center justify-center modal-backdrop"
      onClick={close}
    >
      <div onClick={(e) => e.stopPropagation()} className="flex max-h-[70vh] w-[440px] flex-col rounded-2xl border border-line bg-bg p-5 shadow-2xl">
        <div className="mb-3 flex items-center gap-2">
          <ShieldAlert size={17} className="shrink-0 text-warn" />
          <span className="text-sm font-semibold">{t('webGateTitle')}</span>
        </div>
        <div className="text-ui leading-6 text-ink-soft">
          {/* 外部窗口批注：没有页面 URL，url 槽位放窗口标题，文案按窗口措辞 */}
          {pending.kind === 'extShots'
            ? t('webGateBodyExtWindow', { url: pending.url })
            : t(pending.ownership === 'env' ? 'webGateBodyEnv' : 'webGateBodyExternal', { url: pending.url })}
        </div>
        {/* 外发内容摘要（类别 + 计数；值内容不在这里展开） */}
        <div className="mt-2 rounded-lg border border-line bg-bg-input px-3 py-2 text-ui">
          {t(KIND_LABEL[pending.kind], { n: pending.n, m: pending.n2 })}
        </div>
        {pending.hits.length > 0 ? (
          <div className="mt-2 rounded-lg border border-warn/40 bg-warn/10 px-3 py-2">
            <div className="text-[12px] leading-5 text-warn">{t('webGateHits')}</div>
            <div className="mt-1 flex flex-wrap gap-1">
              {pending.hits.map((k) => (
                <span key={k} className="rounded bg-warn/15 px-1.5 py-0.5 font-mono text-[11px] text-warn">{k}</span>
              ))}
            </div>
          </div>
        ) : (
          <div className="mt-2 text-[11.5px] leading-5 text-ink-faint">
            {t(pending.kind === 'annotations' || pending.kind === 'extShots' ? 'webGateNoHitsShots' : 'webGateNoHits')}
          </div>
        )}
        <div className="mt-4 flex justify-end gap-2">
          <button onClick={close} className="rounded-lg border border-line px-4 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover">
            {t('cancel')}
          </button>
          <button
            onClick={() => answer(true)}
            className="rounded-lg bg-accent px-5 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {t('webGateSend')}
          </button>
        </div>
      </div>
    </OverlaySurface>
  );
}
