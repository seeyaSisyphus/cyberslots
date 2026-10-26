/**
 * 塔快照重读的**推送去重**语义回归（`SessionManager.refreshTowerSnapshot`）。
 *
 * 现场：手机端塔行条底栏加了「手动刷新」按钮。主进程只在**实质变化**时推
 * `tower.snapshot`（`readAt` 刻意不进比较，否则每次重读都弹一帧），而远端
 * 没有「IPC 返回值就地回写」那种本地通道 —— 不 force 就等于「用户点了刷新，
 * 主进程读过了，但谁也没收到新 readAt」，年龄不动、看板不响（假死）。
 *
 * 钉住三条：
 *  ① 内容无变化 + 不 force → **不推**（自动触发点的降噪语义不得被顺手破坏）；
 *  ② 内容无变化 + force → **推**（手动刷新必须让消费端拿到新 readAt）；
 *  ③ 内容有变化 → 推（不依赖 force，自动触发点照常工作）。
 *
 * 可失败性自检（契约 203）：把 `.then` 里的 `force ||` 删掉 → ② 必红；
 * 把 `towerSnapshotForce.add` 挪到单飞判断之后 → ④（在途合并）必红；
 * 把整个 `if` 改成恒推 → ① 必红。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineEvent, SessionMeta } from '@shared/types';

import { SessionManager } from './SessionManager';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  for (const sm of managers.splice(0)) await sm.flushMessageWrites().catch(() => undefined);
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-tower-snap-'));
  dirs.push(state.dir);
});

const ENGINE_SESSION_ID = 'session_engine';

function makeRepo(): string {
  const root = mkdtempSync(join(tmpdir(), 'sm-tower-repo-'));
  dirs.push(root);
  mkdirSync(join(root, '.tower', 'comms', 'inbox'), { recursive: true });
  mkdirSync(join(root, '.tower', 'comms', 'reviews'), { recursive: true });
  mkdirSync(join(root, '.tower', 'comms', 'findings'), { recursive: true });
  return root;
}

function writeState(root: string, missions: unknown[]): void {
  writeFileSync(
    join(root, '.tower', 'comms', 'state.json'),
    JSON.stringify(
      {
        version: 1,
        base: 'main',
        mode: 'branch',
        createdAt: '2026-10-20T00:00:00.000Z',
        // 归属校验拿**引擎会话 id**（不是应用会话 id）
        sessionId: ENGINE_SESSION_ID,
        roster: { agents: [] },
        missions,
      },
      null,
      2,
    ),
    'utf8',
  );
}

function mission(id: string, status: string): unknown {
  return { id, title: id, kind: 'build', status, branch: `b-${id}`, worktree: `wt-${id}`, deps: [], tasks: [] };
}

interface SmInternals {
  sessions: Map<string, { meta: SessionMeta; adapter: unknown; adapterLastUsedAt: number; bgAlive: number; bgPending: number }>;
  forward: (sessionId: string, event: EngineEvent) => void;
}

function internals(sm: SessionManager): SmInternals {
  return sm as unknown as SmInternals;
}

/** 造一个「已驻留、cwd 指向塔仓库」的会话 + 捕获 forward 帧。 */
function setup(cwd: string): { sm: SessionManager; frames: EngineEvent[]; forwardEvent: (event: EngineEvent) => void } {
  const sm = new SessionManager(
    { get: () => ({ cnyRate: 7.2, workspaces: [], errorRetry: { enabled: false }, notifications: { taskComplete: false, error: false } }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  const meta = {
    id: 'app-session',
    engine: 'kimi',
    engineSessionId: ENGINE_SESSION_ID,
    title: 'app-session',
    cwd,
    chatMode: 'chat',
    modelId: 'kimi-k2',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as unknown as SessionMeta;
  internals(sm).sessions.set(meta.id, {
    meta,
    adapter: undefined,
    adapterLastUsedAt: 0,
    bgAlive: 0,
    bgPending: 0,
  });
  const frames: EngineEvent[] = [];
  const forward = internals(sm).forward;
  internals(sm).forward = (_id, event) => {
    frames.push(event);
  };
  return { sm, frames, forwardEvent: (event) => forward.call(sm, 'app-session', event) };
}

/** 只数 `tower.snapshot` 帧（其它事件与本用例无关）。 */
function snapFrames(frames: EngineEvent[]): Array<{ type: string; snapshot?: { readAt: number } }> {
  return frames.filter((f) => f.type === 'tower.snapshot') as never;
}

describe('SessionManager · 塔快照重读的推送去重', () => {
  it('① 内容无变化 + 不 force → 不推（自动触发点的降噪语义）', async () => {
    const repo = makeRepo();
    writeState(repo, [mission('M1', 'active')]);
    const { sm, frames } = setup(repo);

    await sm.refreshTowerSnapshot('app-session');
    expect(snapFrames(frames)).toHaveLength(1); // 首次读（无 prev）必然推

    frames.length = 0;
    await sm.refreshTowerSnapshot('app-session');
    expect(snapFrames(frames)).toHaveLength(0);
  });

  it('② 内容无变化 + force → 推（手动刷新必须让消费端拿到新 readAt）', async () => {
    const repo = makeRepo();
    writeState(repo, [mission('M1', 'active')]);
    const { sm, frames } = setup(repo);
    await sm.refreshTowerSnapshot('app-session');

    frames.length = 0;
    const before = sm.towerSnapshotFor('app-session')!.readAt;
    await sm.refreshTowerSnapshot('app-session', { force: true });

    const pushed = snapFrames(frames);
    expect(pushed, 'force 必须推帧，否则远端年龄不动（「点了没反应」）').toHaveLength(1);
    expect(pushed[0]!.snapshot!.readAt).toBeGreaterThanOrEqual(before);
  });

  it('③ 内容有变化 → 不靠 force 也推（自动触发点照常工作）', async () => {
    const repo = makeRepo();
    writeState(repo, [mission('M1', 'active')]);
    const { sm, frames } = setup(repo);
    await sm.refreshTowerSnapshot('app-session');

    frames.length = 0;
    writeState(repo, [mission('M1', 'merged')]);
    await sm.refreshTowerSnapshot('app-session');

    const pushed = snapFrames(frames);
    expect(pushed).toHaveLength(1);
    expect(sm.towerSnapshotFor('app-session')!.missions[0]!.status).toBe('merged');
  });

  it('③b TowerSpawn 后台派发回执帧到达后立即重读并推送 active', async () => {
    const repo = makeRepo();
    writeState(repo, [mission('M2', 'planned')]);
    const { sm, frames, forwardEvent } = setup(repo);
    await sm.refreshTowerSnapshot('app-session');
    frames.length = 0;

    writeState(repo, [mission('M2', 'active')]);
    forwardEvent({
      type: 'tool.upsert',
      turnId: 0,
      toolCallId: 'tc-tower-spawn',
      toolName: 'TowerSpawn',
      status: 'completed',
      content: { receipt: true },
    });

    await vi.waitFor(() => {
      expect(sm.towerSnapshotFor('app-session')!.missions[0]!.status).toBe('active');
      expect(snapFrames(frames)).toHaveLength(1);
    });
  });

  it('④ 在途期间到达的手动刷新不被单飞吞掉（仍推帧）', async () => {
    const repo = makeRepo();
    writeState(repo, [mission('M1', 'active')]);
    const { sm, frames } = setup(repo);
    await sm.refreshTowerSnapshot('app-session');

    frames.length = 0;
    // 同时发起：一个自动重读 + 一个手动刷新。单飞会把它们合并成一次读盘，
    // 但「必须推帧」的意图不能被合并丢掉。
    const auto = sm.refreshTowerSnapshot('app-session');
    const manual = sm.refreshTowerSnapshot('app-session', { force: true });
    await Promise.all([auto, manual]);

    expect(snapFrames(frames), '手动刷新登记必须早于单飞判断').toHaveLength(1);
  });
});
