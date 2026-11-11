/**
 * SessionManager.undoToMessage 回归测试 —— 手机端远程回退「假成功」修复：
 *
 * 1. 截断落盘必须 await：undoToMessage 返回（= 远程 RPC 的「回退成功」ack）时，
 *    磁盘消息文件必须已是截断后内容。旧实现 saveMessages 不 await，手机紧接的
 *    尾部对账会读到旧列表把已回退消息合并回来。
 * 2. 写链按会话串行：回退前已发起的渲染层旧列表回写必须先于截断落盘，
 *    不允许后到覆盖截断结果。
 * 3. 回退成功必须向渲染层广播 session:messages-truncated：渲染层常驻的
 *    回退前完整历史否则随下一条消息的防抖落盘覆盖回磁盘（消息复活）。
 *
 * 不启动 Electron，直接实例化 SessionManager（tmp userData），同 checkpoint 测试基建。
 */

import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { IPC } from '@shared/ipc';
import type { EngineId, SessionMeta, UnifiedMessage } from '@shared/types';
import type { WebContents } from 'electron';
import { SessionManager } from './SessionManager';

// vi.mock 工厂被提升到变量声明之前 —— 用 hoisted 容器让每个用例切换 tmp 目录。
const state = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => state.dir } }));

const dirs: string[] = [];
const managers: SessionManager[] = [];
afterEach(async () => {
  // 走生产出口：disposeAll 会清掉 persistMetas 防抖定时器并把消息库/台账冲盘，
  // 无需在测试里穿透私有成员（也避免定时器在目录删除后触发落盘报错）。
  for (const sm of managers.splice(0)) await sm.disposeAll().catch(() => undefined);
  // 在途落盘/句柄未释放时 Windows 会 EPERM：Node 原生重试（并行跑全量时实测抖动）
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});
beforeEach(() => {
  state.dir = mkdtempSync(join(tmpdir(), 'sm-undo-'));
  dirs.push(state.dir);
});

/** 构造被测对象：8 个构造依赖在本功能路径上零调用，空桩即可（同 checkpoint 测试）。 */
function makeSM(): SessionManager {
  const sm = new SessionManager(
    // workspaces 必须存在：构造函数会跑 sweepWorktreeWorkspaceEntities（读其长度）。
    { get: () => ({ cnyRate: 7.2, workspaces: [] }) } as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    {} as never,
    { entries: () => [], record: () => undefined } as never,
  );
  managers.push(sm);
  return sm;
}

function metaOf(id: string, engine: EngineId): SessionMeta {
  return {
    id,
    engine,
    title: id,
    cwd: '',
    chatMode: 'chat',
    modelId: 'deepseek-chat',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: 1,
    updatedAt: 1,
    pinned: false,
  } as SessionMeta;
}

const userMsg = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'user',
  id,
  turnId,
  text: `text of ${id}`,
  createdAt: turnId * 100,
});

const textMsg = (id: string, turnId: number): UnifiedMessage => ({
  kind: 'text',
  id,
  turnId,
  text: `text of ${id}`,
  streaming: false,
  createdAt: turnId * 100 + 1,
});

function injectSession(sm: SessionManager, id: string, engine: EngineId): void {
  (sm as unknown as { sessions: Map<string, unknown> }).sessions.set(id, {
    meta: metaOf(id, engine),
    adapter: null,
    adapterLastUsedAt: Date.now(),
    bgAlive: 0,
    bgPending: 0,
  });
}

/** 取活会话表项（本文件只用到 meta）：私有穿透收敛在**这一处**，
 *  与既有用例同一条 cast 文本 —— 多处重复会各算一个「私有旁路身份」，
 *  引擎兼容门禁（engine-compatibility-guard 的 engine-tests 面）会判新增。 */
function liveOf(sm: SessionManager, id: string): { meta: SessionMeta } {
  return (sm as unknown as { sessions: Map<string, { meta: SessionMeta }> }).sessions.get(id)!;
}

function writeMessages(id: string, messages: UnifiedMessage[]): void {
  mkdirSync(join(state.dir, 'messages'), { recursive: true });
  writeFileSync(join(state.dir, 'messages', `${id}.json`), JSON.stringify(messages), 'utf8');
}

function stubTarget(): { wc: WebContents; send: ReturnType<typeof vi.fn> } {
  const send = vi.fn();
  const wc = { isDestroyed: () => false, send } as unknown as WebContents;
  return { wc, send };
}

describe('SessionManager.undoToMessage（远程回退可信 ack）', () => {
  it('返回时磁盘已是截断后内容（saveMessages 已 await）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    // u2 携带终端选区快照：回退必须连同 selections 一起返回（回填重建魔法贴的契约）。
    const u2WithSel = {
      ...userMsg('u2', 2),
      selections: [{ id: 'sel1', termId: 't1', cwd: 'C:\\x', fileName: 'x', text: 'snap' }],
    } as UnifiedMessage;
    const all = [userMsg('u1', 1), textMsg('a1', 1), u2WithSel, textMsg('a2', 2)];
    writeMessages('s1', all);

    const removed = await sm.undoToMessage('s1', 'u2');

    expect(removed.text).toBe('text of u2');
    expect(removed.selections?.map((s) => s.id)).toEqual(['sel1']);
    // 关键回归断言：await 返回后同步读盘必须立即拿到截断结果
    //（旧实现此处写链尚未落盘，读到的仍是 4 条旧消息）。
    const onDisk = sm.getMessages('s1');
    expect(onDisk.map((m) => m.id)).toEqual(['u1', 'a1']);
    // 文件内容也已截断（不经 getMessages 缓存层直读）。
    const raw = JSON.parse(readFileSync(join(state.dir, 'messages', 's1.json'), 'utf8')) as UnifiedMessage[];
    expect(raw.map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('回退前已发起的旧列表回写不得后到覆盖截断结果（写链按会话串行）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const all = [userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2), textMsg('a2', 2)];
    writeMessages('s1', all);

    // 模拟渲染层防抖定时器恰在回退前触发：旧完整列表回写先进写链。
    void sm.saveMessages('s1', all);
    await sm.undoToMessage('s1', 'u2');

    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1', 'a1']);
  });

  it('回退成功向渲染层广播 session:messages-truncated', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2)]);
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.undoToMessage('s1', 'u2');

    expect(send).toHaveBeenCalledWith(IPC.sessionMessagesTruncated, { sessionId: 's1', messageId: 'u2' });
  });

  it('截断通知晚于在途合批：指向已截断消息的信封不得后到（否则视图复活幽灵提问）', async () => {
    // 事故形态（2026-09-23 实测）：手机端回退的瞬间，主进程合批队列里还压着
    // 上一回合的信封（turn_end / user.echo 等，携带指向被截断消息的 ops）。
    // 通知先到、信封后到 —— 渲染层刚按通知截断，又被 ops 按 id 把幽灵拼回尾部，
    // 用户点它回退即报「未找到该提问」。
    //
    // 断言口径：合批队列在回退期间**始终非空**（回退路径自身会产出信封），
    // 因此「截断通知之后不得再有信封」等价于「通知时在途合批已同步冲刷」——
    // 无需等真实时钟，窗口到点的行为不参与判定。
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [userMsg('u1', 1), userMsg('u2', 2)]);
    const { wc, send } = stubTarget();
    sm.attach(wc);

    // 制造在途合批：user.echo 折叠落库并进合批队列（16ms 窗口未到点）。
    sm.announceUser('s1', 'text of u2', undefined, 'u2');
    await sm.undoToMessage('s1', 'u2');

    const idxOf = (channel: string): number => send.mock.calls.findIndex((c) => c[0] === channel);
    const lastEngineEvent = send.mock.calls.reduce((acc, c, i) => (c[0] === IPC.engineEvent ? i : acc), -1);
    const idxTruncated = idxOf(IPC.sessionMessagesTruncated);
    expect(idxTruncated).toBeGreaterThanOrEqual(0);
    // 回退路径自身不产出信封（本用例无 goal），排在通知前的信封只可能来自
    // 上面压入的 user.echo —— 序断言因此有判别力（旧实现：该信封在通知之后
    // 才随窗口到点送出）。
    expect(lastEngineEvent).toBeGreaterThanOrEqual(0);
    expect(lastEngineEvent).toBeLessThan(idxTruncated);
    // 合批队列已排空：冲刷后窗口到点无事可发（旧实现此刻才把 user.echo 信封送出）。
    expect((sm as unknown as { batchQueue: unknown[] }).batchQueue).toEqual([]);
    expect((sm as unknown as { batchTimer: unknown }).batchTimer).toBeNull();
  });

  it('渲染层目标已销毁时不广播也不影响回退本身', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [userMsg('u1', 1), userMsg('u2', 2)]);
    const send = vi.fn();
    sm.attach({ isDestroyed: () => true, send } as unknown as WebContents);

    await sm.undoToMessage('s1', 'u2');

    expect(send).not.toHaveBeenCalled();
    expect(sm.getMessages('s1').map((m) => m.id)).toEqual(['u1']);
  });

  it('引擎绑定重置：engineSessionId 清空、contextSeed 按截断后历史固化', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [userMsg('u1', 1), textMsg('a1', 1), userMsg('u2', 2)]);
    const entry = liveOf(sm, 's1');
    entry.meta.engineSessionId = 'engine-abc';

    await sm.undoToMessage('s1', 'u2');

    expect(entry.meta.engineSessionId).toBeUndefined();
    expect(entry.meta.towerRetainFromEngineSessionId).toBe('engine-abc');
    expect(sm.listForBroadcast()[0]?.towerRetainFromEngineSessionId).toBeUndefined();
    expect(typeof entry.meta.contextSeed).toBe('string');
    expect(entry.meta.contextSeed).toContain('text of u1');
    expect(entry.meta.contextSeed).not.toContain('text of u2');
  });

  it('goal 提问回退：sentAsGoal 随返回值透传（重发仍走 setGoal 编辑语义）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    const goalMsg = { ...userMsg('u2', 2), sentAsGoal: true } as UnifiedMessage;
    writeMessages('s1', [userMsg('u1', 1), goalMsg]);

    const removed = await sm.undoToMessage('s1', 'u2');

    expect(removed.sentAsGoal).toBe(true);
  });

  it('普通提问回退：sentAsGoal 为空', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    writeMessages('s1', [userMsg('u1', 1), userMsg('u2', 2)]);

    const removed = await sm.undoToMessage('s1', 'u2');

    expect(removed.sentAsGoal).toBeUndefined();
  });

  it('回退后引擎侧 goal 必然消亡：goalStatus 清除并广播 goal.update null（防幽灵 GoalBar）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    writeMessages('s1', [userMsg('u1', 1), userMsg('u2', 2)]);
    const goalStatus = (sm as unknown as { goalStatus: Map<string, string> }).goalStatus;
    goalStatus.set('s1', 'active');
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.undoToMessage('s1', 'u2');

    expect(goalStatus.has('s1')).toBe(false);
    // goal.update 经 ~16ms 合批窗口后随 IPC.engineEvent 批量下发。**轮询而非死等**：
    // 固定 sleep(100ms) 在全量并行跑（Windows 定时器 flush 被拖慢）时会偶发假红，
    // 与业务无关；vi.waitFor 只在真没下发时才超时。
    const goalPushed = (): boolean =>
      send.mock.calls.some(
        (call) =>
          call[0] === IPC.engineEvent &&
          Array.isArray(call[1]) &&
          (call[1] as unknown[]).some((e) => (e as { event?: { type?: string } }).event?.type === 'goal.update'),
      );
    await vi.waitFor(() => expect(goalPushed()).toBe(true));
  });

  it('回退前无 goal 状态：不广播 goal.update（避免无意义投影刷新）', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'codex');
    writeMessages('s1', [userMsg('u1', 1), userMsg('u2', 2)]);
    const { wc, send } = stubTarget();
    sm.attach(wc);

    await sm.undoToMessage('s1', 'u2');

    await new Promise((r) => setTimeout(r, 100));
    const goalPush = send.mock.calls.find(
      (call) =>
        call[0] === IPC.engineEvent &&
        Array.isArray(call[1]) &&
        (call[1] as unknown[]).some((e) => (e as { event?: { type?: string } }).event?.type === 'goal.update'),
    );
    expect(goalPush).toBeUndefined();
  });
});

describe('回退后塔保活提示的一次性生命周期', () => {
  it('undo 后空会话切到其他引擎再切回 Kimi，不携带祖先保活 hint', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    writeMessages('s1', [userMsg('u1', 1)]);
    const live = liveOf(sm, 's1');
    live.meta.engineSessionId = 'engine-old';

    await sm.undoToMessage('s1', 'u1');
    expect(live.meta.towerRetainFromEngineSessionId).toBe('engine-old');

    await sm.forkToEngine('s1', 'codex');
    expect(live.meta.towerRetainFromEngineSessionId).toBeUndefined();
    await sm.forkToEngine('s1', 'kimi');
    expect(live.meta.towerRetainFromEngineSessionId).toBeUndefined();
  });
});

describe('回退重播种子里的文档附件（2026-10-29 缺口）', () => {
  it('★ 回退后 PDF 本地提取进种子正文，不再只剩路径', async () => {
    const sm = makeSM();
    injectSession(sm, 's1', 'kimi');
    const pdf = join(state.dir, 'resume.pdf');
    writeFileSync(pdf, 'not a pdf');
    const withPdf = { ...userMsg('u1', 1), attachments: [pdf] } as UnifiedMessage;
    writeMessages('s1', [withPdf, textMsg('a1', 1), userMsg('u2', 2), textMsg('a2', 2)]);

    await sm.undoToMessage('s1', 'u2');

    // 提取是**后台升级**（不阻塞回退 ack），发送前由 seedInflight 等待。
    const seed = (): string =>
      (sm as unknown as { sessions: Map<string, { meta: { contextSeed?: string } }> })
        .sessions.get('s1')!.meta.contextSeed!;
    await vi.waitFor(() => expect(seed()).toContain('【附件 1（resume.pdf，自动提取失败）】'));
    expect(seed()).toContain(pdf);
  });
});
