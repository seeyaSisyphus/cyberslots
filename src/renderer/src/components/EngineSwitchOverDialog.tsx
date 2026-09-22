/**
 * EngineSwitchOverDialog — 「历史超出目标窗口」决策框（桌面）。
 *
 * 触发：切引擎前 store 先做纯测量预检（chatStore.beginEngineSwitch →
 * sessionEngineSwitchPlan）。预检判为 tier==='over'（全量装不下）时置
 * engineSwitchOver，由本框渲染。此刻**尚未创建任何会话、未写盘** ——
 * 「拒绝」发生在一切副作用之前。
 *
 * 只有两个出口：
 *  - 取消：原会话分毫未动（切换根本没发生）；
 *  - 仅带最近 N 轮：显式有损交接 —— 是用户自己选的档位，不是我们替他选的。
 *
 * 刻意**不做**「仍然全量切」按钮：那个选项物理上不存在。全量种子已经超出
 * 目标窗口，切过去的第一条请求就必然超窗被拒（主进程硬闸门另有兜底，但摆一个
 * 注定失败的按钮只会让用户以为还有无损出路）。想无损只能换窗口更大的模型，
 * 或先压缩本会话再重试 —— 这两条路子写进了正文文案。
 */

import { CircleAlert } from 'lucide-react';

import { DEFAULT_ENGINE_SWITCH_RECENT_TURNS } from '@shared/types';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import DialogFrame from './DialogFrame';

export default function EngineSwitchOverDialog(): JSX.Element {
  const t = useT();
  const pending = useChatStore((s) => s.engineSwitchOver);
  const close = useChatStore((s) => s.closeEngineSwitchOver);
  const confirmRecent = useChatStore((s) => s.confirmEngineSwitchRecent);
  const plan = pending?.plan;
  // 三个数字都直接取自主进程预检结果（renderer 不自己算，避免口径漂移）；
  // window 未知时契约要求「不猜值」，此处如实显示 ——（破折号）而非编个数。
  const tokens = plan ? String(plan.estTokens) : '—';
  const windowTokens = plan?.window != null ? String(plan.window) : '—';
  const pct = plan?.ratio != null ? `${Math.round(plan.ratio * 100)}%` : '—';

  // 不传 onEnter：本框没有「安全默认」—— 回车静默选中有损档等于替用户做决定。
  return (
    <DialogFrame
      open={!!pending}
      onClose={close}
      ariaLabel={t('engineSwitchOverTitle')}
      className="w-[420px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <CircleAlert size={16} className="text-err" />
        {t('engineSwitchOverTitle')}
      </div>
      <p className="mb-4 text-ui leading-6 text-ink-soft">
        {t('engineSwitchOverBody', { tokens, window: windowTokens, pct })}
      </p>
      <div className="flex justify-end gap-2">
        <button
          onClick={close}
          className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          {t('cancel')}
        </button>
        <button
          onClick={() => void confirmRecent()}
          className="rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
        >
          {t('engineSwitchOverRecent', { n: DEFAULT_ENGINE_SWITCH_RECENT_TURNS })}
        </button>
      </div>
    </DialogFrame>
  );
}
