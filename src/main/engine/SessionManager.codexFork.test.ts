/**
 * SessionManager 侧惰性分叉接线回归（2026-10-07 真机事故的编排层锁）。
 *
 * 钉死四件事：
 *   ① 父进程只调 `forkSource()` 采集源，**绝不**执行 `fork()`（writer 归属事故根因）；
 *   ② 分支 meta 落 `forkPendingFromId` / `forkPendingLastTurnId`，且**不写 contextSeed**
 *      （原生分叉无需重放历史；写了就会双份灌）；
 *   ③ 两个待就标记**不进广播**（纯主进程与适配器之间的状态，渲染层不消费）；
 *   ④ 派生前置：源忙或历史被恢复 → 禁用原生分叉、改走种子并按需公告（仅普通 fork / 切引擎写忙源公告，
 *      sidechat 隐藏继承历史且依附源会话，不落忙源公告）；裸 starting/warmup 不算忙 → 可原生分叉且无公告。
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

import type { FacetedEngineAdapter } from './EngineAdapter';
import type { UnifiedMessage } from '@shared/types';
import { worktreeService } from '../worktree/WorktreeService';
import { projectMetasForBroadcast, SessionManager } from './SessionManager';
import {
  createTestLiveSession,
  createTestSessionManager,
  makeFakeEngineAdapter,
  makeTestSessionMeta,
  sessionManagerSeam,
} from '../../../test/helpers/engineCompatibility/adapterTestSeams';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-codex-fork-'));
  dirs.push(state.dir);
});

function makeSM(): SessionManager {
  const { sm } = createTestSessionManager(state.dir);
  return sm;
}

/** 注入父会话：已就绪的适配器（桩）—— fork 采集只走它的 forkSource。
 *  不传 adapter = 冷会话，用来证明忙时 fork 不会冷唤醒源引擎。 */
function injectParent(sm: SessionManager, adapter?: Partial<FacetedEngineAdapter>) {
  const seam = sessionManagerSeam(sm);
  const meta = makeTestSessionMeta('p1', 'codex', {
    title: '父',
    cwd: 'D:/x',
    chatMode: 'work',
    modelId: 'gpt-x',
    engineSessionId: 'thread-parent',
  });
  seam.sessions.set('p1', createTestLiveSession(meta, { adapter: adapter && makeFakeEngineAdapter(adapter) }));
  seam.messageStore.append('p1', { kind: 'user', id: 'u1', turnId: 1, text: '问', createdAt: 1 });
  seam.messageStore.append('p1', { kind: 'text', id: 'a1', turnId: 1, text: '答', streaming: false, createdAt: 1 });
  return seam;
}

const branchNotes = (sm: SessionManager, id: string): string[] =>
  sm
    .getMessages(id)
    .filter((m): m is Extract<UnifiedMessage, { kind: 'system' }> => m.kind === 'system')
    .map((m) => m.text);

describe('SessionManager.fork · codex 惰性分叉', () => {
  it('★ 父进程只采集源（forkSource），绝不执行 fork()', async () => {
    const sm = makeSM();
    const forkCalls: string[] = [];
    // 真实 CodexAdapter 只实现 forkSource（fork 已删）——桩必须同形，
    // 否则会走到 native 分支，测的就不是这条通路。
    const adapter: Partial<FacetedEngineAdapter> = {
      forkSource: async () => {
        forkCalls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    };
    injectParent(sm, adapter);
    const branch = await sm.fork('p1', { sidechat: true });
    expect(forkCalls).toEqual(['forkSource']);
    expect(branch.forkPendingFromId).toBe('thread-parent');
    expect(branch.forkPendingLastTurnId).toBe('turn-done');
    // 原生分叉无需重放历史：写了种子 = 双份灌 + 469KB 文本噪声（事故形态之一）。
    expect(branch.contextSeed).toBeUndefined();
    expect(branch.engineSessionId).toBeUndefined(); // 分支首启才拿到线程 id
    // 安静源不得写忙源公告。
    expect(branchNotes(sm, branch.id).some((t) => t.includes('切换时有任务执行'))).toBe(false);
  });

  it('★ 锚点缺失时只落源线程（全量分叉），不留 undefined 键', async () => {
    const sm = makeSM();
    injectParent(sm, {
      forkSource: async () => ({ threadId: 'thread-parent' }),
      dispose: async () => undefined,
    });
    const branch = await sm.fork('p1', { sidechat: true });
    expect(branch.forkPendingFromId).toBe('thread-parent');
    expect(branch.forkPendingLastTurnId).toBeUndefined();
    expect(branch.contextSeed).toBeUndefined();
  });

  it('★ 采集失败（forkSource 返回 null）→ 回落历史种子重放（分支仍可用）', async () => {
    const sm = makeSM();
    injectParent(sm, {
      forkSource: async () => null,
      dispose: async () => undefined,
    });
    const branch = await sm.fork('p1', { sidechat: true });
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy(); // 降级档必须带种子，否则分支是白纸
    expect(branch.engineSessionId).toBeUndefined();
  });

  it('★ 冷会话 ensureRuntime 在 fork 期间失败 → 自动降级走本地历史种子而不阻断创建分支', async () => {
    const sm = makeSM();
    const seam = injectParent(sm); // 无 adapter
    seam.sessions.get('p1')!.adapter = undefined;
    seam.setBuildAdapter(async () => {
      throw new Error('runtime failed to boot');
    });

    const branch = await sm.fork('p1', { sidechat: true });
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.engineSessionId).toBeUndefined();
    expect(branch.contextSeed).toContain('问');
    expect(branch.contextSeed).toContain('答');
  });
});

describe('SessionManager.fork · 源会话进行中', () => {
  it('★ 忙时源（普通 fork）：不调用 fork/forkSource，历史按崩溃语义收口、种子标「被中断」且写忙源公告', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    const parent = injectParent(sm, {
      fork: async () => {
        calls.push('fork');
        return { engineSessionId: 'native-thread' };
      },
      forkSource: async () => {
        calls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    });
    parent.sessions.get('p1')!.meta.status = 'running';
    parent.messageStore.append('p1', {
      kind: 'thinking', id: 'th1', turnId: 1, text: '思考到一半', streaming: true, createdAt: 2,
    });
    parent.messageStore.append('p1', {
      kind: 'tool_call', id: 'tc1', turnId: 1, toolCallId: 'call-1', title: '正在读文件',
      toolKind: 'read', status: 'in_progress', content: { text: '半截输出' }, createdAt: 3,
    });

    const branch = await sm.fork('p1');

    // 忙时不得为 fork 唤醒/驱动源引擎，原生分叉一律禁用。
    expect(calls).toEqual([]);
    expect(branch.sidechat).toBeUndefined();
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.engineSessionId).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branch.contextSeed).toContain('被中断');

    // 分支：已生成的正文/Thinking/工具内容保留，但进行中状态按崩溃重启语义收口。
    const messages = sm.getMessages(branch.id);
    expect(messages.some((m) => m.kind === 'text' && m.text === '答')).toBe(true);
    expect(messages.find((m) => m.kind === 'thinking')).toMatchObject({ text: '思考到一半', streaming: false });
    expect(messages.find((m) => m.kind === 'tool_call')).toMatchObject({
      status: 'canceled',
      content: { text: '半截输出' },
    });

    // 源消息不被派生改写，源回合仍可继续。
    const source = sm.getMessages('p1');
    expect(source.find((m) => m.kind === 'thinking')).toMatchObject({ streaming: true });
    expect(source.find((m) => m.kind === 'tool_call')).toMatchObject({ status: 'in_progress' });

    expect(branchNotes(sm, branch.id)).toContain(
      '源会话在切换时有任务执行：分支保留切换时的消息记录，未完成的步骤显示为已取消；后续进展请查看源会话。',
    );
  });

  it('★ 忙时源 + worktree（普通 fork）：公告说明保留切换时的消息和代码', async () => {
    const sm = makeSM();
    const parent = injectParent(sm, {
      forkSource: async () => {
        throw new Error('source is busy — forkSource must not be called');
      },
      dispose: async () => undefined,
    });
    parent.sessions.get('p1')!.meta.status = 'running';
    parent.sessions.get('p1')!.meta.worktree = { branch: 'cs/source', entries: [] };
    const forkFrom = vi.spyOn(worktreeService, 'forkFrom').mockResolvedValue({
      worktree: { branch: 'cs/branch', entries: [] },
      warnings: [],
      pathMap: [],
    });

    try {
      const branch = await sm.fork('p1');
      expect(forkFrom).toHaveBeenCalledTimes(1);
      expect(branch.worktree?.branch).toBe('cs/branch');
      const notes = branchNotes(sm, branch.id);
      expect(notes).toContain(
        '源会话在切换时有任务执行：分支保留切换时的消息记录和代码，未完成的步骤显示为已取消；后续进展请查看源会话。',
      );
      expect(branch.contextSeed).toBeTruthy();
    } finally {
      forkFrom.mockRestore();
    }
  });

  it('★ 忙时源且 adapter 未启动（普通 fork）：不为 fork 冷唤醒源引擎（adapter 仍 undefined）', async () => {
    const sm = makeSM();
    const parent = injectParent(sm); // 冷会话：没有 adapter
    parent.sessions.get('p1')!.meta.status = 'running';

    const branch = await sm.fork('p1');

    expect(parent.sessions.get('p1')!.adapter).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branchNotes(sm, branch.id).some((t) => t.includes('切换时有任务执行'))).toBe(true);
  });

  it('★ 运行中开 sidechat：不调用 fork/forkSource、历史按 handover 收口且不写忙源公告', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    const parent = injectParent(sm, {
      fork: async () => {
        calls.push('fork');
        return { engineSessionId: 'native-thread' };
      },
      forkSource: async () => {
        calls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    });
    parent.sessions.get('p1')!.meta.status = 'running';
    parent.messageStore.append('p1', {
      kind: 'thinking', id: 'th1', turnId: 1, text: '思考到一半', streaming: true, createdAt: 2,
    });
    parent.messageStore.append('p1', {
      kind: 'tool_call', id: 'tc1', turnId: 1, toolCallId: 'call-1', title: '正在读文件',
      toolKind: 'read', status: 'in_progress', content: { text: '半截输出' }, createdAt: 3,
    });

    const branch = await sm.fork('p1', { sidechat: true });

    expect(calls).toEqual([]);
    expect(branch.sidechat).toBe(true);
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.engineSessionId).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branch.contextSeed).toContain('被中断');

    const messages = sm.getMessages(branch.id);
    expect(messages.find((m) => m.kind === 'thinking')).toMatchObject({ text: '思考到一半', streaming: false });
    expect(messages.find((m) => m.kind === 'tool_call')).toMatchObject({
      status: 'canceled',
      content: { text: '半截输出' },
    });
    expect(sm.getMessages('p1').find((m) => m.kind === 'tool_call')).toMatchObject({ status: 'in_progress' });

    // sidechat 隐藏 forkSeedCount 之前历史，不得在顶部追加「源会话在切换时有任务执行」公告。
    expect(branchNotes(sm, branch.id)).toEqual([]);
    expect(messages.length).toBe(branch.forkSeedCount);
  });

  it('★ 运行中开 sidechat + worktree：同样不写忙源公告', async () => {
    const sm = makeSM();
    const parent = injectParent(sm, {
      forkSource: async () => {
        throw new Error('source is busy — forkSource must not be called');
      },
      dispose: async () => undefined,
    });
    parent.sessions.get('p1')!.meta.status = 'running';
    parent.sessions.get('p1')!.meta.worktree = { branch: 'cs/source', entries: [] };
    const forkFrom = vi.spyOn(worktreeService, 'forkFrom').mockResolvedValue({
      worktree: { branch: 'cs/branch', entries: [] },
      warnings: [],
      pathMap: [],
    });

    try {
      const branch = await sm.fork('p1', { sidechat: true });
      expect(forkFrom).toHaveBeenCalledTimes(1);
      expect(branch.worktree?.branch).toBe('cs/branch');
      expect(branch.contextSeed).toBeTruthy();
      expect(branchNotes(sm, branch.id)).toEqual([]);
      expect(sm.getMessages(branch.id).length).toBe(branch.forkSeedCount);
    } finally {
      forkFrom.mockRestore();
    }
  });

  it('★ 运行中开 sidechat 且 adapter 未启动：不冷唤醒源引擎且不写忙源公告', async () => {
    const sm = makeSM();
    const parent = injectParent(sm);
    parent.sessions.get('p1')!.meta.status = 'running';

    const branch = await sm.fork('p1', { sidechat: true });

    expect(parent.sessions.get('p1')!.adapter).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branchNotes(sm, branch.id)).toEqual([]);
    expect(sm.getMessages(branch.id).length).toBe(branch.forkSeedCount);
  });
});

describe('SessionManager.fork · 派生前置判据', () => {
  it('★ idle + 残留 in_progress：历史已恢复 → 禁用原生分叉走种子，且不写忙源公告', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    const parent = injectParent(sm, {
      forkSource: async () => {
        calls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    });
    parent.messageStore.append('p1', {
      kind: 'tool_call', id: 'tc-residual', turnId: 1, toolCallId: 'call-residual', title: '残留工具',
      toolKind: 'read', status: 'in_progress', createdAt: 4,
    });

    const branch = await sm.fork('p1', { sidechat: true });

    // 源 meta 安静，但 UI 历史需要恢复 → 原生分叉会拿到未收口的引擎历史，必须走种子。
    expect(calls).toEqual([]);
    expect(branch.forkPendingFromId).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branch.contextSeed).toContain('被中断');
    // 恢复 ≠ 忙源：不得谎报「切换时有任务执行」。
    expect(branchNotes(sm, branch.id).some((t) => t.includes('切换时有任务执行'))).toBe(false);
  });

  it('★ 裸 starting（warmup）不算忙：可原生分叉且无忙源公告', async () => {
    const sm = makeSM();
    const calls: string[] = [];
    const parent = injectParent(sm, {
      forkSource: async () => {
        calls.push('forkSource');
        return { threadId: 'thread-parent', lastTurnId: 'turn-done' };
      },
      dispose: async () => undefined,
    });
    parent.sessions.get('p1')!.meta.status = 'starting';

    const branch = await sm.fork('p1', { sidechat: true });

    expect(calls).toEqual(['forkSource']);
    expect(branch.forkPendingFromId).toBe('thread-parent');
    expect(branchNotes(sm, branch.id).some((t) => t.includes('切换时有任务执行'))).toBe(false);
  });

  it('★ 正常 end_turn 后的跨回合后台卡：分支 canceled，源保持 in_progress', async () => {
    const sm = makeSM();
    const parent = injectParent(sm, {
      forkSource: async () => {
        throw new Error('history recovered — native fork must not be used');
      },
      dispose: async () => undefined,
    });
    parent.messageStore.append('p1', {
      kind: 'tool_call', id: 'tc-bg', turnId: 1, toolCallId: 'call-bg', title: '后台任务',
      toolKind: 'task', status: 'in_progress', content: { text: '后台仍在跑', background: true }, createdAt: 4,
    });
    parent.messageStore.append('p1', {
      kind: 'turn_end', id: 'te-1', turnId: 1, stopReason: 'end_turn', createdAt: 5,
    });

    const branch = await sm.fork('p1', { sidechat: true });

    // handover：分支没有 adapter/执行所有权，正常 end_turn 的 in_progress 卡也必须收口。
    const branchCard = sm.getMessages(branch.id).find((m) => m.kind === 'tool_call');
    if (branchCard?.kind !== 'tool_call') throw new Error('unreachable');
    expect(branchCard.status).toBe('canceled');
    expect(branchCard.content?.background).toBe(true);
    expect(branchCard.content?.bgFallbackSettled).toBeUndefined();
    expect(branch.contextSeed).toBeTruthy();
    expect(branch.contextSeed).toContain('被中断');
    // 源会话仍持有执行所有权：原卡保持 in_progress（冷加载 restart 语义不变）。
    const sourceCard = sm.getMessages('p1').find((m) => m.kind === 'tool_call');
    expect(sourceCard).toMatchObject({ status: 'in_progress' });
    expect(branchNotes(sm, branch.id).some((t) => t.includes('切换时有任务执行'))).toBe(false);
  });
});

describe('projectMetasForBroadcast · 惰性分叉标记不外泄', () => {
  it('★ forkPendingFromId / forkPendingLastTurnId 不进广播（落盘保留）', () => {
    const meta = makeTestSessionMeta('b1', 'codex', {
      title: '分支',
      cwd: 'D:/x',
      chatMode: 'work',
      modelId: 'gpt-x',
      status: 'closed',
      forkPendingFromId: 'thread-parent',
      forkPendingLastTurnId: 'turn-done',
    });
    const projected = projectMetasForBroadcast([meta])[0]!;
    expect(projected.forkPendingFromId).toBeUndefined();
    expect(projected.forkPendingLastTurnId).toBeUndefined();
    // 原对象不被改写（落盘那份必须保留标记，重启后仍要分叉）。
    expect(meta.forkPendingFromId).toBe('thread-parent');
  });
});
