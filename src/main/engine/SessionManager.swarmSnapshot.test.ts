import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';
import { SettingsStore } from '../config/settings';
import { DirectUsageRecorder } from '../usage/directUsage';
import { DshCatalogService } from './dsh/DshCatalog';
import { DshServerHost } from './dsh/DshServerHost';
import { KapServerHost } from './kimi/KapServerHost';
import { OpencodeEventHub } from './opencode/OpencodeEventHub';
import { OpencodeServerHost } from './opencode/OpencodeServerHost';
import { SessionManager } from './SessionManager';
import {
  isSwarmSnapshotTriggerEvent,
  SessionSwarmCoordinator,
} from './session/sessionSwarmCoordinator';
import { SessionPersistenceCoordinator } from './session/sessionPersistenceHelpers';
import type { LiveSession } from './session/sessionTypes';
import { antigravityAccountPool, disposeAntigravityAccountPool } from '../providers/antigravity/accountPool';

const electronState = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => electronState.dir } }));

const tempDirs: string[] = [];
const managers: SessionManager[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(os.tmpdir(), 'cs-swarm-coord-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  await disposeAntigravityAccountPool();
  for (const sm of managers.splice(0)) {
    await sm.flushMessageWrites().catch(() => undefined);
    await sm.disposeAll().catch(() => undefined);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

function makeMeta(over: Partial<SessionMeta> = {}): SessionMeta {
  return {
    id: 'sess-1',
    engine: 'antigravity',
    engineSessionId: '13f5a28c-8011-4d08-9854-27ecaa0cd39a',
    antigravityAccountSlot: 8,
    title: 'Swarm Session',
    cwd: '/tmp/work',
    chatMode: 'work',
    modelId: 'gemini-3.1-pro',
    permissionMode: 'default',
    planMode: false,
    status: 'running',
    createdAt: 1000,
    updatedAt: 2000,
    pinned: false,
    ...over,
  };
}

function writeSwarmFixtures(
  userDataDir: string,
  slot: number,
  engineSessionId: string,
  opts?: { workerId?: string; workerWakeMode?: string; posts?: Array<Record<string, unknown>> },
): string {
  const appData = join(
    userDataDir,
    'antigravity',
    'accounts',
    `slot-${String(slot)}`,
    'home',
    '.gemini',
    'antigravity-cli',
  );
  const swarmDir = join(appData, 'brain', engineSessionId, '.system_generated', 'swarm');
  mkdirSync(swarmDir, { recursive: true });
  writeFileSync(
    join(swarmDir, 'swarm.json'),
    JSON.stringify({ version: 1, backend: 'local', swarm_id: engineSessionId, created_at: '2026-11-18T01:36:39Z' }),
  );
  const workerId = opts?.workerId ?? 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  writeFileSync(
    join(swarmDir, 'members.json'),
    JSON.stringify({
      title: '统一魔法贴',
      members: {
        coordinator: {
          conversation_id: engineSessionId,
          role: 'coordinator',
          wake_mode: 'waiting',
          last_read_seq: 1,
        },
        'i18n-dict': {
          conversation_id: workerId,
          role: 'worker',
          model: 'gemini-3.1-pro',
          wake_mode: opts?.workerWakeMode ?? 'working',
          last_read_seq: 1,
        },
      },
    }),
  );
  const posts = opts?.posts ?? [
    { seq: 1, agent: 'coordinator', kind: 'brief', text: '@i18n-dict implement i18n', time: '2026-11-18T01:36:39Z' },
  ];
  writeFileSync(
    join(swarmDir, 'board.jsonl'),
    `${posts.map((p) => JSON.stringify(p)).join('\n')}\n`,
  );
  return appData;
}

describe('SessionSwarmCoordinator + swarm transcript containment', () => {
  it('identifies swarm trigger events without false positives on ordinary tools', () => {
    expect(isSwarmSnapshotTriggerEvent({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' })).toBe(true);
    expect(isSwarmSnapshotTriggerEvent({ type: 'background.status', change: 'started', alive: 1, pending: 0 })).toBe(true);
    expect(
      isSwarmSnapshotTriggerEvent({
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 't1',
        toolName: 'swarm',
        toolKind: 'task',
        title: 'i18n-dict',
        status: 'in_progress',
      }),
    ).toBe(true);
    expect(
      isSwarmSnapshotTriggerEvent({
        type: 'tool.upsert',
        turnId: 1,
        toolCallId: 't2',
        toolName: 'read_file',
        toolKind: 'read',
        title: 'src/index.ts',
        status: 'completed',
      }),
    ).toBe(false);
  });

  it('reads, deduplicates, force-refreshes, reconciles runtimeLive, and drops swarm snapshots', async () => {
    const userDataDir = makeTempDir();
    const meta = makeMeta();
    writeSwarmFixtures(userDataDir, 8, meta.engineSessionId!);

    const sessions = new Map<string, LiveSession>([
      [
        meta.id,
        {
          meta,
          adapter: {} as LiveSession['adapter'],
          runtimeGen: 1,
          adapterEpoch: 0,
          bgAlive: 0,
          bgPending: 0,
          adapterLastUsedAt: Date.now(),
        },
      ],
    ]);
    const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
    const coord = new SessionSwarmCoordinator({
      sessions,
      userDataDir,
      forward: (sessionId, event) => forwarded.push({ sessionId, event }),
    });

    const first = await coord.refresh(meta.id);
    expect(first?.status).toBe('ok');
    expect(first?.title).toBe('统一魔法贴');
    expect(first?.members.find((m) => m.name === 'i18n-dict')?.state).toBe('working');
    expect(forwarded).toHaveLength(1);
    expect(forwarded[0]?.event.type).toBe('swarm.snapshot');

    // Unchanged automatic refresh does not re-emit envelope
    await coord.refresh(meta.id);
    expect(forwarded).toHaveLength(1);

    // Force refresh re-emits even when disk content did not change
    await coord.refresh(meta.id, { force: true });
    expect(forwarded).toHaveLength(2);

    // When adapter exits / suspends, working state reconciles to stopped and emits change
    sessions.get(meta.id)!.adapter = undefined;
    sessions.get(meta.id)!.meta.status = 'closed';
    const stoppedSnap = await coord.refresh(meta.id);
    expect(stoppedSnap?.members.find((m) => m.name === 'i18n-dict')?.state).toBe('stopped');
    expect(forwarded).toHaveLength(3);

    const board = await coord.boardFor(meta.id);
    expect(board.ok).toBe(true);
    expect(board.posts).toHaveLength(1);

    coord.drop(meta.id);
    expect(coord.snapshotFor(meta.id)).toBeNull();

    // Undo resets cached snapshot and notifies subscribers with not-initialized
    await coord.refresh(meta.id);
    expect(coord.snapshotFor(meta.id)?.status).toBe('ok');
    coord.onUndo(meta.id);
    expect(coord.snapshotFor(meta.id)).toBeNull();
    expect(forwarded.at(-1)?.event).toMatchObject({
      type: 'swarm.snapshot',
      snapshot: { status: 'not-initialized' },
    });

    // In-flight coalescing (pendingRerun): a second refresh arriving while the first is reading
    // triggers a follow-up read so disk/runtime mutations during the first read are never lost.
    sessions.get(meta.id)!.adapter = {} as LiveSession['adapter'];
    sessions.get(meta.id)!.meta.status = 'running';
    const p1 = coord.refresh(meta.id);
    writeSwarmFixtures(userDataDir, 8, meta.engineSessionId!, {
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@i18n-dict implement i18n' },
        { seq: 2, agent: 'i18n-dict', text: '@coordinator [done] finished' },
      ],
    });
    const p2 = coord.refresh(meta.id, { force: true });
    const [, secondRes] = await Promise.all([p1, p2]);
    expect(secondRes?.headSeq).toBe(2);

    coord.clearAll();
    expect(coord.snapshotFor(meta.id)).toBeNull();
  });

  it('serves swarm member transcript only when conversationId belongs to session members.json', async () => {
    const userDataDir = makeTempDir();
    const meta = makeMeta({ cwd: '/tmp/work' });
    const workerId = '11111111-2222-4333-8444-555555555555';
    const strangerId = '99999999-8888-4777-8666-555555555555';
    const appData = writeSwarmFixtures(userDataDir, 8, meta.engineSessionId!, { workerId });

    for (const id of [workerId, strangerId]) {
      const logDir = join(appData, 'brain', id, '.system_generated', 'logs');
      mkdirSync(logDir, { recursive: true });
      writeFileSync(
        join(logDir, 'transcript_full.jsonl'),
        `${JSON.stringify({
          step_index: 1,
          source: 'MODEL',
          type: 'PLANNER_RESPONSE',
          thinking: 'analyzing dictionary keys',
          content: 'done updating keys',
        })}\n`,
      );
    }

    const sessions = new Map<string, LiveSession>([
      [
        meta.id,
        {
          meta,
          adapter: undefined,
          runtimeGen: 1,
          adapterEpoch: 0,
          bgAlive: 0,
          bgPending: 0,
          adapterLastUsedAt: Date.now(),
        },
      ],
    ]);
    const persistence = new SessionPersistenceCoordinator({
      sessions,
      messageStore: {
        append: vi.fn(),
        patch: vi.fn(() => false),
        flush: vi.fn(),
        snapshot: vi.fn(async () => undefined),
        remove: vi.fn(),
        replaceAll: vi.fn(),
        whenIdle: vi.fn(async () => undefined),
        flushAll: vi.fn(async () => undefined),
        isResident: () => true,
        revOf: () => 1,
        get: () => [],
      },
      settings: { get: () => ({ workspaces: [] }) },
      userDataDir,
      turnText: new Map(),
      turnFallback: new Map(),
      turnPlanDoc: new Map(),
      liveSnippets: new Map(),
      getTarget: () => undefined,
      persistMetas: vi.fn(),
      isScratchChatDir: () => false,
      onMessagesReplaced: vi.fn(),
      messagesFile: (id) => join(userDataDir, `${id}.json`),
      diskMtimeMs: () => 0,
      readHostSubagentTranscript: async () => ({ entries: [], unavailable: true }),
      readWorkflowAgentTranscript: async () => ({ entries: [], unavailable: true }),
      stripLegacyStaleCapabilities: () => false,
    });

    const allowed = await persistence.workflowAgentTranscript(meta.id, 'swarm-board', workerId);
    expect(allowed.unavailable).toBeFalsy();
    expect(allowed.taskPrompt).toBe('implement i18n');
    expect(allowed.entries.some((e) => e.kind === 'text' && e.text?.includes('done updating keys'))).toBe(true);

    const denied = await persistence.workflowAgentTranscript(meta.id, 'swarm-board', strangerId);
    expect(denied.unavailable).toBe(true);
    expect(denied.entries).toEqual([]);
  });

  it('triggers on turn.started and real Swarm titles, tracks hasActiveSwarm, and ignores stale in-flight refresh across onUndo', async () => {
    expect(isSwarmSnapshotTriggerEvent({ type: 'turn.started', turnId: 1 })).toBe(true);
    for (const title of ['Read swarm board #2+', 'Post to swarm board', 'Wait on swarm board', 'Stop swarm worker alpha']) {
      expect(
        isSwarmSnapshotTriggerEvent({
          type: 'tool.upsert',
          turnId: 1,
          toolCallId: 't-sw',
          toolKind: 'other',
          title,
          status: 'in_progress',
        }),
      ).toBe(true);
    }

    const userDataDir = makeTempDir();
    const meta = makeMeta();
    writeSwarmFixtures(userDataDir, 8, meta.engineSessionId!);
    const sessions = new Map<string, LiveSession>([
      [
        meta.id,
        {
          meta,
          adapter: {} as LiveSession['adapter'],
          runtimeGen: 1,
          adapterEpoch: 0,
          bgAlive: 0,
          bgPending: 0,
          adapterLastUsedAt: Date.now(),
        },
      ],
    ]);
    const forwarded: EngineEvent[] = [];
    const coord = new SessionSwarmCoordinator({
      sessions,
      userDataDir,
      forward: (_id, ev) => forwarded.push(ev),
    });

    // 在途 async refresh 尚未完成时执行 onUndo：不得把旧快照回灌或重推过期事件
    const pendingRefresh = coord.refresh(meta.id, { force: true });
    coord.onUndo(meta.id);
    await pendingRefresh;
    expect(coord.snapshotFor(meta.id)).toBeNull();
    expect(coord.hasActiveSwarm(meta.id)).toBe(false);
    expect(forwarded).toEqual([]);

    // 正常刷出 working 态后 hasActiveSwarm 为 true；全员完成且已读后变为 false
    await coord.refresh(meta.id);
    expect(coord.hasActiveSwarm(meta.id)).toBe(true);
    writeSwarmFixtures(userDataDir, 8, meta.engineSessionId!, {
      workerWakeMode: 'waiting',
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@i18n-dict implement i18n' },
        { seq: 2, agent: 'i18n-dict', text: '@coordinator [done] done' },
      ],
    });
    // coordinator last_read_seq 默认 1，先未读仍算 active；追平 last_read_seq 后不再 active
    await coord.refresh(meta.id);
    expect(coord.hasActiveSwarm(meta.id)).toBe(true);
  });

  it('wires SessionManager real instance end-to-end (refreshSwarmSnapshot / swarmSnapshotFor / swarmBoardFor / missing file prompt)', async () => {
    const dir = makeTempDir();
    electronState.dir = dir;
    const missingTranscriptWorker = '22222222-3333-4444-8555-666666666666';
    const engineSessionId = '13f5a28c-8011-4d08-9854-27ecaa0cd39a';
    const seededMeta = makeMeta({
      id: 'sess-real-1',
      cwd: dir,
      status: 'idle',
      engineSessionId,
      antigravityAccountSlot: 2,
    });
    writeFileSync(join(dir, 'sessions.json'), JSON.stringify([seededMeta]));
    const appData = writeSwarmFixtures(dir, 2, engineSessionId, { workerId: missingTranscriptWorker });
    writeFileSync(join(appData, 'antigravity-oauth-token'), '{}');
    antigravityAccountPool({ rootDir: join(dir, 'antigravity'), isolatedCredentialsSupported: true });

    const settings = new SettingsStore(dir);
    settings.set({ workspaceAutoTrust: true });
    const opencodeHost = new OpencodeServerHost();
    const opencodeHub = new OpencodeEventHub(opencodeHost);
    const kapHost = new KapServerHost({ adoptExternal: false });
    const dshHost = new DshServerHost({}, undefined);
    const dshCatalog = new DshCatalogService(dshHost);
    const directUsage = new DirectUsageRecorder(join(dir, 'usage-direct-ledger.json'));
    const sm = new SessionManager(settings, opencodeHost, opencodeHub, kapHost, dshHost, dshCatalog, directUsage);
    managers.push(sm);

    const snap = await sm.refreshSwarmSnapshot(seededMeta.id, { force: true });
    expect(snap?.status).toBe('ok');
    expect(sm.swarmSnapshotFor(seededMeta.id)?.title).toBe('统一魔法贴');
    const board = await sm.swarmBoardFor(seededMeta.id);
    expect(board.ok).toBe(true);
    expect(board.posts).toHaveLength(1);

    // 新建成员尚未写 transcript_full.jsonl（missing=true）时，仍保留来自 members/brief 的 taskPrompt
    const tx = await sm.workflowAgentTranscript(seededMeta.id, 'swarm-board', missingTranscriptWorker);
    expect(tx.missing).toBe(true);
    expect(tx.taskPrompt).toBe('implement i18n');
  });

  it('pendingRerun 保留 force=true、hasActiveSwarm 未读宽限期 60s 到期放行挂起、且成员转录严格按账号槽位隔离', async () => {
    const userDataDir = makeTempDir();
    const workerId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
    const engineSessionId = '23f5a28c-8011-4d08-9854-27ecaa0cd39b';

    // slot-2 没有该 worker 转录，slot-8 存在同 engineSessionId + 同 workerId 的伪造/邻槽转录
    writeSwarmFixtures(userDataDir, 2, engineSessionId, {
      workerId,
      workerWakeMode: 'waiting',
      posts: [
        { seq: 1, agent: 'coordinator', kind: 'brief', text: '@i18n-dict implement i18n' },
        { seq: 2, agent: 'i18n-dict', text: '@coordinator [done] finished' },
      ],
    });
    const wrongSlotAppData = writeSwarmFixtures(userDataDir, 8, engineSessionId, { workerId });
    const wrongLogDir = join(wrongSlotAppData, 'brain', workerId, '.system_generated', 'logs');
    mkdirSync(wrongLogDir, { recursive: true });
    writeFileSync(
      join(wrongLogDir, 'transcript_full.jsonl'),
      `${JSON.stringify({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', content: 'leaked slot-8 transcript' })}\n`,
    );

    const meta = makeMeta({
      id: 'sess-grace-slot',
      engineSessionId,
      antigravityAccountSlot: 2,
      status: 'idle',
    });
    const live: LiveSession = {
      meta,
      adapter: {} as LiveSession['adapter'],
      runtimeGen: 1,
      adapterEpoch: 0,
      bgAlive: 0,
      bgPending: 0,
      adapterLastUsedAt: Date.now() - 10_000,
    };
    const sessions = new Map<string, LiveSession>([[meta.id, live]]);
    const forwarded: Array<{ sessionId: string; event: EngineEvent }> = [];
    const coord = new SessionSwarmCoordinator({
      sessions,
      userDataDir,
      forward: (sessionId, event) => forwarded.push({ sessionId, event }),
    });

    // 首次读取：worker waiting + 未读 #2（headSeq=2 > last_read_seq=1）
    await coord.refresh(meta.id);
    expect(forwarded).toHaveLength(1);
    // 10s < 60s 宽限期内保持激活；超过 60s 后放行挂起
    expect(coord.hasActiveSwarm(meta.id)).toBe(true);
    live.adapterLastUsedAt = Date.now() - 61_000;
    expect(coord.hasActiveSwarm(meta.id)).toBe(false);

    // pendingRerun 合并：无变更的普通刷新与并发 force:true 刷新合并后，仍强制重新广播
    const pNormal = coord.refresh(meta.id);
    const pForce = coord.refresh(meta.id, { force: true });
    await Promise.all([pNormal, pForce]);
    expect(forwarded).toHaveLength(2);

    // 跨槽位转录隔离：slot-2 会话绝不Fallback 读取 slot-8 同 ID 成员的转录
    const persistence = new SessionPersistenceCoordinator({
      sessions,
      messageStore: {
        append: vi.fn(),
        patch: vi.fn(() => false),
        flush: vi.fn(),
        snapshot: vi.fn(async () => undefined),
        remove: vi.fn(),
        replaceAll: vi.fn(),
        whenIdle: vi.fn(async () => undefined),
        flushAll: vi.fn(async () => undefined),
        isResident: () => true,
        revOf: () => 1,
        get: () => [],
      },
      settings: { get: () => ({ workspaces: [] }) },
      userDataDir,
      turnText: new Map(),
      turnFallback: new Map(),
      turnPlanDoc: new Map(),
      liveSnippets: new Map(),
      getTarget: () => undefined,
      persistMetas: vi.fn(),
      isScratchChatDir: () => false,
      onMessagesReplaced: vi.fn(),
      messagesFile: (id) => join(userDataDir, `${id}.json`),
      diskMtimeMs: () => 0,
      readHostSubagentTranscript: async () => ({ entries: [], unavailable: true }),
      readWorkflowAgentTranscript: async () => ({ entries: [], unavailable: true }),
      stripLegacyStaleCapabilities: () => false,
    });
    const isolatedTx = await persistence.workflowAgentTranscript(meta.id, 'swarm-board', workerId);
    expect(isolatedTx.missing).toBe(true);
    expect(isolatedTx.entries).toEqual([]);
  });
});
