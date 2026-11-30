/**
 * WebDebugMagicCard — 移动端调试数据魔法贴卡（与桌面 UserBubble.WebDebugMagicCard 同构）。
 *
 * 历史消息与队列出队桥接气泡（disp-* / steer-*）共用：展示类别图标、标题、URL、
 * 用户附言与最多 3 条摘要，并将完整原始报告折叠进 <details>，避免原始网络/控制台
 * 报告在对话流内铺屏。
 */

import { Braces, Database, Globe, Terminal } from 'lucide-react';
import type { WebDebugCard } from '@shared/types';
import { webDebugCardKindI18nKey } from '@shared/webDebugCard';
import { useT } from '../i18n';

export function WebDebugMagicCard({
  card,
  rawText,
}: {
  card: WebDebugCard;
  rawText: string;
}): JSX.Element {
  const t = useT();
  const icon =
    card.kind === 'console' ? (
      <Terminal size={13} />
    ) : card.kind === 'network' ? (
      <Globe size={13} />
    ) : card.kind === 'mixed' ? (
      <Braces size={13} />
    ) : (
      <Database size={13} />
    );
  const kindLabel = t(webDebugCardKindI18nKey(card.kind));
  return (
    <div
      data-web-debug-card={card.kind}
      className="rounded-xl border px-3 py-2 text-left"
      style={{
        borderColor: 'var(--line)',
        background: 'var(--bg-panel)',
      }}
    >
      <div className="flex items-center gap-2 text-[12.5px] font-semibold" style={{ color: 'var(--ink)' }}>
        <span
          className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg border"
          style={{
            borderColor: 'var(--line)',
            background: 'var(--bg-input)',
            color: 'var(--ink-soft)',
          }}
        >
          {icon}
        </span>
        <span className="min-w-0 truncate">{t('dbgMagicTitle', { kind: kindLabel, n: card.n })}</span>
      </div>
      {card.url && (
        <div className="mt-1.5 truncate font-mono text-[11px]" style={{ color: 'var(--ink-faint)' }}>
          {card.url}
        </div>
      )}
      {card.prompt && (
        <div className="mt-1.5 whitespace-pre-wrap break-words text-[12px] leading-5" style={{ color: 'var(--ink-soft)' }}>
          {card.prompt}
        </div>
      )}
      {card.summary && card.summary.length > 0 && (
        <div
          className="mt-1.5 space-y-0.5 border-t pt-1.5"
          style={{ borderColor: 'var(--line)' }}
        >
          {card.summary.map((line, i) => (
            <div key={i} className="truncate font-mono text-[11px]" style={{ color: 'var(--ink-soft)' }}>
              {line}
            </div>
          ))}
        </div>
      )}
      {!!rawText && (
        <details
          className="mt-1.5"
          onClick={(e) => e.stopPropagation()}
        >
          <summary
            className="cursor-pointer select-none text-[11px]"
            style={{ color: 'var(--ink-faint)' }}
          >
            {t('dbgRaw')}
          </summary>
          <pre
            className="mt-1.5 max-h-48 overflow-auto whitespace-pre-wrap break-all rounded-lg border p-2 font-mono text-[10.5px] leading-4"
            style={{
              borderColor: 'var(--line)',
              background: 'var(--bg)',
              color: 'var(--ink-soft)',
            }}
          >
            {rawText}
          </pre>
        </details>
      )}
    </div>
  );
}
