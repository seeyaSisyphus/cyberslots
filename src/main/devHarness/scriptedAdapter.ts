import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';

import type { EngineEvent } from '@shared/types';
import { readOnlySpecOf } from '@shared/engines/readOnlySpec';

import type { FacetedEngineAdapter } from '../engine/EngineAdapter';
import type { AdapterFactoryContext } from '../engine/session/sessionTypes';
import { syntheticCardId } from '../engine/toolCard';
import { isPathWithinPhysical } from '../util/pathIdentity';

interface ReplayPending {
  events: SafeReplayEvent[];
  index: number;
  requestId: string;
  turnId: number;
}

interface SafeReplayEvent {
  type: string;
  data: Record<string, unknown>;
}

const REPLAY_ALLOWED_TYPES = new Set([
  'session.status',
  'models.update',
  'modes.update',
  'commands.update',
  'thinking.update',
  'usage.update',
  'thinking.delta',
  'text.delta',
  'tool.upsert',
  'permission.request',
  'permission.resolved',
  'turn.started',
  'turn.ended',
  'session.meta',
  'background.status',
  'background.task.upsert',
  'background.task.settled',
  'background.task.reset',
  'goal.update',
  'system.notice',
  'steer.confirmed',
]);
const REPLAY_TURN_EVENT_TYPES = new Set(['text.delta', 'thinking.delta', 'tool.upsert']);
const REPLAY_FORBIDDEN_KEYS = new Set([
  'cwd',
  'workspaceRoots',
  'worktree',
  'transcriptDir',
  'repoRoot',
  'rootDir',
  'gitRoot',
  'engineSessionCwd',
  'workflowRoot',
]);
const REPLAY_MAX_EVENTS = 5000;
const REPLAY_MAX_FIXTURE_BYTES = 16 * 1024 * 1024;
const REPLAY_ALLOWED_META_KEYS = new Set(['title', 'agentPreset']);

function cloneReplayValue(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value === 'string') return value.length > 200_000 ? value.slice(0, 200_000) : value;
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (typeof value !== 'object') return undefined;
  if (depth >= 6) return undefined;
  if (Array.isArray(value)) {
    return value.slice(0, 500).map((item) => cloneReplayValue(item, depth + 1));
  }
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (REPLAY_FORBIDDEN_KEYS.has(key)) continue;
    const cloned = cloneReplayValue(item, depth + 1);
    if (cloned !== undefined) out[key] = cloned;
  }
  return out;
}

function cloneReplayObject(value: Record<string, unknown>): Record<string, unknown> {
  const cloned = cloneReplayValue(value);
  return cloned && typeof cloned === 'object' && !Array.isArray(cloned) ? (cloned as Record<string, unknown>) : {};
}

function parseReplayOptions(raw: Record<string, unknown>): Array<{ optionId: string; name: string; kind: string; description?: string }> {
  const out: Array<{ optionId: string; name: string; kind: string; description?: string }> = [];
  if (Array.isArray(raw.options)) {
    for (const option of raw.options.slice(0, 32)) {
      if (!option || typeof option !== 'object' || Array.isArray(option)) continue;
      const value = option as Record<string, unknown>;
      if (typeof value.optionId !== 'string' || !value.optionId) continue;
      const kind = typeof value.kind === 'string' && value.kind ? value.kind : 'allow_once';
      out.push({
        optionId: value.optionId,
        name: typeof value.name === 'string' && value.name ? value.name : value.optionId,
        kind,
        ...(typeof value.description === 'string' ? { description: value.description } : {}),
      });
    }
  }
  if (out.length === 0 && Array.isArray(raw.optionIds)) {
    for (const id of raw.optionIds.slice(0, 32)) {
      if (typeof id !== 'string' || !id) continue;
      out.push({ optionId: id, name: id, kind: id === 'skip' ? 'reject_once' : 'allow_once' });
    }
  }
  if (out.length === 0) {
    out.push({ optionId: 'allow', name: 'allow', kind: 'allow_once' });
    out.push({ optionId: 'deny', name: 'deny', kind: 'reject_once' });
  }
  return out;
}

function parseReplayEvents(rawEvents: unknown[]): SafeReplayEvent[] {
  if (rawEvents.length === 0 || rawEvents.length > REPLAY_MAX_EVENTS) {
    throw new Error('Harness replay fixture has an invalid event count');
  }
  const parsed: SafeReplayEvent[] = [];
  for (let index = 0; index < rawEvents.length; index += 1) {
    const raw = rawEvents[index];
    if (!raw || typeof raw !== 'object' || Array.isArray(raw) || typeof (raw as { type?: unknown }).type !== 'string') {
      throw new Error(`Harness replay fixture event at index ${index} is malformed`);
    }
    const record = raw as Record<string, unknown>;
    const type = record.type as string;
    if (!REPLAY_ALLOWED_TYPES.has(type)) {
      throw new Error(`Harness replay fixture event at index ${index} has an unsupported type`);
    }
    const rest: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(record)) {
      if (key !== 'type' && key !== 'turnId' && key !== 'requestId') rest[key] = value;
    }
    switch (type) {
      case 'session.meta': {
        const patch = rest.patch;
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) continue;
        const safePatch: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(patch as Record<string, unknown>)) {
          if (!REPLAY_ALLOWED_META_KEYS.has(key)) continue;
          if (typeof value !== 'string') continue;
          safePatch[key] = value.slice(0, 4096);
        }
        if (Object.keys(safePatch).length === 0) continue;
        parsed.push({ type, data: { patch: safePatch } });
        continue;
      }
      case 'permission.resolved':
      case 'steer.confirmed':
        continue;
      case 'turn.started':
        parsed.push({ type, data: {} });
        continue;
      case 'permission.request': {
        const options = parseReplayOptions(rest);
        const optionIds = Array.isArray(rest.optionIds)
          ? rest.optionIds.filter((id): id is string => typeof id === 'string').slice(0, 32)
          : options.map((option) => option.optionId);
        parsed.push({
          type,
          data: {
            options,
            optionIds,
            ...(typeof rest.isQuestion === 'boolean' ? { isQuestion: rest.isQuestion } : {}),
            ...(typeof rest.multiSelect === 'boolean' ? { multiSelect: rest.multiSelect } : {}),
            ...(typeof rest.canBack === 'boolean' ? { canBack: rest.canBack } : {}),
            ...(typeof rest.planReview === 'boolean' ? { planReview: rest.planReview } : {}),
            ...(typeof rest.background === 'boolean' ? { background: rest.background } : {}),
            ...(typeof rest.title === 'string' ? { title: rest.title.slice(0, 4096) } : {}),
          },
        });
        continue;
      }
      case 'turn.ended': {
        const safe = cloneReplayObject(rest);
        const end: Record<string, unknown> = {
          stopReason: typeof safe.stopReason === 'string' && safe.stopReason ? safe.stopReason : 'end_turn',
          showStats: typeof safe.showStats === 'boolean' ? safe.showStats : true,
        };
        for (const key of [
          'backgroundPending',
          'backgroundKind',
          'userStopped',
          'durationMs',
          'apiDurationMs',
          'outputDurationMs',
          'subagentDurationMs',
          'resolvedModel',
          'modelId',
          'effort',
          'usage',
        ]) {
          if (safe[key] !== undefined) end[key] = safe[key];
        }
        parsed.push({ type, data: end });
        continue;
      }
      case 'session.status': {
        if (typeof rest.status !== 'string' || !rest.status) {
          throw new Error(`Harness replay fixture event at index ${index} has no session status`);
        }
        parsed.push({ type, data: { status: rest.status } });
        continue;
      }
      case 'text.delta':
      case 'thinking.delta': {
        if (typeof rest.text !== 'string') {
          throw new Error(`Harness replay fixture event at index ${index} has no text payload`);
        }
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'commands.update': {
        if (!Array.isArray(rest.commands)) continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'background.status': {
        if (typeof rest.alive !== 'number' || typeof rest.pending !== 'number') continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'background.task.upsert': {
        const task = rest.task;
        if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
        const safeTask = cloneReplayObject(task as Record<string, unknown>);
        if (typeof safeTask.id !== 'string' || typeof safeTask.status !== 'string') continue;
        parsed.push({ type, data: { task: safeTask } });
        continue;
      }
      case 'background.task.settled': {
        if (typeof rest.taskId !== 'string' || !rest.taskId) continue;
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      }
      case 'tool.upsert': {
        const safe = cloneReplayObject(rest);
        for (const key of ['toolCallId', 'toolName', 'toolKind', 'status', 'title']) {
          if (safe[key] !== undefined && typeof safe[key] !== 'string') delete safe[key];
        }
        if (safe.locations !== undefined) {
          safe.locations = Array.isArray(safe.locations)
            ? safe.locations.filter((item): item is string => typeof item === 'string')
            : [];
        }
        parsed.push({ type, data: safe });
        continue;
      }
      case 'system.notice':
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
      default:
        parsed.push({ type, data: cloneReplayObject(rest) });
        continue;
    }
  }
  return parsed;
}

export function createScriptedHarnessAdapter(ctx: AdapterFactoryContext): FacetedEngineAdapter {
  let turn = 0;
  let activeTurn: number | undefined;
  let started = false;
  let disposed = false;
  let replayPending: ReplayPending | undefined;
  let lastSessionStatus = '';

  const emit = (event: EngineEvent): void => {
    if (disposed) return;
    if (event.type === 'session.status') lastSessionStatus = event.status;
    ctx.sink(event);
  };
  const finish = (turnId: number, stopReason: string): void => {
    if (activeTurn !== turnId) return;
    activeTurn = undefined;
    emit({
      type: 'turn.ended',
      turnId,
      stopReason,
      showStats: true,
      usage: { inputTokens: 10, outputTokens: 5 },
    });
    emit({ type: 'session.status', status: 'idle' });
  };

  const emitReplayPermission = (data: Record<string, unknown>, turnId: number, requestId: string): void => {
    emit({
      type: 'permission.request',
      turnId,
      requestId,
      title: typeof data.title === 'string' && data.title ? data.title : 'Harness replay question',
      options: data.options,
      optionIds: data.optionIds,
      ...(typeof data.isQuestion === 'boolean' ? { isQuestion: data.isQuestion } : {}),
      ...(typeof data.multiSelect === 'boolean' ? { multiSelect: data.multiSelect } : {}),
      ...(typeof data.canBack === 'boolean' ? { canBack: data.canBack } : {}),
      ...(typeof data.planReview === 'boolean' ? { planReview: data.planReview } : {}),
      ...(typeof data.background === 'boolean' ? { background: data.background } : {}),
    } as unknown as EngineEvent);
  };

  const drainReplay = async (): Promise<void> => {
    const pending = replayPending;
    if (!pending) return;
    while (pending.index < pending.events.length) {
      const item = pending.events[pending.index]!;
      pending.index += 1;
      if (item.type === 'turn.started') {
        if (activeTurn === undefined) {
          activeTurn = ++turn;
          emit({ type: 'turn.started', turnId: activeTurn });
          emit({ type: 'session.status', status: 'running' });
        }
        continue;
      }
      if (item.type === 'permission.request') {
        if (activeTurn === undefined) continue;
        pending.requestId = randomUUID();
        emitReplayPermission(item.data, activeTurn, pending.requestId);
        return;
      }
      if (item.type === 'turn.ended') {
        if (activeTurn === undefined) continue;
        const data = item.data;
        emit({
          ...data,
          type: 'turn.ended',
          turnId: activeTurn,
        } as unknown as EngineEvent);
        activeTurn = undefined;
        continue;
      }
      if (item.type === 'session.status') {
        emit({ type: 'session.status', status: String(item.data.status) } as unknown as EngineEvent);
        continue;
      }
      if (item.type.startsWith('background.')) {
        emit({ ...item.data, type: item.type } as unknown as EngineEvent);
        continue;
      }
      if (activeTurn === undefined) continue;
      const data = { ...item.data };
      if (item.type === 'tool.upsert' && typeof data.toolCallId !== 'string') {
        data.toolCallId = syntheticCardId('harness');
      }
      emit({
        ...data,
        type: item.type,
        ...(REPLAY_TURN_EVENT_TYPES.has(item.type) ? { turnId: activeTurn } : {}),
      } as unknown as EngineEvent);
    }
    replayPending = undefined;
    if (activeTurn === undefined && lastSessionStatus !== 'idle') {
      emit({ type: 'session.status', status: 'idle' });
    }
  };

  return {
    start: async () => {
      started = true;
      return { engineSessionId: `harness-${ctx.meta.engine}-${ctx.meta.id}` };
    },
    prompt: async (text: string) => {
      replayPending = undefined;
      const turnId = ++turn;
      activeTurn = turnId;
      emit({ type: 'turn.started', turnId });
      emit({ type: 'session.status', status: 'running' });
      try {
        const replayMatch = /^\s*REPLAY:([\s\S]+)$/i.exec(text);
        if (replayMatch) {
          const file = replayMatch[1]!.trim();
          const fixtureRoots = [join(process.cwd(), 'test', 'snapshots'), join(process.cwd(), 'test', 'e2e', 'fixtures')];
          if (!fixtureRoots.some((root) => isPathWithinPhysical(file, root)) && !isPathWithinPhysical(file, ctx.meta.cwd)) {
            throw new Error('Harness replay path is outside the session sandbox and registered fixtures');
          }
          let parsed: unknown;
          try {
            const bytes = await readFile(file);
            if (bytes.byteLength > REPLAY_MAX_FIXTURE_BYTES) {
              throw new Error('fixture too large');
            }
            parsed = JSON.parse(bytes.toString('utf8')) as unknown;
          } catch {
            throw new Error(`Harness replay fixture is unreadable or invalid: ${basename(file)}`);
          }
          if (
            !parsed ||
            typeof parsed !== 'object' ||
            Array.isArray(parsed) ||
            !Array.isArray((parsed as { events?: unknown }).events)
          ) {
            throw new Error('Harness replay fixture must contain an events array');
          }
          const events = parseReplayEvents((parsed as { events: unknown[] }).events);
          if (!events.some((event) => event.type === 'turn.ended')) {
            throw new Error('Harness replay fixture must contain a terminal turn.ended event');
          }
          const startIndex = events.findIndex((event) => event.type === 'turn.started');
          const replayEvents = startIndex >= 0 ? events.slice(startIndex + 1) : events;
          if (!replayEvents.some((event) => event.type === 'turn.ended')) {
            throw new Error('Harness replay fixture must contain a terminal turn.ended event');
          }
          replayPending = { events: replayEvents, index: 0, requestId: '', turnId };
          await drainReplay();
          return;
        }

      if (/^\s*HANG(?:\s|$)/i.test(text)) return;

      const writeMatch = /^\s*WRITE:([^:\n]+):([\s\S]*)$/i.exec(text);
      if (writeMatch) {
        if (ctx.meta.sidechat) throw new Error('Harness WRITE is disabled for read-only sidechat');
        const relativePath = writeMatch[1]?.trim() ?? '';
        const target = resolve(ctx.meta.cwd, relativePath);
        if (!isPathWithinPhysical(target, ctx.meta.cwd)) throw new Error('Harness write escaped the session sandbox');
        const content = writeMatch[2] ?? '';
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content, 'utf8');
        emit({
          type: 'tool.upsert',
          turnId,
          toolCallId: syntheticCardId('harness-write'),
          toolName: 'write',
          toolKind: 'write',
          status: 'completed',
          title: `Write ${relativePath}`,
          locations: [relativePath],
          content: { diff: { path: relativePath, newText: content } },
        });
        emit({ type: 'text.delta', turnId, text: `Wrote ${relativePath}` });
        finish(turnId, 'end_turn');
        return;
      }

      const delayMatch = /^\s*DELAY:(\d+):([\s\S]*)$/i.exec(text);
      if (delayMatch) {
        const ms = Math.min(60_000, Math.max(0, Number(delayMatch[1]) || 0));
        await new Promise<void>((resolveDelay) => setTimeout(resolveDelay, ms));
        if (disposed || activeTurn !== turnId) return;
        emit({ type: 'text.delta', turnId, text: delayMatch[2] ?? '' });
        finish(turnId, 'end_turn');
        return;
      }

      if (/^\s*ERROR(?:\s|$)/i.test(text)) {
        emit({ type: 'error', turnId, message: 'Harness scripted error', source: 'provider' });
        finish(turnId, 'error');
        return;
      }

        emit({ type: 'text.delta', turnId, text: `Harness reply: ${text}` });
        finish(turnId, 'end_turn');
      } catch (error) {
        emit({ type: 'error', turnId, message: error instanceof Error ? error.message : String(error), source: 'provider' });
        finish(turnId, 'error');
      }
    },
    cancel: async () => {
      replayPending = undefined;
      if (activeTurn !== undefined) finish(activeTurn, 'cancelled');
    },
    setModel: async () => undefined,
    setMode: async () => undefined,
    setPlanMode: async () => undefined,
    assertReadOnlyEnforced: async () => ({
      enforcement: readOnlySpecOf(ctx.meta.engine).enforcement,
      active: started && !disposed && ctx.meta.sidechat === true,
      toolMode: 'tools-disabled',
      ...(!started || disposed ? { detail: 'not-live' } : ctx.meta.sidechat ? {} : { detail: 'not a read-only sidechat' }),
    }),
    answerPermission: async (requestId, optionId) => {
      if (replayPending?.requestId === requestId) {
        emit({ type: 'permission.resolved', requestId, optionId });
        try {
          await drainReplay();
        } catch (error) {
          const currentTurn = activeTurn;
          if (currentTurn !== undefined) {
            emit({ type: 'error', turnId: currentTurn, message: error instanceof Error ? error.message : String(error), source: 'provider' });
            finish(currentTurn, 'error');
          }
        }
      }
    },
    dispose: async () => {
      replayPending = undefined;
      if (activeTurn !== undefined) finish(activeTurn, 'interrupted');
      disposed = true;
    },
  };
}
