/**
 * ContextOverflowRail — 「当前上下文已超出模型窗口」行条（输入框上方 rails 区，
 * 与「N 个文件变更」「影子 git 判拒」同区同范式）。
 *
 * 表达的是**派生状态**：`used > size`（当前占用 vs 当前所选模型的上下文窗口），
 * 由两个实时值决定 —— 切回更大窗口的模型、压缩完成即同帧消失。它不是一个回合里
 * 发生的事件，因此**绝不落进对话流**：旧实现（2026-09-30 用户报障）在切模型时经
 * `appendSystemNote` 把警告永久写进消息流，用户换回大模型后那行
 * 「⚠ 当前上下文占用 571k 已超过新模型窗口 200k」仍横在历史里，造成误导。
 *
 * 数据源：chatStore.ui[sessionId].usage（usage.update / 模型切换桥接帧 / 恢复种子）。
 * 可见性：`isContextOverflow` 为真且未被用户关闭（关闭按 `contextOverflowSignature`
 * 记忆 —— 同窗口同占用桶 = 同一状态；状态解除即清记忆，下次超窗重新提示）。
 * 判据与签名口径的唯一真源在 `@shared/contextWindowNotice`（双端共用）。
 */

import { useState } from 'react';
import { TriangleAlert, X } from 'lucide-react';

import { contextOverflowSignature, isContextOverflow } from '@shared/contextWindowNotice';
import { fmtTokens } from '@shared/format';
import { useChatStore } from '../store/chatStore';
import { useT } from '../i18n';
import { Tip } from './Tip';

/** 行条可见性（由 TopRails 调用，参与容器空壳守卫）。
 *  **必须把关闭态折进这里**：行条自身在关闭态返回 null，若守卫只看 isContextOverflow，
 *  TopRails 会在超窗为唯一可见行条时留下一道零子节点的带边框空壳（2026-09-30 审核实测）。
 *  与手机端 useContextOverflowView 同口径。 */
export function useContextOverflowRailState(sessionId: string): { used: number; size: number } | null {
  const usage = useChatStore((s) => s.ui[sessionId]?.usage);
  const dismissed = useChatStore((s) => s.dismissedContextOverflow[sessionId]);
  if (!usage || !isContextOverflow(usage.used, usage.size)) return null;
  if (dismissed === contextOverflowSignature(usage.used, usage.size)) return null;
  return { used: usage.used, size: usage.size };
}

export default function ContextOverflowRail({
  sessionId,
  used,
  size,
}: {
  sessionId: string;
  used: number;
  size: number;
}): JSX.Element | null {
  const t = useT();
  const dismissed = useChatStore((s) => s.dismissedContextOverflow[sessionId]);
  const dismiss = useChatStore((s) => s.dismissContextOverflow);
  const compactSession = useChatStore((s) => s.compactSession);
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const compactCapable = useChatStore(
    (s) => s.sessions.find((m) => m.id === sessionId)?.capabilities?.compact !== false,
  );
  const busy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'awaiting';
  });
  const requestModelPicker = useChatStore((s) => s.requestModelPicker);
  // 压缩在途本地闩：`busy`（status running/awaiting）要等 IPC 往返 + 引擎回合事件
  // 才翻转，这段窗口内按钮仍可点 —— 双击会发两次压缩（claude/omp 第二次命中
  // promptActive 抛「回合进行中」，chatStore 捕获后往对话流写 ⚠ 公告，
  // 正是本重构要消除的噪声；codex 二次发 thread/compact/start）。
  // 与手机端 ContextOverflowPill 的 `compacting` 同口径。
  const [compacting, setCompacting] = useState(false);
  const signature = contextOverflowSignature(used, size);
  if (dismissed === signature) return null;

  return (
    <div className="group border-b border-line bg-bg-panel">
      {/* pr-8 (32px) 为右侧 X 关闭按钮预留绝对定位槽位（与 PlanWidget / ChangesBar 等
          各类行条右侧对齐贯通，勿改）。 */}
      <div className="relative flex items-center gap-2 py-1.5 pl-3 pr-8 text-[12px]">
        <span className="shrink-0 self-center text-warn">
          <TriangleAlert size={12} />
        </span>
        <span className="min-w-0 flex-1 truncate font-medium text-ink">
          {t('ctxOverflowRail', { used: fmtTokens(used), size: fmtTokens(size) })}
        </span>
        {/* 两条出路都在行条上就地可达：换更大窗口的模型 / 压缩当前会话。
            已归档会话是只读态（输入/发送/回退冻结）：行条**不挂** TopRails 的
            pointer-events-none 包裹（那只盖住底栏），ModelPicker 自身也无归档门
            且主进程 setModel 不拦归档 —— 故两个动作都必须在此显式门控，
            否则点一下就会把只读会话的模型改掉（2026-09-30 自查发现）。 */}
        {!archived && (
          <button
            onClick={() => requestModelPicker(sessionId)}
            className="shrink-0 self-center rounded-md border border-line px-2 py-0.5 text-[11px] font-medium text-ink-soft transition hover:border-accent/60 hover:text-accent"
          >
            {t('ctxOverflowSwitch')}
          </button>
        )}
        {!archived && compactCapable && (
          <Tip content={busy || compacting ? t('compactBusy') : t('ctxOverflowCompactHint')}>
            <button
              onClick={() => {
                if (busy || compacting) return;
                setCompacting(true);
                void compactSession().finally(() => setCompacting(false));
              }}
              disabled={busy || compacting}
              className="shrink-0 self-center rounded-md border border-line px-2 py-0.5 text-[11px] font-medium text-ink-soft transition hover:border-accent/60 hover:text-accent disabled:opacity-50 disabled:hover:border-line disabled:hover:text-ink-soft"
            >
              {compacting ? t('ctxOverflowCompacting') : t('ctxOverflowCompact')}
            </button>
          </Tip>
        )}
        <Tip content={t('ctxOverflowDismissHint')}>
          <button
            onClick={() => dismiss(sessionId, signature)}
            aria-label={t('ctxOverflowDismissHint')}
            className="absolute right-1 top-1/2 grid h-6 w-6 -translate-y-1/2 place-items-center rounded text-ink-faint opacity-0 transition hover:bg-bg-hover hover:text-ink group-hover:opacity-100 focus-visible:opacity-100"
          >
            <X size={12} />
          </button>
        </Tip>
      </div>
    </div>
  );
}
