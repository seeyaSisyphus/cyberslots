/**
 * PlanDocCard — 桌面 Plan 模式计划文档预览卡（内联预览 / 右侧面板联动 / 赛马弹窗 / 按此计划实施）。
 * 从 MessageItem.tsx 抽出至 stream/leaves/（设计 §3.5 宿主叶子）。
 */

import { useState, useSyncExternalStore } from 'react';
import { Check, Copy, Download, GitBranch, Lightbulb, Maximize2, Minimize2, Play, X } from 'lucide-react';

import type { UnifiedMessage } from '@shared/types';
import { useCopyFeedback } from '../../../hooks/useCopyFeedback';
import { isPlanWorktreeIsolateBusy, usePlanWorktreeIsolate } from '../../../hooks/usePlanWorktreeIsolate';
import { useT } from '../../../i18n';
import { downloadMarkdown, extractPlanTitle } from '../../../planDoc';
import { useChatStore } from '../../../store/chatStore';
import {
  isPlanImplementing,
  runPlanImplementSingleFlight,
  subscribePlanImplement,
} from '../../../store/promptDelivery';
import { useRaceStore } from '../../../store/raceStore';
import { showToast } from '../../../store/toastStore';
import { BrandSpinner } from '../../brand';
import ColumnOverlay from '../../ColumnOverlay';
import MdLink from '../../MdLink';
import { MdRender } from '../../MdRender';
import { Tip } from '../../Tip';

/** Plan 模式产出的计划文档 — codex 桌面版同款交互：卡片内直接渲染 md
 *  预览（限高+底部渐隐），点击卡片在右侧打开完整预览；预览中卡片收起
 *  成单行小条，点收缩图标关闭预览恢复卡片。 */
export function PlanDocCard({ msg, sessionId }: { msg: Extract<UnifiedMessage, { kind: 'text' }>; sessionId: string }): JSX.Element {
  const t = useT();
  const setPlanPreview = useChatStore((s) => s.setPlanPreview);
  const previewing = useChatStore((s) => s.planPreview[sessionId] === msg.id);
  const setPlanMode = useChatStore((s) => s.setPlanMode);
  // 会话在途（含在途发送与主进程投递期）时禁用「按此计划实施」，防止重复点击反复投喂同一 prompt。
  // 例外：opencode plan_exit 挂起导致的 awaiting —— 本按钮正是该状态唯一的解铃途径
  // （plan_exit 不出普通审批卡，靠它答 Yes 才能进 build），若因 awaiting 禁用会永久
  // 死锁（按钮永远悬浮「执行中」）。判据：awaiting 且没有任何未答 permission/ask_user
  // 卡时放行；running / 在途投递 / 仍有别的待答卡时保持禁用。
  const busy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    if (st === 'awaiting') {
      return (s.ui[sessionId]?.messages ?? []).some(
        (m) => (m.kind === 'permission' || m.kind === 'ask_user') && !m.answeredOptionId,
      );
    }
    return st === 'running' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  // 「在 Worktree 中实施」专门用于替代源会话的 awaiting 计划审批，仅在运行/启动/投递或隔离在途时禁用。
  const isolateActionBusy = useChatStore((s) => {
    const st = s.sessions.find((m) => m.id === sessionId)?.status;
    return st === 'running' || st === 'starting' || !!s.sending[sessionId] || !!s.dispatching[sessionId];
  });
  // 赛马角色会话：实施走赛马自己的「定稿→Builder」链路，隐藏旁路
  // 「按此计划实施」按钮；赛马视图无右侧预览面板，点卡改开弹窗预览。
  const isRaceRole = useRaceStore((s) =>
    Object.values(s.races).some((g) => Object.values(g.sessions).includes(sessionId)),
  );
  const isSidechat = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.sidechat === true);
  const isActiveHost = useChatStore((s) => s.activeSessionId === sessionId);
  // 赛马角色会话、sidechat 分支或非激活会话宿主（如总控台）都没有右侧计划面板，改开弹窗预览。
  const noRightPlanDock = isRaceRole || isSidechat || !isActiveHost;
  const archived = useChatStore((s) => s.sessions.find((m) => m.id === sessionId)?.archived === true);
  const hasWorktree = useChatStore((s) => Boolean(s.sessions.find((m) => m.id === sessionId)?.worktree));
  const [modalOpen, setModalOpen] = useState(false);
  const implementing = useSyncExternalStore(
    subscribePlanImplement,
    () => isPlanImplementing(sessionId),
  );
  const { isCopied, copy: copyText } = useCopyFeedback();
  const planWt = usePlanWorktreeIsolate({
    sessionId,
    enabled: !msg.streaming && !noRightPlanDock && !archived && !hasWorktree && !msg.planImplemented && !previewing,
    messageId: msg.id,
    planRequestId: msg.planExitRequestId,
  });

  const title = extractPlanTitle(msg.text) ?? t('planCardTitle');
  // 计划正文的游离围栏归一已收敛进唯一渲染壳 MdRender（见下方两个站点），
  // 调用方不再自行 repair —— 判据唯一真源是 @shared/mdFence。

  const copy = (): void => {
    // 复制**必须是模型原话**：归一只作用于渲染输入，绝不进复制通道。
    void copyText(msg.text);
  };

  const implement = (): void => {
    if (isPlanWorktreeIsolateBusy(sessionId) || isPlanImplementing(sessionId)) return;
    void runPlanImplementSingleFlight(sessionId, async () => {
      try {
        if (msg.planExitRequestId) {
          // opencode plan_exit 原生通道：等待应答成功后再落已实施标记，失败保留按钮可重试。
          await useChatStore.getState().answerPermissionTo(sessionId, msg.planExitRequestId, 'Yes');
          useChatStore.getState().markPlanImplemented(sessionId, msg.id);
          return;
        }
        // 旧路径（codex 等正文流提升的 planDoc）：手动退 plan + 统一投递/排队入口（防 300ms 窗口忙态撞车），
        // 仅在权威受理（sent / queued）后才落已实施标记，失败或阻塞保留按钮可重试。
        await setPlanMode(false, sessionId);
        await new Promise<void>((resolve) => setTimeout(resolve, 300));
        const outcome = await useChatStore.getState().deliverOrQueuePrompt(sessionId, {
          text: t('planImplementPrompt'),
        });
        if (outcome === 'sent' || outcome === 'queued') {
          useChatStore.getState().markPlanImplemented(sessionId, msg.id);
        }
      } catch (err) {
        const detail = (err instanceof Error ? err.message : String(err ?? ''))
          .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/i, '')
          .trim();
        showToast({ message: detail || t('planReviewFailed'), kind: 'warn' });
      }
    });
  };

  // 「按此计划实施」按钮本体：完整卡片态放进卡片内部底部；预览收起态（单行小条）放进小条内。
  // 描边胶囊低调样式（对齐 PermissionSheet 次级按钮），不用明黄 accent 实心；planImplemented 后永久隐藏。
  const implementBusy = busy || planWt.busy || implementing;
  const isolateBusy = isolateActionBusy || planWt.busy || implementing;
  const implementButton = !msg.streaming && !isRaceRole && !msg.planImplemented && (
    <Tip content={planWt.busy ? t('worktreeIsolatePlanBusy') : t('running')} disabled={!implementBusy}>
    <button
      onClick={implement}
      disabled={implementBusy}
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line px-3.5 py-1 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
    >
      <Play size={12} className="shrink-0" />
      {t('planImplement')}
    </button>
    </Tip>
  );
  const isolateButton = !msg.streaming && !isRaceRole && !msg.planImplemented && planWt.eligible && (
    <button
      type="button"
      onClick={() => void planWt.implementInWorktree()}
      disabled={isolateBusy}
      className="inline-flex items-center gap-1.5 whitespace-nowrap rounded-full border border-line px-3.5 py-1 text-[12px] font-medium text-ink-soft transition hover:bg-bg-hover hover:text-ink disabled:cursor-not-allowed disabled:opacity-40"
    >
      {planWt.busy ? <BrandSpinner size={12} className="shrink-0" /> : <GitBranch size={12} className="shrink-0" />}
      {planWt.busy ? t('worktreeIsolatePlanBusy') : t('worktreeIsolatePlanBtn')}
    </button>
  );

  // 预览中 → 收起成单行小条（图二），右侧收缩图标关闭预览。
  // 赛马角色会话无右侧预览面板，不走收条态 —— 始终限高展开，预览用弹窗。
  if (previewing && !msg.streaming && !noRightPlanDock) {
    return (
      <div>
        <div className="flex items-center gap-2.5 rounded-2xl border border-line bg-bg-panel px-3.5 py-2 shadow-sm">
          <Lightbulb size={14} className="shrink-0 text-ink-faint" />
          <span className="min-w-0 flex-1 truncate text-ui text-ink-soft">Plan</span>
          {implementButton}
          <Tip content={t('planCollapse')}>
          <button
            onClick={() => {
              // 收起预览同时让右侧 dock 跟随收起：本次预览的 panel 是自动
              // 弹出的，若它正停在「计划预览」tab 就让整个 dock 一起合拢，
              // 避免收起卡片后右侧仍残留一个空转的预览面板。
              const rp = useChatStore.getState().rightPanels[sessionId];
              setPlanPreview(sessionId, undefined);
              if (rp?.activeTab === 'plan') useChatStore.getState().setRightPanel(sessionId, { open: false });
            }}
            className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
          >
            <Minimize2 size={13} />
          </button>
          </Tip>
        </div>
      </div>
    );
  }

  return (
    <div>
      <div
        onClick={() => !msg.streaming && (noRightPlanDock ? setModalOpen(true) : setPlanPreview(sessionId, msg.id))}
        className={`overflow-hidden rounded-[22px] border border-line/70 bg-bg-panel shadow-sm transition ${msg.streaming ? '' : 'cursor-pointer hover:shadow-md'
          }`}
      >
        {/* 头部：💡 Plan + 右上角操作图标 */}
        <div className="flex items-center gap-2 px-4 pt-3">
          {msg.streaming ? (
            <BrandSpinner size={14} className="shrink-0 text-accent" />
          ) : (
            <Lightbulb size={14} className="shrink-0 text-ink-faint" />
          )}
          <span className="min-w-0 flex-1 truncate text-ui text-ink-faint">
            {msg.streaming ? t('planCardStreaming') : 'Plan'}
          </span>
          {!msg.streaming && (
            <div className="flex items-center gap-0.5" onClick={(e) => e.stopPropagation()}>
              <Tip content={t('planDownload')}>
              <button
                onClick={() => downloadMarkdown(title, msg.text)}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Download size={13} />
              </button>
              </Tip>
              <Tip content={isCopied() ? t('copied') : t('planCopy')}>
              <button
                onClick={copy}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                {isCopied() ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
              </button>
              </Tip>
              <Tip content={t('planOpen')}>
              <button
                onClick={() => (noRightPlanDock ? setModalOpen(true) : setPlanPreview(sessionId, msg.id))}
                className="rounded-full p-1 text-ink-faint transition hover:bg-bg-hover hover:text-ink"
              >
                <Maximize2 size={13} />
              </button>
              </Tip>
            </div>
          )}
        </div>
        {/* md 内容预览 — 限高截断 + 底部渐隐 */}
        <div className="relative max-h-64 overflow-hidden px-4 pb-3 pt-1">
          <MdRender
            text={msg.text}
            streaming={msg.streaming === true}
            className="md-body max-w-none"
            sessionId={sessionId}
            messageId={msg.id}
            a={(props) => <MdLink {...props} sessionId={sessionId} />}
          />
          <div className="pointer-events-none absolute inset-x-0 bottom-0 h-12 bg-gradient-to-t from-bg-panel to-transparent" />
        </div>
        {/* 卡片内底部：在 Worktree 中实施（可选） + 按此计划实施（点击不触发卡片展开预览） */}
        {(isolateButton || implementButton) && (
          <div className="border-t border-line px-4 py-2.5" onClick={(e) => e.stopPropagation()}>
            <div className="flex flex-wrap items-center justify-end gap-2">
              {isolateButton}
              {implementButton}
            </div>
          </div>
        )}
      </div>

      {/* 赛马角色会话的弹窗预览（无右侧面板可用）：完整 md + 下载 */}
      {modalOpen && (
        <ColumnOverlay z="z-50" onEscape={() => setModalOpen(false)} className="flex items-center justify-center bg-transparent overlay-fade-in" onClick={() => setModalOpen(false)}>
          <div
            onClick={(e) => e.stopPropagation()}
            className="flex h-[82vh] w-[780px] max-w-full flex-col rounded-modal border border-line bg-bg p-5 shadow-2xl modal-scale-in"
          >
            <div className="mb-3 flex items-center justify-between">
              <span className="flex min-w-0 items-center gap-2 text-sm font-semibold">
                <Lightbulb size={15} className="shrink-0 text-ink-faint" />
                <span className="truncate">{title}</span>
              </span>
              <div className="flex shrink-0 items-center gap-1">
                <Tip content={t('planDownload')}>
                <button
                  onClick={() => downloadMarkdown(title, msg.text)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <Download size={14} />
                </button>
                </Tip>
                <button
                  onClick={() => setModalOpen(false)}
                  className="flex h-7 w-7 items-center justify-center rounded-full text-ink-faint transition hover:bg-bg-hover hover:text-ink"
                >
                  <X size={15} />
                </button>
              </div>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto">
              <MdRender
                text={msg.text}
                streaming={msg.streaming === true}
                className="md-body max-w-none pr-1 text-[13px]"
                sessionId={sessionId}
                messageId={msg.id}
                a={(props) => <MdLink {...props} sessionId={sessionId} />}
              />
            </div>
          </div>
        </ColumnOverlay>
      )}
    </div>
  );
}
