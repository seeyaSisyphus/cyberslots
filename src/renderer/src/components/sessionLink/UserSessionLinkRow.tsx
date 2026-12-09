/**
 * UserSessionLinkRow — 渲染用户消息中未在正文里出现行内 `⟦SL:id⟧` 标记的 `sessionLinks` 只读胶囊。
 * 用于移动端或无行内标记来源发送的关联会话展示，点击跳转目标会话（契约 448 叶子抽离）。
 */
import type { SessionLinkDraftItem } from '@shared/sessionLink';
import { makeSessionLinkMarker } from '@shared/sessionLinkChips';
import { useT } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { Tip } from '../Tip';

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
  const t = useT();
  if (!sessionLinks?.length) return null;

  const sourceText = text ?? '';
  const standalone = sessionLinks.filter((link) => !sourceText.includes(makeSessionLinkMarker(link.id)));
  if (!standalone.length) return null;

  return (
    <div className={`flex flex-wrap items-center gap-1.5 ${bottomMarginClass}`}>
      {standalone.map((link) => {
        const isDispatch = link.mode === 'dispatch';
        const tip = (
          <div className="space-y-0.5">
            <div className="font-semibold text-ink">
              {isDispatch ? t('sessionLinkDispatchChipPrefix') : t('sessionLinkReadChipPrefix')} · {link.targetTitle}
            </div>
            <div className="pt-0.5 text-[11px] font-medium text-accent">{t('sessionLinkOpenTarget')}</div>
          </div>
        );
        return (
          <Tip key={link.id} content={tip}>
            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                useChatStore.getState().selectSession(link.targetSessionId);
              }}
              className={`oc-file-chip oc-sl-chip cursor-pointer text-left transition hover:border-accent/40 hover:bg-bg-hover active:scale-[0.98] ${
                isDispatch ? 'oc-sl-dispatch' : 'oc-sl-read'
              }`}
            >
              <span className="oc-sl-icon">{isDispatch ? '⚡' : '📖'}</span>
              <span>{link.targetTitle}</span>
            </button>
          </Tip>
        );
      })}
    </div>
  );
}
