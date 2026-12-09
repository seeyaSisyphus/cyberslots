/**
 * messageFold — 「事件 → 消息列表」折叠的唯一真源。
 *
 * 来源：原样抽离自渲染层 `chatStore.foldMessage`（5711-6079），并把 `applyEnvelope`
 * 包裹层里**会改消息**的分支一并并入（planDoc 提升 / usage.update 回填 / session.status
 * 待办收敛 / system.notice / modes.update 计划退出标记 / turn.retry.* 错误卡脚注），
 * 使「改消息」只有一个入口。
 *
 * 为什么收进 shared：消息持久化权威在主进程（messageStore 用本函数折叠引擎事件并
 * 落盘），渲染层只做展示。放 shared 而不是 main 下，是为了让渲染层测试与对拍探针
 * 能直接复用同一实现，从编译期杜绝「双端两份折叠」的分叉可能。
 *
 * 纯度：只依赖入参（messages / event / ctx），不读任何全局状态；唯二副作用源
 * `Date.now` / `crypto.randomUUID` 可经 ctx 注入（测试用，生产缺省即可）。
 * 事件序要求：与线上落盘同源——调用方必须按事件到达顺序逐个喂入。
 */

import type {
  EngineEvent,
  UnifiedMessage,
} from './types';
import type { MessageOp } from './messageOps';
import { planModeSupported } from './types';
import { isEngineProbeNotice } from './engineProbeNotice';
import { xagentDispatchSignature } from './xagentDispatch';
import { buildErrorDetail, normalizeErrorMessage } from './errorDetail';
import { planEntriesEqual, stringArrayEqual } from './messageToolPatch';
import { isTerminalToolStatus } from './workflowSettle';
import {
  collapsePlanDocsPerTurn,
  endStreaming,
  foldDeltaEvent,
  foldPermissionRequestEvent,
  foldPermissionResolvedEvent,
  foldTurnEndedEvent,
  foldTurnRetryEvent,
  isQueueNoticeText,
  isTaskLikeToolCall,
  lastQueueNoticeIndex,
  looksLikePlanDoc,
  mergeSubagentTranscript,
  mergeToolContent,
  planStreamsAsText,
  stripProgressTailMode,
  type FoldCtx,
} from './messageFoldHelpers';

export {
  collapsePlanDocsPerTurn,
  looksLikePlanDoc,
  mergeSubagentTranscript,
  planStreamsAsText,
  type FoldCtx,
};

// ------------------------------------------------------------------ 折叠本体

/**
 * 尾段纯文本/思考增量快路径：在完全等价于 `foldMessages + diffMessages` 的前提下，
 * 直接 O(1) 产出新数组与唯一 `appendText` op，跳过 `tryFastDiff` 全数组扫描及
 * `pureTextAppend` 中 O(L) 的 `next.text.startsWith(old.text)` ConsString 扁平化
 * （长正文流式期由 O(L²) 降至 O(1)）。
 * 任一前提不满足（非尾段、非流式、segmentBreak、附带新 messageId 或新 durationMs）
 * 返回 undefined，交由通用 `foldMessages + diffMessages` 路径处理。
 */
export function tryFoldTailAppend(
  messages: UnifiedMessage[],
  event: EngineEvent,
): { next: UnifiedMessage[]; ops: [MessageOp] } | undefined {
  if (event.type !== 'text.delta' && event.type !== 'thinking.delta') return undefined;
  if (!event.text) return undefined;
  const last = messages[messages.length - 1];
  const kind = event.type === 'text.delta' ? 'text' : 'thinking';
  if (!last || last.kind !== kind || last.turnId !== event.turnId || !last.streaming) return undefined;
  if (event.messageId !== undefined && event.messageId !== last.messageId) return undefined;
  if (
    last.kind === 'thinking' &&
    event.type === 'thinking.delta' &&
    event.durationMs !== undefined &&
    event.durationMs !== last.durationMs
  ) {
    return undefined;
  }
  const updated: UnifiedMessage = { ...last, text: last.text + event.text };
  const next = messages.slice();
  next[next.length - 1] = updated;
  return { next, ops: [{ op: 'appendText', id: last.id, text: event.text }] };
}

/**
 * 把一条事件折叠进消息列表，返回新数组（不改入参）。
 * 不处理的事件类型原样返回输入（同一引用）。
 *
 * 刻意**不**覆盖的事件（各有专属通道，别在这里加）：
 *  - `session.noteAppended`：主进程直写公告的回声同步，消息本体已由主进程落库，
 *    渲染层按 id 去重插入即可——进折叠会让主进程双写；
 *  - `goal.update` 完成公告 / `background.status` 合并公告：带状态（暂存窗、合并窗）
 *    的公告组装在主进程 messageStore 侧的胶水层，不在纯折叠里。
 */
export function foldMessages(messages: UnifiedMessage[], event: EngineEvent, ctx?: FoldCtx): UnifiedMessage[] {
  const now = ctx?.now?.() ?? Date.now();
  const uuid = ctx?.uuid ?? (() => crypto.randomUUID());
  switch (event.type) {
    case 'turn.started': {
      const ownerIds = ctx?.dispatchOwnerIds ?? (ctx?.dispatchOwner ? [ctx.dispatchOwner.messageId] : []);
      if (ownerIds.length === 0) return messages;
      const ids = new Set(ownerIds);
      let changed = false;
      const next = messages.map((message) => {
        if (!ids.has(message.id) || message.kind !== 'user' || (message.turnId !== -1 && message.turnId !== 0)) return message;
        changed = true;
        return { ...message, turnId: event.turnId };
      });
      return changed ? next : messages;
    }

    case 'user.echo': {
      const echoId = event.messageId ?? uuid();
      // **同 id 幂等**（与 messageStore.append 的按 id 幂等对称）：
      // `announceUser`（远程直发 / cron / 赛马，携带 messageId）与 prompt 通道的
      // `appendUserMessageFromPrompt` 会以**同一 id** 双通道到达，这是合法形态。
      // 旧实现无条件追加 → 库里真落两条同 id（视图侧被 tolerant put 按 id 原位
      // 替换而看不出，掩盖症状），快照写盘后下次水合即显形为「同一提问两个气泡」，
      // 且回退按 id 只截断到第一条、第二条永远清不掉。
      // 原位替换语义：后到者以最新文本/附件为准（回显通常先到、落库后到，
      // 两者内容一致；若不一致，后到者即用户可见的权威版本）。
      const existingIdx = messages.findIndex((m) => m.id === echoId);
      const prev = existingIdx >= 0 ? messages[existingIdx]! : undefined;
      const raceResult = event.raceResult ?? (prev?.kind === 'user' ? prev.raceResult : undefined);
      const xagentDispatch = event.xagentDispatch ?? (prev?.kind === 'user' ? prev.xagentDispatch : undefined);
      const sessionLinks = event.sessionLinks ?? (prev?.kind === 'user' ? prev.sessionLinks : undefined);
      const sessionLink = event.sessionLink ?? (prev?.kind === 'user' ? prev.sessionLink : undefined);
      const webDebugCard = event.webDebugCard ?? (prev?.kind === 'user' ? prev.webDebugCard : undefined);
      const echo: UnifiedMessage = prev?.kind === 'user'
        ? {
            ...prev,
            turnId: event.turnId,
            text: event.text,
            attachments: event.attachments,
            ...(event.selections?.length ? { selections: event.selections } : {}),
            ...(webDebugCard ? { webDebugCard } : {}),
            ...(raceResult ? { raceResult } : {}),
            ...(xagentDispatch ? { xagentDispatch } : {}),
            ...(sessionLinks?.length ? { sessionLinks } : {}),
            ...(sessionLink ? { sessionLink } : {}),
            sentAsGoal: event.sentAsGoal || prev.sentAsGoal,
          }
        : {
            kind: 'user',
            id: echoId,
            turnId: event.turnId,
            text: event.text,
            attachments: event.attachments,
            ...(event.selections?.length ? { selections: event.selections } : {}),
            ...(webDebugCard ? { webDebugCard } : {}),
            ...(raceResult ? { raceResult } : {}),
            ...(xagentDispatch ? { xagentDispatch } : {}),
            ...(sessionLinks?.length ? { sessionLinks } : {}),
            ...(sessionLink ? { sessionLink } : {}),
            sentAsGoal: event.sentAsGoal || undefined,
            createdAt: now,
          };
      if (
        prev?.kind === 'user' &&
        prev.turnId === echo.turnId &&
        prev.text === echo.text &&
        prev.sentAsGoal === echo.sentAsGoal &&
        prev.selections === echo.selections &&
        prev.webDebugCard === echo.webDebugCard &&
        prev.raceResult === echo.raceResult &&
        xagentDispatchSignature(prev.xagentDispatch) === xagentDispatchSignature(echo.xagentDispatch)
      ) {
        return messages;
      }
      if (existingIdx >= 0) {
        const next = messages.slice();
        next[existingIdx] = echo;
        return next;
      }
      return [...endStreaming(messages, now), echo];
    }

    case 'text.delta':
    case 'thinking.delta':
      return foldDeltaEvent(messages, event, ctx, now, uuid);

    case 'thinking.promote': {
      // 引擎把「写给用户的正文」当思考块返回（omp `ThinkingContent.narration`：
      // Claude Opus 5.5 在工具调用之间写的答复，上游以 signed thinking 块下发）。
      // 流式期宿主只能按 thinking 落地，`message_end` 才带该标志 —— 这里把已落地的
      // 思考段改判为正文，否则答复会折进「思考」块，回合结束后从正文里消失。
      //
      // 命中判据刻意从紧：同回合 + 同 messageId + **文本后缀**。思考段可能是
      // 「推理 + 正文」的拼接（相邻 thinking 块在流里没有边界），后缀命中即按边界
      // 切开；命不中一律原样返回 —— 宁可少改，绝不把推理内容错当正文塞给用户。
      if (!event.text) return messages;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.kind !== 'thinking' || m.turnId !== event.turnId) continue;
        if (event.messageId !== undefined && m.messageId !== event.messageId) continue;
        if (!m.text.endsWith(event.text)) return messages;
        const head = m.text.slice(0, m.text.length - event.text.length);
        const promoted: UnifiedMessage = {
          kind: 'text',
          id: uuid(),
          turnId: m.turnId,
          text: event.text,
          streaming: m.streaming,
          createdAt: m.createdAt,
          ...(m.messageId !== undefined ? { messageId: m.messageId } : {}),
        };
        const next = messages.slice();
        if (head) {
          // 推理前缀留在思考段（该块已结束），正文单独成段插在其后。
          next[i] = { ...m, text: head, streaming: false, durationMs: m.durationMs ?? now - m.createdAt };
          next.splice(i + 1, 0, promoted);
        } else {
          // 整段就是正文：原位换 kind，保住 id（journal 走 put 原位替换）。
          next[i] = { ...promoted, id: m.id };
        }
        return next;
      }
      return messages;
    }

    case 'text.continued': {
      let next: UnifiedMessage[] | undefined;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (
          m.kind !== 'text' ||
          m.planDoc ||
          m.turnId !== event.turnId ||
          m.messageId !== event.messageId ||
          !m.text.trim()
        ) {
          continue;
        }
        if (m.continuedAfterStop === event.reason && !m.streaming) continue;
        next ??= messages.slice();
        next[i] = { ...m, streaming: false, continuedAfterStop: event.reason };
      }
      return next ?? messages;
    }

    case 'tool.upsert': {
      // 既有工具卡的就地刷新（状态/进度更新）不插入新块 —— 不得动尾部文本段的
      // streaming：kimi 在正文流式输出途中会对仍在跑的工具高频推 tool_call_update，
      // 每次误收尾都会把一条回复切成几十条碎消息（实测正文中字、行内代码被劈开）。
      // 倒扫定位：活跃工具卡集中在消息尾，13k+ 长会话由 O(N) 降至 O(1)。
      let idx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.kind === 'tool_call' && m.toolCallId === event.toolCallId) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        const prev = messages[idx]!;
        if (prev.kind !== 'tool_call') return messages;
        // 首个终态 status 到达时定格工具执行耗时（会话用量「工具调用」栏）；
        // 原卡跨波次推进/重开或拆卡重试时不得沿用上一波次/代次的 durationMs，且从本波次重开时刻起算回退耗时。
        const nextStatus = event.status ?? prev.status;
        const epochChanged =
          event.content?.subagent?.runEpoch !== undefined &&
          event.content.subagent.runEpoch !== (prev.content?.subagent?.runEpoch ?? 1);
        const waveChanged =
          !epochChanged &&
          (event.content?.subagent?.wave ?? 1) > (prev.content?.subagent?.wave ?? 1);
        const waveOrEpochChanged = waveChanged || epochChanged;
        const waveStart = waveOrEpochChanged ? now : (prev.reopenedAt ?? prev.createdAt);
        const durationMs =
          waveOrEpochChanged && !isTerminalToolStatus(nextStatus)
            ? undefined
            : ((waveOrEpochChanged ? undefined : prev.durationMs) ??
                (isTerminalToolStatus(nextStatus) ? Math.max(0, now - waveStart) : undefined));
        const reopenedAt = isTerminalToolStatus(nextStatus)
          ? undefined
          : waveOrEpochChanged
            ? now
            : prev.reopenedAt;
        const title = event.title ?? prev.title;
        const toolKind = event.toolKind ?? prev.toolKind;
        const toolName = event.toolName ?? prev.toolName;
        const status = nextStatus;
        const content = mergeToolContent(prev.content, event.content, isTaskLikeToolCall(prev), isTerminalToolStatus(event.status));
        const locations =
          event.locations === undefined
            ? prev.locations
            : stringArrayEqual(prev.locations, event.locations)
              ? prev.locations
              : event.locations;
        // 相同内容帧直接跳过（零数组拷贝、零 diff、零 journal/IPC 写放大）。
        if (
          title === prev.title &&
          toolKind === prev.toolKind &&
          toolName === prev.toolName &&
          status === prev.status &&
          content === prev.content &&
          locations === prev.locations &&
          durationMs === prev.durationMs &&
          reopenedAt === prev.reopenedAt
        ) {
          return messages;
        }
        const { reopenedAt: _prevReopenedAt, ...prevBase } = prev;
        const merged: UnifiedMessage = {
          ...prevBase,
          title,
          toolKind,
          toolName,
          status,
          content,
          locations,
          durationMs,
          ...(reopenedAt !== undefined ? { reopenedAt } : {}),
        };
        const next = messages.slice();
        next[idx] = merged;
        return next;
      }
      // 新工具调用开始 = 之前的文本流已结束，收尾遗留的流式 caret。
      const base = endStreaming(messages, now);
      return [
        ...base,
        {
          kind: 'tool_call',
          id: uuid(),
          turnId: event.turnId,
          toolCallId: event.toolCallId,
          title: event.title ?? (event.toolKind === 'task' || event.content?.subagent ? '' : event.toolCallId),
          toolKind: event.toolKind ?? 'other',
          toolName: event.toolName,
          status: event.status ?? 'pending',
          content: stripProgressTailMode(event.content),
          locations: event.locations,
          durationMs: isTerminalToolStatus(event.status) ? 0 : undefined,
          createdAt: now,
        },
      ];
    }

    case 'plan.update': {
      // 会话级待办回填（引擎持久待办的启动同步，如 opencode resume 拉账 / omp get_state）：
      // 不属于任何对话回合，不落内联卡片，只作输入框上方 PlanWidget 的数据源。
      // 每次回填把卡片放在尾部（PlanWidget 与手机端尾窗只取数组最后一条 plan）：
      //  - 旧卡已在尾部：原位更新并保持 id/createdAt 稳定，内容未变则直接跳过；
      //  - 旧卡不在尾部：摘除旧卡并在尾部以**新 id**追加，严禁把同一个旧 id 从中间移到尾部 ——
      //    那会触发 diffMessages 防重排红线抛错，强制 56MB+ 全历史重水合。
      if (event.sessionLevel) {
        const hit = messages.findIndex((m) => m.kind === 'plan' && m.turnId === event.turnId);
        const prev = hit >= 0 ? (messages[hit] as Extract<UnifiedMessage, { kind: 'plan' }>) : undefined;
        if (prev && hit === messages.length - 1) {
          if (prev.sessionLevel === true && planEntriesEqual(prev.entries, event.entries)) return messages;
          const next = messages.slice();
          next[hit] = { ...prev, entries: event.entries, sessionLevel: true };
          return next;
        }
        const card: UnifiedMessage = {
          kind: 'plan',
          id: uuid(),
          turnId: event.turnId,
          entries: event.entries,
          sessionLevel: true,
          createdAt: prev?.createdAt ?? now,
        };
        if (hit < 0) return [...messages, card];
        const next = messages.slice();
        next.splice(hit, 1);
        next.push(card);
        return next;
      }
      // 既有计划面板（同回合）的就地刷新不插入新块 —— 同 tool.upsert，不得
      // 误收尾尾部流式文本段。
      let idx = -1;
      for (let i = messages.length - 1; i >= 0; i--) {
        const m = messages[i]!;
        if (m.kind === 'plan' && m.turnId === event.turnId) {
          idx = i;
          break;
        }
      }
      if (idx >= 0) {
        const prev = messages[idx] as Extract<UnifiedMessage, { kind: 'plan' }>;
        if (planEntriesEqual(prev.entries, event.entries)) return messages;
        const next = messages.slice();
        next[idx] = { ...prev, entries: event.entries };
        return next;
      }
      const base = endStreaming(messages, now);
      return [
        ...base,
        { kind: 'plan', id: uuid(), turnId: event.turnId, entries: event.entries, createdAt: now },
      ];
    }

    case 'plan.document': {
      // opencode plan_exit 拦截产出的计划文档 → 落 planDoc 正文卡。
      // 同回合去重（模型可能多次 plan_exit）+ collapsePlanDocsPerTurn 保持单卡。
      const base = endStreaming(messages, now);
      if (base.some((m) => m.kind === 'text' && m.planDoc && m.text === event.text)) return base;
      const doc: UnifiedMessage = {
        kind: 'text',
        id: uuid(),
        turnId: event.turnId,
        text: event.text,
        streaming: false,
        planDoc: true,
        planExitRequestId: event.questionRequestId,
        createdAt: now,
      };
      return collapsePlanDocsPerTurn([...base, doc], event.turnId).messages;
    }

    case 'permission.request':
      return foldPermissionRequestEvent(messages, event, now, uuid);

    case 'permission.resolved':
      return foldPermissionResolvedEvent(messages, event, now);

    case 'turn.ended':
      return foldTurnEndedEvent(messages, event, ctx, now, uuid);

    case 'error': {
      // 标准错误事实（detail）优先；旧适配器仍只发 source/code/status/raw，
      // 这里兜底归一。原文的脱敏与截断在适配层出口完成（见 @shared/errorDetail），
      // 此处只做形状归一；全空则不带 detail（卡面维持现状，不渲染空 meta 行）。
      const d = event.detail;
      const detail = buildErrorDetail({
        source: d?.source ?? event.source,
        cause: d?.cause,
        impact: d?.impact,
        phase: d?.phase,
        configStage: d?.configStage,
        evidence: d?.evidence,
        messageKey: d?.messageKey,
        messageParams: d?.messageParams,
        code: d?.code ?? event.code,
        status: d?.status ?? event.status,
        raw: d?.raw ?? event.raw,
      });
      return [
        ...messages,
        {
          kind: 'error',
          id: uuid(),
          turnId: event.turnId ?? -1,
          message: normalizeErrorMessage(event.message) ?? event.message,
          ...(detail ? { detail } : {}),
          createdAt: now,
        },
      ];
    }

    // ------------------------------------------------------------ 以下为原 applyEnvelope
    // 包裹层里「会改消息」的分支，并入折叠保证单一入口。

    case 'usage.update': {
      // kimi 的 usage_update 可能晚于 turn.ended 到达 — 回填到刚结束回合的统计行，
      // 避免统计行只剩用时一段（e2e 实测）。
      const last = messages[messages.length - 1];
      if (last && last.kind === 'turn_end' && last.usage?.contextUsed == null && last.usage?.inputTokens == null) {
        return [
          ...messages.slice(0, -1),
          { ...last, usage: { ...last.usage, contextUsed: event.used, contextMax: event.size || undefined } },
        ];
      }
      return messages;
    }

    case 'session.status': {
      // 引擎回到非运行态 → 收敛仍标「进行中」的待办为 pending：模型常在收尾时忘记
      // 再推一次 plan 更新，不收敛的话第一项会永远停在 loading（与重启恢复的
      // 孤儿态收敛同语义；没人在跑 = 不存在进行中）。挂在 status 而非 turn.ended，
      // 连 background 自发回合收尾也一并覆盖。
      if (event.status !== 'idle' && event.status !== 'error' && event.status !== 'closed') return messages;
      let changed = false;
      const next = messages.map((m) => {
        if (m.kind !== 'plan' || !m.entries.some((e) => e.status === 'in_progress')) return m;
        changed = true;
        return { ...m, entries: m.entries.map((e) => (e.status === 'in_progress' ? { ...e, status: 'pending' as const } : e)) };
      });
      return changed ? next : messages;
    }

    case 'system.notice': {
      // 引擎内部「工具面状态回显」（omp `xd://: mounted …`，判据 @shared/engineProbeNotice）
      // **不进消息库**：它随适配器每次重建（idle-sweep 恢复）重发，落库即按恢复次数
      // 线性堆积在会话首屏；对用户零价值（契约 306 瞬态反馈禁持久化）。这里是主进程
      // 唯一的持久化入口 —— 任何引擎重发同一形态都不落库。
      if (isEngineProbeNotice(event.text)) return messages;
      // BYOK 上游排队是可合并的状态行：30s 公告、60s 超时、重试尝试都更新同一条，
      // 不按尝试次数堆叠。
      if (isQueueNoticeText(event.text)) {
        const idx = lastQueueNoticeIndex(messages);
        if (idx >= 0) {
          const next = [...messages];
          const prev = next[idx] as Extract<UnifiedMessage, { kind: 'system' }>;
          next[idx] = { ...prev, text: event.text };
          return next;
        }
      }
      // 主进程/适配器会话内系统公告（MCP 注入面降级提示等）—— 落 kind:'system'
      // 消息（turnId -1 无回合哨兵）。
      return [
        ...messages,
        {
          kind: 'system',
          id: uuid(),
          turnId: -1,
          text: event.text,
          createdAt: now,
        },
      ];
    }

    case 'modes.update': {
      // plan→build 切换（plan_exit approved / 用户发消息触发）：自动标记有
      // planExitRequestId 的 planDoc 卡为已实施（按钮消失）。
      // ctx.planMode 是事件生效前的旧值；引擎不支持 plan 轴时按 false 收敛
      //（planModeSupported 卡口：dsh 按 preset 分档，minimal 收敛 false）。
      const effective = ctx?.engine && !planModeSupported(ctx.engine, ctx.agentPreset) ? false : event.planMode;
      if (effective || !ctx?.planMode) return messages;
      if (!messages.some((m) => m.kind === 'text' && m.planDoc && m.planExitRequestId && !m.planImplemented)) {
        return messages;
      }
      return messages.map((m) =>
        m.kind === 'text' && m.planDoc && m.planExitRequestId && !m.planImplemented
          ? { ...m, planImplemented: true }
          : m,
      );
    }

    case 'turn.retry.scheduled':
    case 'turn.retry.started':
    case 'turn.retry.exhausted':
    case 'turn.retry.cancelled':
    case 'turn.retry.recovered':
      return foldTurnRetryEvent(messages, event, ctx);

    default:
      return messages;
  }
}
