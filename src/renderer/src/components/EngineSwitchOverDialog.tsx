/**
 * EngineSwitchOverDialog — 「历史超出目标窗口」决策框（桌面）。
 *
 * 触发：切引擎前 store 先做纯测量预检（chatStore.beginEngineSwitch →
 * sessionEngineSwitchPlan）。预检判为 tier==='over'（全量装不下）时置
 * engineSwitchOver，由本框渲染。此刻**尚未创建任何会话、未写盘** ——
 * 「拒绝」发生在一切副作用之前。
 *
 * 出口（都是用户亲手选的，不是我们替他选的）：
 *  - 取消：原会话分毫未动（切换根本没发生）；
 *  - 正文全留：全部轮次的提问/回答与每条工具调用的标题都带过去，只把**较早的
 *    工具输出正文**按目标可用窗口从新往旧回填（子代理/任务卡结论不受裁剪）。
 *  这是**唯一**的有损档 —— 2026-09-27 用户口径：「各位置一律能无损则无损、不够则
 *  最大可能保留信息」，原先的「仅带最近 N 轮」（整轮丢弃正文）已随之删除。
 *
 * 刻意**不做**「仍然全量切」按钮：那个选项物理上不存在。全量种子已经超出
 * 目标窗口，切过去的第一条请求就必然超窗被拒（主进程硬闸门另有兜底，但摆一个
 * 注定失败的按钮只会让用户以为还有无损出路）。想真无损只能换窗口更大的模型。
 *
 * **窗口未知**（本机只剩 antigravity 会落到这一支）：keep-prose 的预算分母正是窗口，
 * 没有分母就不可用 → 本框此时只给「取消」，并说明真实出路（换窗口更大的引擎/模型）。
 *
 * 文案里**不写**「先压缩本会话再切」：种子是从 IR 消息日志全量重建的，压缩只改
 * 引擎侧会话文件、不改 IR 历史 —— 压缩对交接量毫无作用，那条建议曾把用户支去
 * 做一件不会改变结果的事。框里的数字全部取自主进程预检（`keepProseFit`），与
 * 真正生成种子的是同一个函数、同一个预算：**不含图片转写时**框里说保留多少条、
 * 切完就是多少条；含图会话（`historyImagesBridged`）高保真侧会补上转写描述并占用
 * 同一预算，故框里的数是**上界**，此刻本框会自己加一句披露，切后的分割线报真值。
 */

import { CircleAlert } from 'lucide-react';

import { useT } from '../i18n';
import { useChatStore } from '../store/chatStore';
import DialogFrame from './DialogFrame';

export default function EngineSwitchOverDialog(): JSX.Element {
  const t = useT();
  const pending = useChatStore((s) => s.engineSwitchOver);
  const close = useChatStore((s) => s.closeEngineSwitchOver);
  const confirmKeepProse = useChatStore((s) => s.confirmEngineSwitchKeepProse);
  const plan = pending?.plan;
  // 三个数字都直接取自主进程预检结果（renderer 不自己算，避免口径漂移）；
  // window 未知时如实显示 ——（破折号）而非编个数。estTokens 是**字符数**
  // （1 字符≈1 token 的保守上界），文案必须写字符，不能冒充真实 token。
  const chars = plan ? String(plan.estTokens) : '—';
  const windowTokens = plan?.window != null ? String(plan.window) : '—';
  const pct = plan?.ratio != null ? `${Math.round(plan.ratio * 100)}%` : '—';
  // 「正文全留」档的取舍。窗口未知时预算回落 40k 声明地板（主进程 keepProseFitFor
  // 仍给 fit），但**必须披露它不是目标窗口容量**；只有旧主进程/异常缺 fit 时才走
  // 「不可用」说明。
  const fit = plan?.keepProseFit;
  const fitUnavailableByWindow = !!plan && plan.tier === 'over' && plan.window == null && !fit;
  const fitTurns = plan && fit ? Math.max(0, plan.turns - fit.droppedTurns) : 0;
  const fitPct = fit && plan?.window ? `${Math.round((fit.seedChars / plan.window) * 100)}%` : '—';
  // 披露句子按**真实取舍**拼：一条不裁 / 裁了几条 / 正文自身超窗 / 尾部截断 / 子代理保底。
  const fitDetail = fit
    ? [
        fit.droppedToolOutputs > 0
          ? t('engineSwitchOverKeepProseDesc', { turns: String(fitTurns), dropped: String(fit.droppedToolOutputs) })
          : t('engineSwitchOverKeepProseDescAll', { turns: String(fitTurns) }),
        fit.keptSubagentOutputs > 0 ? t('engineSwitchOverKeepProseSub', { sub: String(fit.keptSubagentOutputs) }) : '',
        fit.droppedTurns > 0 ? t('engineSwitchOverKeepProseOverflow', { dropped: String(fit.droppedTurns) }) : '',
        fit.truncated ? t('engineSwitchOverKeepProseTruncated') : '',
        t('engineSwitchOverKeepProseTokens', { chars: String(fit.seedChars), pct: fitPct }),
        // 窗口未知：这一档的预算不是窗口推导值，而是 40k 声明地板 —— 必须说清。
        plan?.window == null
          ? t('engineSwitchOverKeepProseDeclaredBudget', { budget: String(fit.budgetChars) })
          : '',
        // 含图会话：上面的数字只是上界（预检不跑转写，fork 会跑并占用同一预算）。
        fit.historyImagesBridged ? t('engineSwitchOverKeepProseUpperBound') : '',
      ]
        .filter(Boolean)
        .join(' ')
    : '';

  // 不传 onEnter：本框没有「安全默认」—— 回车静默选中有损档等于替用户做决定。
  return (
    <DialogFrame
      open={!!pending}
      onClose={close}
      ariaLabel={t('engineSwitchOverTitle')}
      className="w-[460px] max-w-full rounded-modal border border-line bg-bg p-5 shadow-2xl"
    >
      <div className="mb-2 flex items-center gap-2 text-sm font-semibold">
        <CircleAlert size={16} className="text-err" />
        {t('engineSwitchOverTitle')}
      </div>
      <p className="mb-4 text-ui leading-6 text-ink-soft">
        {t('engineSwitchOverBody', { chars, window: windowTokens, pct })}
      </p>
      {fit && (
        <div className="mb-4 rounded-lg border border-line bg-bg-panel p-3">
          <button
            onClick={() => void confirmKeepProse()}
            className="w-full rounded-lg bg-accent px-4 py-1.5 text-ui font-medium text-white transition hover:opacity-90"
          >
            {/* kept=0 是会真实出现的（地板本身超预算）→ 换一句读得通的文案。 */}
            {fit.keptToolOutputs > 0
              ? t('engineSwitchOverKeepProse', { kept: String(fit.keptToolOutputs) })
              : t('engineSwitchOverKeepProseNone')}
          </button>
          <p className="mt-2 text-xs leading-5 text-ink-soft">{fitDetail}</p>
        </div>
      )}
      {!fit && fitUnavailableByWindow && (
        <p className="mb-4 rounded-lg border border-line bg-bg-panel p-3 text-xs leading-5 text-ink-soft">
          {t('engineSwitchOverKeepProseNoWindow')}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <button
          onClick={close}
          className="rounded-lg border border-line px-3.5 py-1.5 text-ui text-ink-soft transition hover:bg-bg-hover"
        >
          {t('cancel')}
        </button>
      </div>
    </DialogFrame>
  );
}
