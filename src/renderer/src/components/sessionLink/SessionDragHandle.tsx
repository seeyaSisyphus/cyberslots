/**
 * SessionDragHandle — 总控台卡片（SessionCard / LiveSessionCard）上的纯拖拽手柄。
 *
 * 只承载「按住拖到其他对话 / 总控台卡片」这一条链路：点击不弹任何选择器，
 * 仅给一条 info toast 提示改用拖拽（避免与卡片自身的点击语义打架）。
 * 悬浮说明一律走 `<Tip>`，禁止原生 `title`。跨对话互读关闭时整颗手柄不渲染。
 */

import { Link2 } from 'lucide-react';
import type { DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent } from 'react';

import type { SessionMeta } from '@shared/types';
import { useT } from '../../i18n';
import { useSessionLinkStore } from '../../store/sessionLinkStore';
import { showToast } from '../../store/toastStore';
import { startSessionNodeDrag } from '../../utils/sessionDrag';
import { Tip } from '../Tip';

export interface SessionDragHandleProps {
  meta: SessionMeta;
  displayTitle: string;
  sourceHost?: 'sidebar' | 'mission-card';
}

export function SessionDragHandle({
  meta,
  displayTitle,
  sourceHost = 'mission-card',
}: SessionDragHandleProps): JSX.Element | null {
  const t = useT();
  const enabled = useSessionLinkStore((s) => s.settings.enabled);
  if (!enabled) return null;
  const tip = t('sessionLinkDragHandleTip');

  return (
    <Tip content={tip}>
      <button
        type="button"
        data-session-drag-handle=""
        aria-label={tip}
        draggable
        onDragStart={(e: ReactDragEvent<HTMLButtonElement>) => {
          e.stopPropagation();
          startSessionNodeDrag(e, meta, displayTitle, sourceHost);
        }}
        onClick={(e: ReactMouseEvent<HTMLButtonElement>) => {
          e.stopPropagation();
          showToast({ message: t('sessionLinkDragClickToast'), kind: 'info' });
        }}
        className="flex h-6 w-6 shrink-0 cursor-grab items-center justify-center rounded-md text-ink-faint transition hover:bg-bg-hover hover:text-ink active:cursor-grabbing"
      >
        <Link2 size={13} />
      </button>
    </Tip>
  );
}
