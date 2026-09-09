/**
 * ChangesStatusPill — 输入框上方 rails 行条：会话存在文件变更时浮现，
 * 单行纯触发器（Trigger），整行点按直接呼起 WorkspaceFilesSheet 的变更列表。
 * 右侧 X 按钮支持关闭（rail-row-out 平滑离场）；关闭后清单真更新
 * （增删文件 / 行数变化）时自动重新出现（rail-row-in 弹入），逻辑与桌面 ChangesBar 同构。
 *
 * 样式遵循 rails 行条范式（LiveScreenPill / GoalStatusPill 同款）：
 * 20px 定宽居中图标槽（h-5 w-5）+ gap-1.5，右侧展示 +adds / −dels（真减号 U+2212）。
 */
import { useState } from 'react';
import { FileCode2, X } from 'lucide-react';

import type { RemoteSessionChangeEntry } from '../rpc/protocol';
import { haptics } from '../services/haptics';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { changesSignature, resolveVisibleChanges } from './changesVisibility';

export interface ChangesStatusPillProps {
  sessionId: string;
  entries: RemoteSessionChangeEntry[];
  separator?: boolean;
  onOpen: () => void;
}

export function ChangesStatusPill({
  sessionId,
  entries,
  separator = false,
  onOpen,
}: ChangesStatusPillProps): JSX.Element | null {
  const t = useT();
  const changesDismissed = useRemoteStore((s) => s.changesDismissed[sessionId]);
  const dismissChanges = useRemoteStore((s) => s.dismissChanges);
  const visible = resolveVisibleChanges(entries, changesDismissed);
  // 离场态派生自「正在关闭的签名」：点击 X 记录当前清单签名并播 rail-row-out；
  // 210ms 窗口内清单若真更新（签名变化）→ 离场态自动失效，行条带新内容原地弹出。
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);
  const signature = visible ? changesSignature(entries) : null;
  const dismissing = dismissingSig !== null && dismissingSig === signature;

  if (!visible) return null;

  const count = visible.length;
  const tracked = visible.filter((c) => c.tracked !== false);
  const adds = tracked.reduce((sum, c) => sum + (c.adds || 0), 0);
  const dels = tracked.reduce((sum, c) => sum + (c.dels || 0), 0);

  return (
    <div
      className={`bg-bg-panel ${dismissing ? 'rail-row-out' : 'rail-row-in'}`}
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <div className="flex items-center px-3 py-1 text-[11.5px]" style={{ color: 'var(--ink-faint)' }}>
        <button
          type="button"
          onClick={() => {
            haptics.impact('light');
            onOpen();
          }}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:opacity-70 transition"
        >
          <span className="flex h-5 w-5 shrink-0 items-center justify-center">
            <FileCode2 size={12} style={{ color: 'var(--ink-soft)' }} />
          </span>
          <span className="shrink-0 font-medium" style={{ color: 'var(--ink)' }}>
            {t('changesPillCount', { n: count })}
          </span>
          <span className="min-w-0 flex-1" />
          {(adds > 0 || dels > 0) && (
            <div className="flex items-center gap-1.5 shrink-0 font-mono text-[10.5px] tabular-nums">
              {adds > 0 && <span style={{ color: 'var(--ok)' }}>+{adds}</span>}
              {dels > 0 && <span style={{ color: 'var(--err)' }}>−{dels}</span>}
            </div>
          )}
        </button>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            haptics.impact('light');
            if (dismissing) return;
            const sig = changesSignature(entries);
            setDismissingSig(sig);
            setTimeout(() => {
              dismissChanges(sessionId, sig);
              setDismissingSig(null);
            }, 210);
          }}
          title={t('changesDismissHint')}
          aria-label={t('changesDismissHint')}
          className="flex h-5 w-5 shrink-0 items-center justify-center rounded transition active:bg-bg-hover text-ink-faint active:text-ink"
        >
          <X size={12} />
        </button>
      </div>
    </div>
  );
}
export default ChangesStatusPill;
