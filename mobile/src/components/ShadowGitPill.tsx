/**
 * ShadowGitPill — 输入框上方 rails 行条：本工作区已停用「改动回退」时浮现。
 *
 * 表达的是**工作区级能力状态**：影子 git 因盘根 / 工作树超限 / 影子仓库超限
 * 被拒用，任务照跑但改动无法回退。它不是某个回合里发生的事件，因此绝不落进
 * 消息流 —— 旧实现把这段公告写进每个同 root 会话的消息流，且去重集合是进程内
 * 的，于是每次桌面启动都重刷一遍（观感即「每条回答下面都跟一段影子 git 警告」）。
 *
 * 数据源：runtime.shadowRefusal（桌面事件喂值 + 冷启动回落主进程记忆），
 * 与桌面 ShadowGitRail 同源同语义；文案规则唯一真源在 `@shared/shadowGitNotice`。
 * 样式遵循 rails 行条范式（ChangesStatusPill 同款）：20px 定宽居中图标槽 +
 * gap-1.5，整行点按展开说明，左滑隐藏（SwipeRail）。
 */
import { useState } from 'react';
import { ChevronRight, ShieldAlert } from 'lucide-react';

import { shadowRefusalRender, shadowRefusalSignature } from '@shared/shadowGitNotice';
import type { RemoteShadowRefusal } from '../rpc/protocol';
import { useT } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import { SwipeRail } from './SwipeRail';
import { haptics } from '../services/haptics';

export function ShadowGitPill({
  sessionId,
  refusal,
  separator = false,
}: {
  sessionId: string;
  refusal: RemoteShadowRefusal;
  separator?: boolean;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useRemoteStore((s) => s.shadowRefusalDismissed[sessionId]);
  const dismiss = useRemoteStore((s) => s.dismissShadowRefusal);
  const [open, setOpen] = useState(false);
  const [dismissingSig, setDismissingSig] = useState<string | null>(null);

  const signature = shadowRefusalSignature(refusal);
  // 离场态派生自「正在关闭的签名」：判拒真变化（规模变了）时离场态自动失效，
  // 行条带新内容原地弹出（与 ChangesStatusPill 同手法）。
  const dismissing = dismissingSig !== null && dismissingSig === signature;
  if (dismissed === signature) return null;

  const { key, hintKey, params } = shadowRefusalRender(refusal);

  const handleDismiss = (): void => {
    if (dismissing) return;
    setDismissingSig(signature);
    setTimeout(() => {
      dismiss(sessionId, signature);
      setDismissingSig(null);
    }, 210);
  };

  return (
    <SwipeRail
      onDismiss={handleDismiss}
      onUndoDismiss={() => {
        dismiss(sessionId, '');
        setDismissingSig(null);
      }}
      dismissToastText={t('shadowRefusalDismissToast')}
      dismissing={dismissing}
      separator={separator}
      style={{ background: 'transparent' }}
    >
      <div className="flex flex-col" style={{ color: 'var(--ink-faint)' }}>
        <div className="flex min-h-[34px] items-center px-3 py-1.5 text-[11.5px]">
          <button
            type="button"
            onClick={() => {
              haptics.impact('light');
              setOpen((v) => !v);
            }}
            className="flex min-w-0 flex-1 items-center gap-1.5 text-left active:bg-ink/[0.04] active:opacity-90 rounded-lg transition"
          >
            <span className="flex h-5 w-5 shrink-0 items-center justify-center" style={{ color: 'var(--warn)' }}>
              <ShieldAlert size={12} />
            </span>
            <span className="min-w-0 flex-1 truncate font-medium" style={{ color: 'var(--ink)' }}>
              {t(key, params)}
            </span>
            <span className="flex h-5 w-5 shrink-0 items-center justify-center text-ink-faint">
              <ChevronRight
                size={12}
                className={`shrink-0 transition-transform duration-200 ${open ? 'rotate-90' : ''}`}
              />
            </span>
          </button>
        </div>
        <div className={`collapsible ${open ? 'open' : ''}`}>
          <div>
            <div className="px-3 pb-1.5 pl-[38px] text-[11px] leading-5">{t(hintKey)}</div>
          </div>
        </div>
      </div>
    </SwipeRail>
  );
}

export default ShadowGitPill;
