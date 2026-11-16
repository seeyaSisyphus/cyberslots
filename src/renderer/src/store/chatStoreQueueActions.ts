import type { QueuedMessage, SteerCancelResult, UnifiedMessage } from '@shared/types';

import { rlog } from '../log/logger';
import { serializeSelections } from '../selections';
import {
  autoTitleSession,
  isDefaultTitle,
  mutateUi,
  stampTurnStart,
} from './chatStoreHelpers';
import { dispatchNextQueued, stopRequested } from './chatStoreRuntime';
import type { ChatGetFn, ChatSetFn, ChatState } from './chatStoreTypes';
import {
  bridgeCancelSteer,
  bridgeEnqueue,
  bridgeMoveQueued,
  bridgeRemoveQueued,
  bridgeSteerQueued,
  isMainOwnedOutbox,
  scheduleOutboxPersist,
  scheduleQueueSync,
} from './outboxBridge';
import { showToast } from './toastStore';
import { useTrustStore } from './trustStore';

export type ChatQueueActions = Pick<
  ChatState,
  | 'steerLive'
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
    async steerLive(sessionId, text, attachments, selections) {
      const status = get().sessions.find((m) => m.id === sessionId)?.status;
      // 空闲/出错会话没有可注入的回合 — 直接作为新提问发送。
      if (status !== 'running' && status !== 'awaiting' && !get().sending[sessionId] && !get().dispatching[sessionId]) {
        void get()
          // 与 steerQueued 的空闲分支同口径：附件与选区一并直发，不能只发正文
          //（Composer 已清空本地草稿，丢了就找不回）。
          .sendPromptTo(sessionId, text, attachments, undefined, selections)
          .catch((err) => rlog.error('chat', 'steer idle direct send failed', { sessionId }, err));
        return 'sent';
      }
      let ok = false;
      try {
        // 选区随信封下发（与 steerQueued 同口径）：注入不丢「这段代码/这条批注」。
        ok = await window.cyberslots.sessionSteer(
          sessionId,
          (selections?.length ? serializeSelections(selections) : '') + text,
          attachments,
          crypto.randomUUID(),
          // 回显/落库用显示文本（用户真正打的那段）：信封只随请求下发。
          // 缺省时 SessionManager 用整段信封正文回显（echoText = displayText ?? text），
          // 选区信封会永久落进权威消息库、加载期重序列化判据命中不了（见 steerQueued 同参注释）。
          text,
        );
      } catch (err) {
        // 引擎/网络异常（如 KAP POST /prompts 失败）：不丢消息，降级排队。
        rlog.error('chat', 'sessionSteer ipc failed', { sessionId }, err);
      }
      if (ok) return 'steered';
      // 降级入队必须连同附件与选区 —— 只 enqueue 正文会把它们静默丢掉。
      get().enqueueTo(sessionId, text, attachments, selections);
      return 'queued';
    },

    enqueue(text, attachments, selections) {
      const { activeSessionId } = get();
      if (!activeSessionId) return;
      get().enqueueTo(activeSessionId, text, attachments, selections);
    },

    enqueueTo(sessionId, text, attachments, selections, extra) {
      if (isMainOwnedOutbox()) {
        bridgeEnqueue(set, sessionId, text, attachments, selections, extra);
        return;
      }
      const item: QueuedMessage = {
        // extra.id：手机端入队经 RPC 带来的镜像 id（两端同 id，steer/remove/move
        // 转发按 id 精确命中）；桌面本地入队自行生成。
        id: extra?.id ?? crypto.randomUUID(),
        text,
        attachments,
        selections: selections?.length ? selections : undefined,
        source: extra?.source,
        cronTaskName: extra?.cronTaskName,
        goal: extra?.goal,
      };
      set((s) => ({ queues: { ...s.queues, [sessionId]: [...(s.queues[sessionId] ?? []), item] } }));
      scheduleOutboxPersist(get);
    },

    removeQueued(sessionId, id) {
      if (isMainOwnedOutbox()) {
        bridgeRemoveQueued(set, sessionId, id);
        return;
      }
      set((s) => ({ queues: { ...s.queues, [sessionId]: (s.queues[sessionId] ?? []).filter((q) => q.id !== id) } }));
      scheduleOutboxPersist(get);
    },

    moveQueued(sessionId, from, to) {
      if (isMainOwnedOutbox()) {
        bridgeMoveQueued(set, get, sessionId, from, to);
        return;
      }
      set((s) => {
        const list = [...(s.queues[sessionId] ?? [])];
        if (from < 0 || from >= list.length || to < 0 || to >= list.length) return {};
        const [item] = list.splice(from, 1);
        list.splice(to, 0, item!);
        return { queues: { ...s.queues, [sessionId]: list } };
      });
      scheduleOutboxPersist(get);
    },

    /** Steer: codex injects into the running turn; when not steerable the
     *  item jumps to the queue head instead (kimi 降级路径)。
     *  codex 注入成功只代表 RPC 被接受 —— 队列项标 steering 保持「引导中」，
     *  等引擎真正消费（user.echo 回显）才移出队列，与官方客户端观感对齐。 */
    async steerQueued(sessionId, id) {
      if (isMainOwnedOutbox()) return bridgeSteerQueued(get, set, sessionId, id);
      // 已归档会话只读：不发送/不引导排队消息（保留在队列中，还原后继续）。
      if (get().sessions.find((m) => m.id === sessionId)?.archived) return 'none';
      const list = get().queues[sessionId] ?? [];
      const idx = list.findIndex((q) => q.id === id);
      const item = idx >= 0 ? list[idx] : undefined;
      if (!item) return 'none';
      if (item.steering) return 'steering';
      const status = get().sessions.find((m) => m.id === sessionId)?.status;
      // 空闲/出错会话没有可注入的回合 — 与 steerLive 对齐：直接作为新提问发送，
      // 不再误报「当前引擎不支持即时引导」。只有真到 dispatch 才摘队列；启动、
      // 信任门与投递前中止都保留原项，绝不能把「已发起调用」冒认成「已发送」。
      if (status !== 'running' && status !== 'awaiting' && !get().sending[sessionId] && !get().dispatching[sessionId]) {
        try {
          await get().sendPromptTo(sessionId, item.text, item.attachments, undefined, item.selections, undefined, 'user', 'dispatch');
        } catch (err) {
          const m = get().sessions.find((x) => x.id === sessionId);
          if (String(err instanceof Error ? err.message : err).includes('UNTRUSTED_WORKSPACE') && m?.cwd) {
            useTrustStore.getState().requestTrust({
              engine: m.engine,
              cwd: m.cwd,
              resume: () => get().steerQueued(sessionId, id).then(() => undefined),
            });
          } else {
            rlog.error('chat', 'queued steer idle dispatch failed', { sessionId }, err);
          }
          return 'none';
        }
        get().removeQueued(sessionId, id);
        return 'sent';
      }
      let ok = false;
      // **乐观置位 `steering`（必须早于 IPC）**：出队逻辑 `dispatchNextQueued` 唯一的
      // 跳过判据就是 `!q.steering`（本文件 `queue.findIndex((q) => !q.steering)`）。
      // 而这次 steer 在途可能很久（主进程侧文档提取 + 视觉转写 + 影子快照，最长约 90s），
      // 期间 `turn.ended` 一旦到达就会把**同一段文本**当普通排队消息再发一次 ——
      // 模型收到两遍、两条 user 气泡，且确认回执因该项已摘队而匹配不到（静默）。
      // 故：进 steer 前先置位，失败/降级时再撤回（下方）。
      set((s) => ({
        queues: {
          ...s.queues,
          [sessionId]: (s.queues[sessionId] ?? []).map((q) =>
            q.id === id ? { ...q, steering: true, steerAcked: false } : q,
          ),
        },
      }));
      scheduleOutboxPersist(get);
      try {
        // 直接用队列项 id 作为引擎侧 client_user_message_id：确认回显
        // （user.echo.messageId）到达时按同一 id 从队列移除该项；同时与
        // changeTracker 共用该 id 拍快照，回退到此提问时能找到还原点。
        const steerMessageId = id;
        ok = await window.cyberslots.sessionSteer(
          sessionId,
          serializeSelections(item.selections) + item.text,
          item.attachments,
          steerMessageId,
          // 回显/落库用显示文本（用户真正打的那段）：信封只随请求下发。
          item.text,
        );
      } catch (err) {
        // 引擎/网络异常：消息保留，继续按不可注入降级（插队到队首）。
        rlog.error('chat', 'sessionSteer ipc failed (queued)', { sessionId }, err);
      }
      if (ok) {
        // 已在调用前置位，这里补「已受理」位并推送镜像/落盘（手机端镜像行同刻进
        // 「引导中」）。撤回入口只认 steerAcked=true：IPC 在途（false）时引擎侧
        // 还没有可撤回实体，UI 只显示 spinner。
        set((s) => ({
          queues: {
            ...s.queues,
            [sessionId]: (s.queues[sessionId] ?? []).map((q) =>
              // 只翻仍处 steering 的项：若 steer.cancelled 事件先于 IPC 回执到达
              // （引擎秒撤），这里不能把已清掉的标记重新点亮。
              q.id === id && q.steering ? { ...q, steering: true, steerAcked: true } : q,
            ),
          },
        }));
        scheduleOutboxPersist(get);
        scheduleQueueSync(get);
        return 'steering';
      }
      // 未注入成功 → **撤回乐观置位**，否则该项会被出队逻辑永久跳过（既没插进去、
      // 也不会被自动派发），比原来的「事后置位」更糟。
      set((s) => ({
        queues: {
          ...s.queues,
          [sessionId]: (s.queues[sessionId] ?? []).map((q) =>
            q.id === id ? { ...q, steering: false, steerAcked: false } : q,
          ),
        },
      }));
      scheduleOutboxPersist(get);
      // 无原生 steer 或当前回合不可注入（review/compact）: fall back to queue
      // head; when already there, report 'head' so the UI can explain.
      const after = get().queues[sessionId] ?? [];
      const cur = after.findIndex((q) => q.id === id);
      if (cur > 0) {
        get().moveQueued(sessionId, cur, 0);
        return 'moved';
      }
      // 队列零变化（项已在队首）不会触发快照订阅推送——手机端 remote.steer 转发后
      // 乐观置位的 steering 标记需要一次显式推送收敛，否则镜像行滞留「引导中」。
      scheduleQueueSync(get);
      return 'head';
    },

    /** 撤回一条「引导中」的 steer（契约见接口注释）。
     *
     *  **只清标记、不动队列**：撤回成功的项留在数组原位，之后按普通排队项
     *  在当前回合结束后派发 —— 不弹输入框（那是「编辑」的语义）、不 removeQueued。
     *  主进程成功路径会 forward `steer.cancelled`，与这里按返回值清标记是幂等的；
     *  这里主动清一次是为了让 IPC 回执立即可见（事件可能晚到/合并批次）。 */
    async cancelSteer(sessionId, id) {
      if (isMainOwnedOutbox()) return bridgeCancelSteer(set, sessionId, id);
      const item = (get().queues[sessionId] ?? []).find((q) => q.id === id);
      if (!item) return 'none';
      let result: SteerCancelResult;
      try {
        result = await window.cyberslots.sessionCancelSteer(sessionId, id);
      } catch (err) {
        // 协议错误/超时等无法判定：保持 steering（等 user.echo/steer.confirmed 兜底），
        // 由调用方如实提示失败，绝不静默删除。
        rlog.error('chat', 'sessionCancelSteer ipc failed', { sessionId }, err);
        return 'unknown';
      }
      if (result === 'cancelled') {
        set((s) => ({
          queues: {
            ...s.queues,
            // map（而非 filter）：保持队列项与位置不变，只清 steering 标记。
            [sessionId]: (s.queues[sessionId] ?? []).map((q) =>
              q.id === id ? { ...q, steering: false, steerAcked: false } : q,
            ),
          },
        }));
        scheduleOutboxPersist(get);
        scheduleQueueSync(get);
        // 撤回成功 = 该项恢复为普通排队项。若撤回回执晚于 turn.ended（回合已
        // 结束、不会再有任何事件来踢队列），必须在这里补一次派发，否则它会
        // 永久滞留队列直到用户手动操作。会话仍忙时 dispatchNextQueued 自己会
        // 500ms 重试，turn.ended 的调用点照常兜底。
        dispatchNextQueued(get, set, sessionId);
      }
      // 'consumed' / 'unsupported' / 'unknown'：保持 steering=true。consumed 由
      // user.echo / steer.confirmed 收口；其余保持原状并如实提示，不假装成功。
      return result;
    },

    /** Engine-native goal (codex only — UI hides the control for kimi). */
    async setGoal(objective, attachments) {
      const { activeSessionId } = get();
      if (!activeSessionId) return;
      await get().setGoalTo(activeSessionId, objective, attachments);
    },

    /** 面向指定会话提交 goal（队列补发时 activeSessionId 不一定是目标会话）。 */
    async setGoalTo(sessionId, objective, attachments) {
      if (!get().sessions.some((s) => s.id === sessionId)) return;
      // 用户主动设 goal = 新意图：清除上一轮「停止」残账，避免没有产生
      // turn.ended 的空窗停止误伤本次 goal 回合的队列派发。
      stopRequested.delete(sessionId);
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
      // 在途标记（同 sendPrompt）：goal 下发期间（引擎懒启动/视觉转写/首回合
      // 认领等待）输入框立即切换为中止钮 —— 此前只靠回合 running 状态，发出后
      // 到 working 出现前按钮一直是置灰「发送」，也无中止入口。claude 侧
      // sessionGoalSet 在首回合 init 认领后才兑现，此刻 status 已 running，
      // sending 清除与 busy 无缝衔接；期间点停止走 cancel 空窗记账补发 interrupt。
      stampTurnStart(set, get, sessionId);
      set((s) => ({ sending: { ...s.sending, [sessionId]: true } }));
      try {
        await window.cyberslots.sessionGoalSet(sessionId, objective, attachments, userMsg.id);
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
      } finally {
        set((s) => ({ sending: { ...s.sending, [sessionId]: false } }));
      }
    },

    async controlGoal(action) {
      const { activeSessionId } = get();
      if (!activeSessionId) return;
      try {
        await window.cyberslots.sessionGoalControl(activeSessionId, action);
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
