/**
 * ShadowGitRail — 「影子 git 已停用」行条（输入框上方 rails 区，与「N 个文件变更」
 * 同区同范式）。
 *
 * 表达的是**工作区级能力状态**：该工作区的改动回退底座失效（盘根 / 工作树超限 /
 * 影子仓库超限），任务照跑但改动无法回退。它不是一个回合里发生的事件，因此
 * 绝不落进对话流 —— 旧实现把这段公告写进每个同 root 会话的消息流，且去重集合
 * 是进程内的，于是每次启动都重刷一遍（本机实测单会话最多 4 条、14 个会话受影响，
 * 观感即「每条回答下面都跟一段影子 git 警告」）。
 *
 * 数据源：chatStore.ui[sessionId].shadowRefusal（事件喂值 + hydrate 补拉）。
 * 可见性：判拒存在且未被用户关闭（关闭按判拒签名记忆 —— 同原因同规模 = 同一状态，
 * 规模真变化才重新浮现；与 ChangesBar / PlanWidget 的 dismissed 语义同构）。
 */

import { useState } from 'react';
import { ShieldAlert } from 'lucide-react';

import type { ShadowRefusal } from '@shared/types';
import { shadowRefusalRender, shadowRefusalSignature } from '@shared/shadowGitNotice';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { CollapsibleGroup } from './CollapsibleGroup';
import { RailChevron, RailHeaderButton, RailHeaderRow, RailHint, RailLeadIcon, RailTrail } from './railRow';

export default function ShadowGitRail({ sessionId, refusal }: { sessionId: string; refusal: ShadowRefusal }): JSX.Element | null {
  const t = useT();
  const [open, setOpen] = useState(false);
  const dismissed = useChatStore((s) => s.dismissedShadowRefusal[sessionId]);
  const dismiss = useChatStore((s) => s.dismissShadowRefusal);
  const signature = shadowRefusalSignature(refusal);
  if (dismissed === signature) return null;
  const { key, hintKey, params } = shadowRefusalRender(refusal);

  return (
    <div className="border-b border-line bg-bg-panel/60">
      <RailHeaderRow dismiss={{ label: t('shadowRefusalDismissHint'), onClick: () => dismiss(sessionId, signature) }}>
        <RailHeaderButton onClick={() => setOpen(!open)} expanded={open}>
          <RailLeadIcon tone="text-warn">
            <ShieldAlert size={13} strokeWidth={2} />
          </RailLeadIcon>
          <span data-rail-title className="min-w-0 truncate font-medium text-ink">{t(key, params)}</span>
          <span className="flex-1" />
          <RailTrail>
            <RailChevron expanded={open} />
          </RailTrail>
        </RailHeaderButton>
      </RailHeaderRow>
      <CollapsibleGroup expanded={open}>
        <RailHint className="pb-2 text-[11.5px] leading-5 text-ink-faint">{t(hintKey)}</RailHint>
      </CollapsibleGroup>
    </div>
  );
}
