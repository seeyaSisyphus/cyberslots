import type { UnifiedMessage } from '@shared/types';
import { isXAgentDispatchUnavailableError, withoutXAgentDispatchId } from '@shared/xagentDispatch';

import { translate } from '../i18n';
import { rlog } from '../log/logger';
import { serializeSelections } from '../selections';
import {
  applyPromptSendingEnd,
  applyPromptSendingStart,
  autoTitleSession,
  beginPromptDispatchEpoch,
  isDefaultTitle,
  mutateUi,
  stampTurnStart,
} from './chatStoreHelpers';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import {
  bridgeCancelSteer,
  bridgeEnqueue,
  bridgeMoveQueued,
  bridgeRemoveQueued,
  bridgeSteerQueued,
} from './outboxBridge';
import { deliverOrQueuePromptImpl, isSessionPromptInFlight } from './promptDelivery';
import { activeBypassRaceHostLockKey } from './raceStore';
import { showToast } from './toastStore';

export type ChatQueueActions = Pick<
  ChatState,
  | 'steerLive'
  | 'deliverOrQueuePrompt'
  | 'enqueue'
  | 'enqueueTo'
  | 'removeQueued'
  | 'moveQueued'
  | 'steerQueued'
  | 'cancelSteer'
  | 'setGoal'
  | 'setGoalTo'
  | 'controlGoal'
>;

export function createChatQueueActions(set: ChatSetFn, get: ChatGetFn): ChatQueueActions {
  return {
    deliverOrQueuePrompt(sessionId, opts) {
      return deliverOrQueuePromptImpl(get, sessionId, opts);
    },

    async steerLive(sessionId, text, attachments, selections, xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec, sessionLinks?: import('@shared/sessionLink').SessionLinkDraftItem[]) {
      // 空闲/出错会话没有可注入的回合 — 走统一投递/排队入口（队列非空时保 FIFO 并解除扣留，队空直发并携带完整附件与选区）。
      if (!isSessionPromptInFlight(get(), sessionId)) {
        return deliverOrQueuePromptImpl(get, sessionId, {
          text,
          attachments,
          selections,
          xagentDispatch,
          sessionLinks,
          raceHandoffEligible: true,
          queuedMessage: false,
        });
      }
      let ok = false;
      try {
        const bypassRaceHostLockKey = activeBypassRaceHostLockKey(sessionId);
        // 选区随信封下发（与 steerQueued 同口径）：注入不丢「这段代码/这条批注」。
        ok = bypassRaceHostLockKey
          ? await window.cyberslots.sessionSteer(
              sessionId,
              (selections?.length ? serializeSelections(selections, get().settings?.language === 'en' ? 'en' : 'zh') : '') + text,
              attachments,
              crypto.randomUUID(),
              text,
              selections,
              xagentDispatch,
              sessionLinks,
              bypassRaceHostLockKey,
            )
          : await window.cyberslots.sessionSteer(
              sessionId,
              (selections?.length ? serializeSelections(selections, get().settings?.language === 'en' ? 'en' : 'zh') : '') + text,
              attachments,
              crypto.randomUUID(),
              text,
              selections,
              xagentDispatch,
              sessionLinks,
            );
      } catch (err) {
        if (isXAgentDispatchUnavailableError(err)) {
          set((s) => ({
            composerDrafts: {
              ...s.composerDrafts,
              [sessionId]: {
                text,
                attachments,
                selections,
                xagentDispatch: withoutXAgentDispatchId(xagentDispatch),
                sessionLinks,
                nonce: Date.now(),
              },
            },
          }));
          showToast({ message: translate('xagentUnavailable'), kind: 'warn' });
          return 'blocked';
        }
        // 引擎/网络异常（如 KAP POST /prompts 失败）：不丢消息，降级排队。
        rlog.error('chat', 'sessionSteer ipc failed', { sessionId }, err);
      }
      if (ok) return 'steered';
      // 降级入队必须连同附件与选区 —— 只 enqueue 正文会把它们静默丢掉；并等待权威入队回执。
      const queued = await get().enqueueTo(sessionId, text, attachments, selections, {
        xagentDispatch,
        sessionLinks,
        raceHandoffEligible: true,
      });
      return queued ? 'queued' : 'failed';
    },

    enqueue(text, attachments, selections, xagentDispatch?: import('@shared/xagentDispatch').XAgentDispatchSpec) {
      const { activeSessionId } = get();
      if (!activeSessionId) return;
      void get().enqueueTo(activeSessionId, text, attachments, selections, { xagentDispatch });
    },

    enqueueTo(sessionId, text, attachments, selections, extra) {
      return bridgeEnqueue(set, sessionId, text, attachments, selections, extra, (err) => {
        if (!isXAgentDispatchUnavailableError(err)) return;
        set((s) => ({
          composerDrafts: {
            ...s.composerDrafts,
            [sessionId]: {
              text,
              attachments,
              selections,
              goal: extra?.goal,
              xagentDispatch: withoutXAgentDispatchId(extra?.xagentDispatch),
              sessionLinks: extra?.sessionLinks,
              nonce: Date.now(),
            },
          },
        }));
      });
    },

    removeQueued(sessionId, id) {
      bridgeRemoveQueued(set, sessionId, id);
    },

    moveQueued(sessionId, from, to) {
      bridgeMoveQueued(set, get, sessionId, from, to);
    },

    /** Steer: delegates to Main SessionQueueCoordinator + OutboxStore. */
    async steerQueued(sessionId, id) {
      return bridgeSteerQueued(get, set, sessionId, id);
    },

    /** Cancel an active steer item while preserving its queue item and order. */
    async cancelSteer(sessionId, id) {
      return bridgeCancelSteer(set, sessionId, id);
    },

    /** Engine-native goal (codex only — UI hides the control for kimi). */
    async setGoal(objective, attachments) {
      const { activeSessionId } = get();
      if (!activeSessionId) return;
      await get().setGoalTo(activeSessionId, objective, attachments);
    },

    /** 面向指定会话提交 goal（队列补发时 activeSessionId 不一定是目标会话）。 */
    async setGoalTo(sessionId, objective, attachments) {
      if (!get().sessions.some((s) => s.id === sessionId)) return 'failed';
      // 提问入气泡并标注「Sent as goal」（engine 的 thread/goal 不产出用户消息）。
      const userMsg: UnifiedMessage = {
        kind: 'user',
        id: crypto.randomUUID(),
        turnId: -1,
        text: objective,
        attachments,
        createdAt: Date.now(),
        sentAsGoal: true,
      };
      // 乐观气泡先上屏；落库由主进程承载（userMessageId 同 id，ops 回声原位替换）。
      mutateUi(set, sessionId, (ui) => ({ ...ui, messages: [...ui.messages, userMsg] }));
      // 乐观置入状态条 — thread/goal/set 往返（含懒启动引擎）期间 GoalBar
      // 不能空窗；引擎真实快照到达后覆盖，失败则回滚。
      const prevGoal = get().goals[sessionId];
      set((s) => ({
        goals: {
          ...s.goals,
          [sessionId]: {
            objective,
            status: 'active' as const,
            // replace 语义（引擎侧 clear+set）— 计数从零开始，别继承旧 goal。
            tokensUsed: 0,
            timeUsedSeconds: 0,
            tokenBudget: undefined,
          },
        },
      }));
      // 首条消息即会话标题（与普通提问同规则）。
      const session = get().sessions.find((s) => s.id === sessionId);
      if (session && !session.parentId && isDefaultTitle(session.title)) {
        autoTitleSession(get, set, sessionId, objective, objective.slice(0, 24) || session.title);
      }
      // 在途标记（同 sendPrompt）：goal-set 回执只代表目标已受理；omp/codex/dsh
      // 可在回执后自起回合，故成功时点亮 dispatchAcked，由 running/awaiting/终态接管。
      // goal 的 dispatching(false) 不清此闩；发送失败仍由 finally 复位。
      stampTurnStart(set, get, sessionId);
      const dispatchEpoch = beginPromptDispatchEpoch(sessionId, 'goal');
      set((s) => applyPromptSendingStart(s, sessionId));
      let dispatchSucceeded = false;
      try {
        const bypassRaceHostLockKey = activeBypassRaceHostLockKey(sessionId);
        if (bypassRaceHostLockKey) {
          await window.cyberslots.sessionGoalSet(sessionId, objective, attachments, userMsg.id, bypassRaceHostLockKey);
        } else {
          await window.cyberslots.sessionGoalSet(sessionId, objective, attachments, userMsg.id);
        }
        dispatchSucceeded = true;
        return 'sent';
      } catch (err) {
        // 失败/投递期取消回滚乐观状态、撤回「Sent as goal」气泡（没发出去不能留标注）。
        const raw = err instanceof Error ? err.message : String(err);
        const aborted = (typeof DOMException !== 'undefined' && DOMException.name !== undefined && err instanceof DOMException && err.name === 'AbortError') ||
          /AbortError|The operation was aborted/i.test(raw);
        set((s) => ({ goals: { ...s.goals, [sessionId]: prevGoal } }));
        mutateUi(set, sessionId, (ui) => {
          const messages = ui.messages.filter((m) => m.id !== userMsg.id);
          if (aborted) return { ...ui, messages }; // 用户主动停止：静默回滚，不落错误卡
          return {
            ...ui,
            messages: [
              ...messages,
              {
                kind: 'error',
                id: crypto.randomUUID(),
                turnId: -1,
                message:
                  (get().settings?.language ?? 'zh') === 'zh'
                    ? `Goal 设置失败：${raw}`
                    : `Goal setup failed: ${raw}`,
                createdAt: Date.now(),
              },
            ],
          };
        });
        return 'failed';
      } finally {
        set((s) => applyPromptSendingEnd(s, sessionId, 'dispatch', dispatchSucceeded, dispatchEpoch, 'goal'));
      }
    },

    async controlGoal(action, sessionId) {
      const id = sessionId ?? get().activeSessionId;
      if (!id) return;
      try {
        await window.cyberslots.sessionGoalControl(id, action);
      } catch (err) {
        // 失败显性化 — 静默吞掉「点了没反应」无从排查；瞬态反馈走 Toast（契约 306）。
        const emsg = err instanceof Error ? err.message : String(err);
        showToast({
          message: (get().settings?.language ?? 'zh') === 'zh' ? `⚠ Goal 操作失败：${emsg}` : `⚠ Goal control failed: ${emsg}`,
          kind: 'warn',
        });
      }
    },
  };
}
