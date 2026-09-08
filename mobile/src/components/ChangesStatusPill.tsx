/**
 * ChangesStatusPill — 输入框上方 rails 行条：会话存在文件变更时浮现，
 * 单行纯触发器（Trigger），整行点按直接呼起 WorkspaceFilesSheet 的变更列表。
 *
 * 样式遵循 rails 行条范式（LiveScreenPill / GoalStatusPill 同款）：
 * 20px 定宽居中图标槽（h-5 w-5）+ gap-1.5，右侧展示 +adds / −dels（真减号 U+2212）与微箭头。
 */
import { ChevronRight, FileCode2 } from 'lucide-react';

import { haptics } from '../services/haptics';
import { useT } from '../i18n';

export interface ChangesStatusPillProps {
  count: number;
  adds?: number;
  dels?: number;
  separator?: boolean;
  onOpen: () => void;
}

export function ChangesStatusPill({
  count,
  adds = 0,
  dels = 0,
  separator = false,
  onOpen,
}: ChangesStatusPillProps): JSX.Element | null {
  const t = useT();

  if (count <= 0) return null;

  return (
    <div
      className="bg-bg-panel"
      style={separator ? { borderTop: '1px solid color-mix(in srgb, var(--line) 40%, transparent)' } : undefined}
    >
      <button
        type="button"
        onClick={() => {
          haptics.impact('light');
          onOpen();
        }}
        className="flex w-full items-center gap-1.5 px-3 py-1 text-left text-[11.5px] active:bg-bg-hover"
        style={{ color: 'var(--ink-faint)' }}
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
        <ChevronRight size={12} className="shrink-0 text-ink-faint ml-0.5" />
      </button>
    </div>
  );
}
export default ChangesStatusPill;
