/**
 * UserSessionLinkRow — 渲染用户消息中未在正文里出现行内 `⟦SL:id⟧` 标记的 `sessionLinks` 只读胶囊，
 * 并向 `UserBubble` 提供共享的 `SessionLinkChipPill`（存在性/可跳转门禁与气泡/审计卡同源，契约 448 叶子抽离）。
 */
import type { SessionLinkDraftItem, SessionLinkMode } from '@shared/sessionLink';
import { filterStandaloneSessionLinks } from '@shared/sessionLinkChips';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { Tip } from '../Tip';
import { getLinkedSessionJumpState, openLinkedSessionTarget } from './sessionLinkJump';
import { SessionLinkModeIcon } from './SessionLinkModeIcon';

export interface SessionLinkChipPillProps {
  targetSessionId: string;
  title: string;
  mode: SessionLinkMode;
}

/** 对话内跨对话只读胶囊：目标已删/隐藏时降级为不可点静态胶囊并同步提示，不制造空点击陷阱。 */
export function SessionLinkChipPill({
  targetSessionId,
  title,
  mode,
}: SessionLinkChipPillProps): JSX.Element {
  const t = useT();
  const jumpState = useChatStore((s) =>
    getLinkedSessionJumpState(s.sessions.find((m) => m.id === targetSessionId)),
  );
  const isDispatch = mode === 'dispatch';
  const tipSub =
    jumpState === 'jumpable'
      ? t('sessionLinkOpenTarget')
      : jumpState === 'unavailable'
        ? t('sessionLinkAuditTargetUnavailable')
        : t('sessionLinkAuditTargetDeleted');
  const tip = (
    <div className="space-y-0.5">
      <div className="font-semibold text-ink">
        {isDispatch ? t('sessionLinkDispatchChipPrefix') : t('sessionLinkReadChipPrefix')} · {title}
      </div>
      <div
        className={`pt-0.5 text-[11px] font-medium ${
          jumpState === 'jumpable' ? 'text-accent' : 'text-ink-faint'
        }`}
      >
        {tipSub}
      </div>
    </div>
  );
  const toneClass = isDispatch ? 'oc-sl-dispatch' : 'oc-sl-read';
  const body = (
    <>
      <span className="oc-sl-icon" aria-hidden="true">
        <SessionLinkModeIcon mode={mode} size={12} />
      </span>
      <span>{title}</span>
    </>
  );

  if (jumpState !== 'jumpable') {
    return (
      <Tip content={tip}>
        <span className={`oc-file-chip oc-sl-chip cursor-default text-left opacity-80 ${toneClass}`}>
          {body}
        </span>
      </Tip>
    );
  }

  return (
    <Tip content={tip}>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          openLinkedSessionTarget(targetSessionId);
        }}
        className={`oc-file-chip oc-sl-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98] ${toneClass}`}
      >
        {body}
      </button>
    </Tip>
  );
}

export interface UserSessionLinkRowProps {
  sessionLinks?: SessionLinkDraftItem[];
  text?: string;
  bottomMarginClass?: string;
}

export function UserSessionLinkRow({
  sessionLinks,
  text,
  bottomMarginClass = '',
}: UserSessionLinkRowProps): JSX.Element | null {
  const standalone = filterStandaloneSessionLinks(sessionLinks, text);
  if (!standalone.length) return null;

  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${bottomMarginClass}`}>
      {standalone.map((link) => (
        <SessionLinkChipPill
          key={link.id}
          targetSessionId={link.targetSessionId}
          title={link.targetTitle || link.targetSessionId}
          mode={link.mode}
        />
      ))}
    </div>
  );
}
