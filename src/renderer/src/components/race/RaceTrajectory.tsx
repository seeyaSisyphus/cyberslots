/**
 * RaceTrajectory — 单角色事件时间线（MusePi TrajectoryView 的赛马裁剪版）：
 * 从角色 session 的 UnifiedMessage[] 推导事件流（用户回声 / 回答 / 思考 /
 * 工具调用 / 系统 / 回合收尾），渲染为可点选的时间条 + 检视器。
 *
 * 与 RaceLane 的分工：RaceLane 是流式正文直播；本组件是「过程结构」——
 * 用于回答「这一选手为什么赢 / 执行者在哪一步动了文件 / 审计失败前发生了什么」。
 * 数据全部来自 renderer 已有的 chatStore 消息，不新增 IPC。
 */

import { useEffect, useMemo, useState } from 'react';

import type { UnifiedMessage } from '@shared/types';
import { fmtTokens } from '@shared/formatTokens';

import { useT, type MsgKey } from '../../i18n';
import { useChatStore } from '../../store/chatStore';
import { fmtElapsed } from '../MessageList';
import FadeScroll from '../FadeScroll';

export type RaceTrajectoryKind = 'user' | 'text' | 'thinking' | 'tool' | 'system' | 'turn_end';

export interface RaceTrajectoryEvent {
  id: string;
  kind: RaceTrajectoryKind;
  turnId: number;
  title: string;
  detail?: string;
  createdAt: number;
  durationMs?: number;
  apiDurationMs?: number;
  inputTokens?: number;
  outputTokens?: number;
  cachedTokens?: number;
  toolStatus?: string;
}

function truncate(text: string, max: number): string {
  const oneLine = text.trim().replace(/\s+/g, ' ');
  return oneLine.length > max ? `${oneLine.slice(0, max)}…` : oneLine;
}

function toolDetail(m: Extract<UnifiedMessage, { kind: 'tool_call' }>): string | undefined {
  const parts: string[] = [];
  if (m.toolName) parts.push(m.toolName);
  if (m.locations?.length) parts.push(m.locations.join(', '));
  const content = m.content?.text;
  if (content) parts.push(truncate(content, 220));
  if (m.durationMs !== undefined) parts.push(`${m.durationMs}ms`);
  return parts.length ? parts.join(' · ') : undefined;
}

/** 消息流 → 轨迹事件（纯函数，供单测）。turn_end 作为回合边界事件保留，
 *  它的 usage/duration 用于检视器回答「这回合烧了多少」。 */
export function buildRaceTrajectory(messages: readonly UnifiedMessage[] | undefined): RaceTrajectoryEvent[] {
  if (!messages) return [];
  const events: RaceTrajectoryEvent[] = [];
  for (const m of messages) {
    if (!m) continue;
    switch (m.kind) {
      case 'user':
        events.push({
          id: m.id,
          kind: 'user',
          turnId: m.turnId,
          title: truncate(m.text, 80),
          detail: m.text,
          createdAt: m.createdAt,
        });
        break;
      case 'text':
        events.push({
          id: m.id,
          kind: 'text',
          turnId: m.turnId,
          title: truncate(m.text, 120),
          detail: m.text,
          createdAt: m.createdAt,
        });
        break;
      case 'thinking':
        events.push({
          id: m.id,
          kind: 'thinking',
          turnId: m.turnId,
          title: truncate(m.text, 100),
          detail: m.text,
          createdAt: m.createdAt,
        });
        break;
      case 'tool_call':
        events.push({
          id: m.id,
          kind: 'tool',
          turnId: m.turnId,
          title: m.toolName ?? m.title,
          detail: toolDetail(m),
          createdAt: m.createdAt,
          durationMs: m.durationMs,
          toolStatus: m.status,
        });
        break;
      case 'system':
        events.push({
          id: m.id,
          kind: 'system',
          turnId: m.turnId,
          title: truncate(m.text, 120),
          detail: m.text,
          createdAt: m.createdAt,
        });
        break;
      case 'turn_end': {
        events.push({
          id: m.id,
          kind: 'turn_end',
          turnId: m.turnId,
          title: m.stopReason,
          createdAt: m.createdAt,
          durationMs: m.durationMs,
          apiDurationMs: m.apiDurationMs,
          inputTokens: m.usage?.inputTokens,
          outputTokens: m.usage?.outputTokens,
          cachedTokens: m.usage?.cachedInputTokens,
        });
        break;
      }
      default:
        break;
    }
  }
  return events;
}

const KIND_KEY: Record<RaceTrajectoryKind, MsgKey> = {
  user: 'raceTrajKindUser',
  text: 'raceTrajKindText',
  thinking: 'raceTrajKindThinking',
  tool: 'raceTrajKindTool',
  system: 'raceTrajKindSystem',
  turn_end: 'raceTrajKindTurnEnd',
};

const KIND_DOT_CLASS: Record<RaceTrajectoryKind, string> = {
  user: 'bg-ink-soft',
  text: 'bg-accent',
  thinking: 'bg-ink-faint',
  tool: 'bg-ok',
  system: 'bg-warn',
  turn_end: 'bg-line',
};

function fmtClock(ms: number): string {
  const d = new Date(ms);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  return `${hh}:${mm}:${ss}`;
}

/** 时间条：事件点按时间比例投影到同一横轴。开始与结束重合时居中。 */
function TimelineStrip({
  events,
  selectedId,
  onSelect,
}: {
  events: RaceTrajectoryEvent[];
  selectedId: string | null;
  onSelect: (id: string) => void;
}): JSX.Element | null {
  if (events.length === 0) return null;
  const first = events[0]!.createdAt;
  const last = events[events.length - 1]!.createdAt;
  const span = Math.max(1, last - first);
  return (
    <div className="relative h-11 shrink-0 overflow-hidden rounded-xl border border-line bg-bg-input">
      {events.map((ev) => {
        const pct = ev.createdAt === first ? 0 : Math.min(100, Math.max(0, ((ev.createdAt - first) / span) * 100));
        const selected = ev.id === selectedId;
        return (
          <button
            key={ev.id}
            type="button"
            title={`${fmtClock(ev.createdAt)} · ${ev.title}`}
            onClick={() => onSelect(ev.id)}
            className={`absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border border-bg-panel transition hover:scale-125 ${KIND_DOT_CLASS[ev.kind]} ${selected ? 'ring-2 ring-accent' : ''}`}
            style={{ left: `${pct}%` }}
          />
        );
      })}
    </div>
  );
}

/** 选中事件检视器：类型 + 回合 + 时刻 + 用量/耗时。 */
function TrajectoryInspector({ event, t }: { event: RaceTrajectoryEvent; t: ReturnType<typeof useT> }): JSX.Element {
  const usage: string[] = [];
  if (event.inputTokens !== undefined) usage.push(`↑ ${fmtTokens(event.inputTokens)}`);
  if (event.outputTokens !== undefined) usage.push(`↓ ${fmtTokens(event.outputTokens)}`);
  if (event.cachedTokens !== undefined && event.cachedTokens > 0) usage.push(`${t('raceStatsCached')} ${fmtTokens(event.cachedTokens)}`);
  if (event.apiDurationMs !== undefined) usage.push(`${t('raceTrajApi')} ${fmtElapsed(event.apiDurationMs)}`);
  else if (event.durationMs !== undefined) usage.push(`${t('raceTrajDuration')} ${fmtElapsed(event.durationMs)}`);
  return (
    <div className="shrink-0 rounded-xl border border-line bg-bg-panel px-3 py-2.5 text-[12px]">
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-semibold text-ink">{t(KIND_KEY[event.kind])}</span>
        <span className="text-ink-faint">{t('raceTrajTurn', { n: event.turnId })}</span>
        <span className="tabular-nums text-ink-faint">{fmtClock(event.createdAt)}</span>
        <span className="ml-auto truncate text-ink-soft">{event.title}</span>
      </div>
      {event.detail && <div className="mt-1.5 max-h-24 overflow-y-auto whitespace-pre-wrap break-words text-ink-soft">{event.detail}</div>}
      {usage.length > 0 && <div className="mt-1.5 flex flex-wrap gap-x-3 gap-y-1 text-ink-faint">{usage.join(' · ')}</div>}
    </div>
  );
}

/** 轨迹面板：时间条 + 检视器 + 事件列表。 */
export default function RaceTrajectory({ sessionId }: { sessionId?: string }): JSX.Element {
  const t = useT();
  const messages = useChatStoreMessages(sessionId);
  const events = useMemo(() => buildRaceTrajectory(messages), [messages]);
  const [selectedId, setSelectedId] = useStateWithReset(sessionId, events);

  const selected = events.find((e) => e.id === selectedId) ?? null;
  if (events.length === 0) {
    return (
      <div className="flex h-full min-h-40 flex-col items-center justify-center gap-2 text-[12px] text-ink-faint">
        {sessionId ? t('raceTrajEmpty') : t('raceTrajNoSession')}
      </div>
    );
  }
  return (
    <div className="flex h-full min-h-0 flex-col gap-2.5">
      <TimelineStrip events={events} selectedId={selectedId} onSelect={setSelectedId} />
      {selected && <TrajectoryInspector event={selected} t={t} />}
      <FadeScroll from="panel" className="min-h-0 flex-1" scrollClassName="rounded-xl border border-line bg-bg-panel px-2 py-1">
        {events.map((ev) => (
          <button
            key={ev.id}
            type="button"
            onClick={() => setSelectedId(ev.id)}
            className={`flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left transition hover:bg-bg-hover ${ev.id === selectedId ? 'bg-bg-active' : ''}`}
          >
            <span className={`h-2.5 w-2.5 shrink-0 rounded-full ${KIND_DOT_CLASS[ev.kind]}`} />
            <span className="w-10 shrink-0 text-[10.5px] tabular-nums text-ink-faint">{fmtClock(ev.createdAt)}</span>
            <span className="w-9 shrink-0 text-[10.5px] text-ink-faint">{t('raceTrajTurn', { n: ev.turnId })}</span>
            <span className="min-w-0 flex-1 truncate text-[12px] text-ink">{ev.title}</span>
            {ev.durationMs !== undefined && <span className="shrink-0 text-[10px] tabular-nums text-ink-faint">{fmtElapsed(ev.durationMs)}</span>}
          </button>
        ))}
      </FadeScroll>
    </div>
  );
}

// —— RaceTrajectory 顶层稳定调用的 hook 封装 ——
// 事件列表为空时组件会 early return，因此所有 hook 都必须在 return
// 之前、且通过这两个固定 helper 调用（hooks-guard 的约束）。

function useChatStoreMessages(sessionId?: string): UnifiedMessage[] | undefined {
  return useChatStore((s) => (sessionId ? s.ui[sessionId]?.messages : undefined));
}

function useStateWithReset(sessionId: string | undefined, events: RaceTrajectoryEvent[]): [string | null, (id: string) => void] {
  const [selectedId, setSelectedId] = useState<string | null>(events[0]?.id ?? null);
  useEffect(() => {
    setSelectedId(events[0]?.id ?? null);
    // 会话切换时重置选中项；事件流推进不强制改用户当前选择。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId]);
  return [selectedId, setSelectedId];
}
