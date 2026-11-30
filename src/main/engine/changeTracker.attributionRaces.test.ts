/**
 * R4 回归与负例集（独立可控代次）：
 *   1. P1-1：`turn.ended` 早于 `onTurnStart` 快照返回（含跨回合 FIFO、失败 start 不偷占新回合、writeIntents 不被新回合误清）
 *   2. P1-2：普通回合中 `rebindRoot` 等待窗与 `onTurnStart` 等待 `rebindRoot` 窗内的 E2/E3/回执/跨会话 intent 保真 + discard 防僵尸 pending
 *   3. P1-3：`confirmedCreated` 删除-重建 ABA 漏洞防御（无巡检窗下普通 revert / force revert / undoRevert / race 回退一律不误删外部文件，且合法新建仍可正常回退/反悔恢复）
 *   4. P2-5：旧 `confirmedCreated` 未巡检 + 新回合 `in_progress` 重建未落盘时 `list()` 不提前误清，仅通用 `noteToolTerminal('completed')` 也能补采签名并放行同回合取消忽略
 *   5. P2-6：`created:true` 回执路径或 `toolCallId` 不匹配不得授予新建豁免；多工具共编 `confirmedCreatedOwners` 正反向失败回收
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-ct-r4-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));

import { ChangeTracker } from './changeTracker';
import { ANON_OWNER_KEY, ownerKeyOfToolId } from './changeTrackerSemantic';
import type { InFlightTurnStart, PendingTurn, SessionState, WriteIntent } from './changeTrackerTypes';
import { trackToolUpsertAttribution } from './fileMutationRisk';

type TrackerInternals = {
  shadow: {
    snapshot: (root: string, ctx?: unknown) => Promise<string | null>;
    diffNamesChecked: (root: string, before: string, after: string, ctx?: unknown) => Promise<{ ok: boolean; files: string[] }>;
    diffStatChecked: (root: string, hash: string, paths?: readonly string[], ctx?: unknown) => Promise<{ ok: boolean; changes: Map<string, unknown> }>;
    merge3: (current: string, base: string, other: string) => Promise<{ content: string; conflicts: number }>;
    git: (gitdir: string, root: string, args: string[]) => Promise<{ code: number; stdout: string; stderr: string; timedOut: boolean }>;
    gitBuffer: (gitdir: string, root: string, args: string[]) => Promise<{ code: number; stdout: Buffer; stderr: string }>;
  };
  sessions: Map<string, SessionState>;
  pendingTurns: Map<string, PendingTurn>;
  closedPendings: Map<string, PendingTurn[]>;
  scanningPendings: Map<string, PendingTurn[]>;
  inFlightTurnStarts: Map<string, InFlightTurnStart>;
  closedInFlightStarts: Map<string, InFlightTurnStart[]>;
  writeIntents: Map<string, WriteIntent>;
};

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('ChangeTracker R4 attribution races & confirmedCreated ABA', () => {
  beforeAll(() => {
    mkdirSync(userData, { recursive: true });
  });

  afterAll(() => {
    rmSync(userData, { recursive: true, force: true });
  });

  it('P1-1：turn.ended 早于 onTurnStart 快照时仍完整闭合与扫描，不丢 E2/E3 且不留僵尸 pending', async () => {
    const root = join(userData, 'p1-1-early-end');
    mkdirSync(root, { recursive: true });
    const e2File = join(root, 'e2.txt');
    const e3File = join(root, 'e3.txt');
    writeFileSync(e2File, 'base-e2\n');
    writeFileSync(e3File, 'base-e3\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    // 预先拍下回合前状态（e2File/e3File 仍为 base），模拟 onTurnStart 拍完起始树后因慢 I/O 延迟返回
    const preTurn1Hash = await origSnap(root);
    expect(preTurn1Hash).toBeTruthy();
    const gate1 = deferred();
    const spy1 = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await gate1.promise;
      return preTurn1Hash;
    });

    const sid = 'early-end-s1';
    const startP1 = tracker.onTurnStart(sid, root);
    await vi.waitFor(() => expect(spy1).toHaveBeenCalledTimes(1));

    // Turn 1（E2 + 回执，无无关 shell 窗口重叠）：快照返回前即完成写盘、收到 turn.ended 并先启动 scanTurnEnd
    tracker.noteEdit(sid, e2File, root, {
      toolCallId: 'edit-1',
      status: 'completed',
      receipt: { path: e2File, toolCallId: 'edit-1', kind: 'full', newText: 'updated-e2\n' },
    });
    writeFileSync(e2File, 'updated-e2\n');

    tracker.noteTurnEnded(sid);
    expect(internal.inFlightTurnStarts.has(sid)).toBe(false);
    expect(internal.closedInFlightStarts.get(sid)?.length).toBe(1);

    const scanP1 = tracker.scanTurnEnd(sid, root);
    gate1.resolve();
    await startP1;
    await scanP1;

    // Turn 2（E3 shell 窗口 + 具名路径）：同样在 onTurnStart 快照返回前即收到 turn.ended 并先启动 scanTurnEnd
    const preTurn2Hash = await origSnap(root);
    expect(preTurn2Hash).toBeTruthy();
    const gate2 = deferred();
    spy1.mockClear();
    const spy2 = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await gate2.promise;
      return preTurn2Hash;
    });
    const startP2 = tracker.onTurnStart(sid, root);
    await vi.waitFor(() => expect(spy2).toHaveBeenCalledTimes(1));

    tracker.noteFileCapable(sid, 'sh-1', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [e3File], root, { toolCallId: 'sh-1' });
    writeFileSync(e3File, 'updated-e3\n');
    tracker.noteToolTerminal(sid, 'sh-1', 'completed');
    tracker.noteTurnEnded(sid);

    const scanP2 = tracker.scanTurnEnd(sid, root);
    gate2.resolve();
    await startP2;
    await scanP2;

    const state = internal.sessions.get(sid)!;
    expect(state.turns.length).toBe(2);
    expect(state.turns[0]!.files).toContain('e2.txt');
    expect(state.turns[0]!.stats?.['e2.txt']?.tier).toBe('E2');
    expect(state.turns[0]!.stats?.['e2.txt']?.verified).toBe(true);
    expect(state.turns[1]!.files).toContain('e3.txt');
    expect(state.turns[1]!.stats?.['e3.txt']?.tier).toBe('E3');
    expect(internal.pendingTurns.has(sid)).toBe(false);
    expect(internal.closedPendings.has(sid)).toBe(false);
    expect(internal.inFlightTurnStarts.has(sid)).toBe(false);
    expect(internal.closedInFlightStarts.has(sid)).toBe(false);
    const iso = await tracker.inspectForIsolate(sid, root);
    expect(iso.closedScanPending).toBe(false);
    expect(iso.openTurnPending).toBe(false);
  }, 60000);

  it('P1-1：Turn 1 未扫完时 Turn 2 紧接早到 turn.ended，绝不被旧闭合 pending 遮蔽且各自落入 turns；失败 start 不偷占新回合', async () => {
    const root = join(userData, 'p1-1-fifo');
    mkdirSync(root, { recursive: true });
    const f1 = join(root, 't1.txt');
    const f2 = join(root, 't2.txt');
    const sh1 = join(root, 'sh1.txt');
    writeFileSync(f1, 'v0\n');
    writeFileSync(f2, 'v0\n');
    writeFileSync(sh1, 'v0\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const origSnap = internal.shadow.snapshot.bind(internal.shadow);

    const sid = 'fifo-session';
    // Turn 1 正常起拍、改 f1 + 开 shell 窗口，然后 turn.ended（尚未 scanTurnEnd）
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, f1, root, {
      toolCallId: 't1-edit',
      status: 'completed',
      receipt: { path: f1, toolCallId: 't1-edit', kind: 'full', newText: 'v1\n' },
    });
    writeFileSync(f1, 'v1\n');
    tracker.noteFileCapable(sid, 't1-sh', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [sh1], root, { toolCallId: 't1-sh' });
    writeFileSync(sh1, 'sh1-v1\n');
    tracker.noteToolTerminal(sid, 't1-sh', 'completed');
    tracker.noteTurnEnded(sid);

    // 关键断言：noteTurnEnded 已把 Turn 1 移出 pendingTurns，不会遮蔽 Turn 2 的 inFlight
    expect(internal.pendingTurns.has(sid)).toBe(false);
    expect(internal.closedPendings.get(sid)?.length).toBe(1);

    // Turn 2 在 Turn 1 scanTurnEnd 前即启动，起始快照先阻塞，但先把快照内容固定在 f2=v0（模拟起始快照刚拍完前收到早到 turn.ended）
    const t2Gate = deferred();
    const snapT2Start = await origSnap(root);
    expect(snapT2Start).toBeTruthy();
    const spy = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await t2Gate.promise;
      return snapT2Start;
    });

    const t2StartP = tracker.onTurnStart(sid, root);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    // Turn 2 启动期间不得误清 Turn 1 的跨会话 writeIntents（同根会话 B 仍能看到 Turn 1 的 shell 窗口）
    const sidOther = 'fifo-other';
    await tracker.onTurnStart(sidOther, root);
    tracker.noteFileCapable(sidOther, 'o-sh', 'in_progress', 'shell');
    tracker.noteShellPaths(sidOther, [sh1], root, { toolCallId: 'o-sh' });
    await tracker.scanTurnEnd(sidOther, root);
    expect(await tracker.list(sidOther, root)).toEqual([]);

    // Turn 2 期间编辑 f2 并在起始快照返回前就收到 turn.ended
    tracker.noteEdit(sid, f2, root, {
      toolCallId: 't2-edit',
      status: 'completed',
      receipt: { path: f2, toolCallId: 't2-edit', kind: 'full', newText: 'v2\n' },
    });
    writeFileSync(f2, 'v2\n');
    tracker.noteTurnEnded(sid);
    expect(internal.closedInFlightStarts.get(sid)?.length).toBe(1);

    // 串行扫描 Turn 1、Turn 2
    const scan1 = tracker.scanTurnEnd(sid, root);
    t2Gate.resolve();
    await t2StartP;
    await scan1;
    await tracker.scanTurnEnd(sid, root);

    const state = internal.sessions.get(sid)!;
    expect(state.turns.length).toBe(2);
    expect(state.turns[0]!.files).toContain('t1.txt');
    expect(state.turns[0]!.files).toContain('sh1.txt');
    expect(state.turns[0]!.files).not.toContain('t2.txt');
    expect(state.turns[1]!.files).toContain('t2.txt');
    expect(state.turns[1]!.stats?.['t2.txt']?.verified).toBe(true);
    expect(internal.pendingTurns.has(sid)).toBe(false);
    expect(internal.closedPendings.has(sid)).toBe(false);

    // 额外护栏：若 Turn 3 起始快照失败返回 null 且已闭合，Turn 4 处于打开态时，Turn 3 的 scanTurnEnd 绝不偷占 Turn 4 的 open pending
    const t3Gate = deferred();
    vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await t3Gate.promise;
      return null;
    });
    const t3StartP = tracker.onTurnStart(sid, root);
    tracker.noteTurnEnded(sid);
    const t4StartP = tracker.onTurnStart(sid, root);
    t3Gate.resolve();
    await t3StartP;
    await t4StartP;
    expect(internal.pendingTurns.has(sid)).toBe(true);
    const t4Pending = internal.pendingTurns.get(sid);
    // Turn 3 产不出 pending，但此时直接调一次 scanTurnEnd（对应 Turn 3）？Wait: Turn 3 已经 settle，
    // 真实场景是 Turn 3 的 scanTurnEnd 在 t3Gate.resolve() 前就排队等待 closedInFlightStarts[0]。
    const t5Gate = deferred();
    vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await t5Gate.promise;
      return null;
    });
    // 清掉 t4Pending 后精确构造：t5 闭合失败 + t6 打开 + scan(t5) 并发排队
    internal.pendingTurns.delete(sid);
    const t5Start = tracker.onTurnStart(sid, root);
    tracker.noteTurnEnded(sid);
    const scanT5 = tracker.scanTurnEnd(sid, root);
    const t6Start = tracker.onTurnStart(sid, root);
    t5Gate.resolve();
    await t5Start;
    await t6Start;
    await scanT5;
    expect(t4Pending).toBeDefined();
    expect(internal.pendingTurns.has(sid)).toBe(true);
    await tracker.scanTurnEnd(sid, root);
    expect(internal.pendingTurns.has(sid)).toBe(false);
  }, 60000);

  it('P1-2：普通回合中 rebindRoot 等待窗保留 E2/E3/回执/新建豁免与跨会话写意图，且 discard 后不装僵尸 pending', async () => {
    const oldRoot = join(userData, 'p1-2-old');
    const newRoot = join(userData, 'p1-2-new');
    mkdirSync(oldRoot, { recursive: true });
    mkdirSync(newRoot, { recursive: true });
    writeFileSync(join(oldRoot, 'old.txt'), 'old\n');
    const shellFile = join(newRoot, 'rebind-sh.txt');
    const createdFile = join(newRoot, 'rebind-created.env');
    writeFileSync(join(newRoot, '.gitignore'), 'rebind-created.env\n');
    writeFileSync(shellFile, 'base\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    const sid = 'rebind-midturn-s1';

    await tracker.onTurnStart(sid, oldRoot);

    // 拍下 newRoot 的初始快照（不含后续写盘）并用 gate 阻塞 rebindRoot 的 snapshot
    const newRootBaseHash = await origSnap(newRoot);
    expect(newRootBaseHash).toBeTruthy();
    const rebindGate = deferred();
    const spy = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await rebindGate.promise;
      return newRootBaseHash;
    });

    // 发起运行态 rebindRoot，不 await，立刻在同 tick 发出工具事件（覆盖首微任务空窗 + snapshot 等待窗）
    const rebindP = tracker.rebindRoot(sid, newRoot, true);
    expect(spy).toHaveBeenCalledTimes(1);

    // E2 新建（写前 in_progress → 写盘 → completed + 回执）
    tracker.noteEdit(sid, createdFile, newRoot, { toolCallId: 'rb-e1', status: 'in_progress' });
    writeFileSync(createdFile, 'CREATED_IN_REBIND=1\n');
    tracker.noteEdit(sid, createdFile, newRoot, {
      toolCallId: 'rb-e1',
      status: 'completed',
      receipt: { path: createdFile, toolCallId: 'rb-e1', kind: 'full', newText: 'CREATED_IN_REBIND=1\n' },
    });
    // E3 shell 窗口 + 具名路径
    tracker.noteFileCapable(sid, 'rb-sh1', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [shellFile], newRoot, { toolCallId: 'rb-sh1' });
    writeFileSync(shellFile, 'changed-in-rebind\n');

    // 验证等待窗内跨会话写意图已按 newRoot 生效：并行会话 B 不得抢占 shellFile
    const otherSid = 'rebind-midturn-other';
    await tracker.onTurnStart(otherSid, newRoot);
    tracker.noteFileCapable(otherSid, 'other-sh', 'in_progress', 'shell');
    tracker.noteShellPaths(otherSid, [shellFile], newRoot, { toolCallId: 'other-sh' });
    writeFileSync(shellFile, 'changed-in-rebind\n');
    await tracker.scanTurnEnd(otherSid, newRoot);
    expect(await tracker.list(otherSid, newRoot)).toEqual([]);

    // 结束 shell 并放行 rebindRoot
    tracker.noteToolTerminal(sid, 'rb-sh1', 'completed');
    rebindGate.resolve();
    await rebindP;

    // 取消忽略后扫尾：新建豁免与 E2/E3 归属全部无损保留
    writeFileSync(join(newRoot, '.gitignore'), '');
    await tracker.scanTurnEnd(sid, newRoot);

    const listed = await tracker.list(sid, newRoot);
    const listedPaths = listed.map((e) => e.path);
    expect(listedPaths).toContain(createdFile);
    expect(listedPaths).toContain(shellFile);
    const state = internal.sessions.get(sid)!;
    expect(state.confirmedCreated.has(createdFile)).toBe(true);
    expect(state.protectedUntracked.has(createdFile)).toBe(false);
    expect(state.turns[0]?.stats?.['rebind-created.env']?.tier).toBe('E2');
    expect(state.turns[0]?.stats?.['rebind-sh.txt']?.tier).toBe('E3');

    // 独立验证 rebindRoot 等待窗内的纯 E2 回执链完整折叠（无无关 shell 重叠时 verified=true）
    const receiptRoot = join(userData, 'p1-2-new-receipt');
    mkdirSync(receiptRoot, { recursive: true });
    const receiptFile = join(receiptRoot, 'verified.ts');
    writeFileSync(receiptFile, 'export const v = 0;\n');
    const receiptBaseHash = await origSnap(receiptRoot);
    const receiptGate = deferred();
    vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await receiptGate.promise;
      return receiptBaseHash;
    });
    const sidReceipt = 'rebind-receipt-s3';
    const rbReceiptP = tracker.rebindRoot(sidReceipt, receiptRoot, true);
    tracker.noteEdit(sidReceipt, receiptFile, receiptRoot, {
      toolCallId: 'rb-r1',
      status: 'completed',
      receipt: { path: receiptFile, toolCallId: 'rb-r1', kind: 'full', newText: 'export const v = 1;\n' },
    });
    writeFileSync(receiptFile, 'export const v = 1;\n');
    receiptGate.resolve();
    await rbReceiptP;
    await tracker.scanTurnEnd(sidReceipt, receiptRoot);
    const receiptListed = await tracker.list(sidReceipt, receiptRoot);
    expect(receiptListed.find((e) => e.path === receiptFile)?.verified).toBe(true);

    // 额外护栏：rebindRoot(running=true) 快照途中触发 discardOpenPendingTurn，不得安装僵尸 pending
    const sidDiscard = 'rebind-discard-s2';
    const discardGate = deferred();
    vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await discardGate.promise;
      return newRootBaseHash;
    });
    const rbDiscardP = tracker.rebindRoot(sidDiscard, newRoot, true);
    tracker.discardOpenPendingTurn(sidDiscard);
    discardGate.resolve();
    await rbDiscardP;
    expect(internal.pendingTurns.has(sidDiscard)).toBe(false);
  }, 60000);

  it('P1-2：onTurnStart 等待慢 rebindRoot 期间登记的工具窗口、跨会话 intent 与 E2 新建标记不被清空', async () => {
    const midRoot = join(userData, 'p1-2-await-mid');
    const newRoot = join(userData, 'p1-2-await-new');
    mkdirSync(midRoot, { recursive: true });
    mkdirSync(newRoot, { recursive: true });
    const shFile = join(newRoot, 'wait-sh.txt');
    const createdFile = join(newRoot, 'wait-new.env');
    writeFileSync(join(newRoot, '.gitignore'), 'wait-new.env\n');
    writeFileSync(shFile, 'init\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    const midHash = await origSnap(midRoot);
    const newHash = await origSnap(newRoot);
    expect(midHash && newHash).toBeTruthy();

    const sid = 'await-rebind-s1';
    const midGate = deferred();
    let sidNewStartDone = false;
    const snapSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      const c = ctx as { sessionId?: string; caller?: string } | undefined;
      if (c?.sessionId === sid && c?.caller === 'rebindRoot' && r === midRoot) {
        await midGate.promise;
        return midHash;
      }
      if (c?.sessionId === sid && c?.caller === 'onTurnStart' && r === newRoot && !sidNewStartDone) {
        sidNewStartDone = true;
        return newHash;
      }
      return origSnap(r, ctx);
    });
    try {
      // 1. 慢 rebind(midRoot, true) 在途 + 紧跟排队 rebind(newRoot, false)
      const rb1 = tracker.rebindRoot(sid, midRoot, true);
      const rb2 = tracker.rebindRoot(sid, newRoot, false);
      // 2. onTurnStart(newRoot) 挂起在 awaitRebind
      const startP = tracker.onTurnStart(sid, newRoot);

      // 3. 在 awaitRebind 期间发来 shell 窗口与 E2 新建（此时 sessionRoots 仍指向 midRoot，必须回落 inFlight.root=newRoot）
      tracker.noteFileCapable(sid, 'wait-sh-call', 'in_progress', 'shell');
      tracker.noteShellPaths(sid, [shFile], newRoot, { toolCallId: 'wait-sh-call' });
      tracker.noteEdit(sid, createdFile, newRoot, { toolCallId: 'wait-e-call', status: 'in_progress' });
      writeFileSync(shFile, 'written-during-await-rebind\n');
      writeFileSync(createdFile, 'WAIT_NEW=1\n');
      tracker.noteToolTerminal(sid, 'wait-sh-call', 'completed');
      tracker.noteToolTerminal(sid, 'wait-e-call', 'completed');

      // 验证跨会话写意图已在 newRoot 下生效（sessionRoots 未就绪但 inFlight.root 已兜底）
      const peerSid = 'await-rebind-peer';
      await tracker.onTurnStart(peerSid, newRoot);
      tracker.noteFileCapable(peerSid, 'peer-sh', 'in_progress', 'shell');
      tracker.noteShellPaths(peerSid, [shFile], newRoot, { toolCallId: 'peer-sh' });
      await tracker.scanTurnEnd(peerSid, newRoot);
      expect(await tracker.list(peerSid, newRoot)).toEqual([]);

      // 4. 放行 rebind 链与 onTurnStart
      midGate.resolve();
      await Promise.all([rb1, rb2, startP]);

      writeFileSync(join(newRoot, '.gitignore'), '');
      tracker.noteTurnEnded(sid);
      await tracker.scanTurnEnd(sid, newRoot);

      const entries = await tracker.list(sid, newRoot);
      expect(entries.map((e) => e.path)).toContain(shFile);
      expect(entries.map((e) => e.path)).toContain(createdFile);
      const s = internal.sessions.get(sid)!;
      expect(s.confirmedCreated.has(createdFile)).toBe(true);
      expect(s.protectedUntracked.has(createdFile)).toBe(false);
    } finally {
      snapSpy.mockRestore();
    }
  }, 60000);

  it('P1-3：confirmedCreated 删除-重建 ABA（无巡检窗）下 revert/force/undoRevert/race 均不误删外部文件；合法新建与反悔恢复正常', async () => {
    const root = join(userData, 'p1-3-aba');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'aba-ign.env\nlegit.env\nmulti-turn.env\n');

    const tracker = new ChangeTracker();
    const sid = 'aba-session';
    // 真实生命周期：提问前先拍 markPrompt（turnSeq=1），随后再 onTurnStart 分配 turnSeq=1
    await tracker.markPrompt(sid, root, 'prompt-1');
    await tracker.onTurnStart(sid, root);

    // 1. 场景 A：基线被 .gitignore 忽略 → AI 新建 A\nB\n 并同回合取消忽略 → 落回合账并获 confirmedCreated
    const abaIgn = join(root, 'aba-ign.env');
    tracker.noteEdit(sid, abaIgn, root, { toolCallId: 'c1', status: 'in_progress' });
    writeFileSync(abaIgn, 'A\nB\n');
    tracker.noteEdit(sid, abaIgn, root, { toolCallId: 'c1', status: 'completed' });

    // 2. 场景 B：普通非忽略 AI 新建文件 A\nB\n（验证 mergeTurnsOut 也防子集归空误删）
    const abaPlain = join(root, 'aba-plain.txt');
    tracker.noteEdit(sid, abaPlain, root, { toolCallId: 'c2', status: 'in_progress' });
    writeFileSync(abaPlain, 'A\nB\n');
    tracker.noteEdit(sid, abaPlain, root, { toolCallId: 'c2', status: 'completed' });

    // 3. 场景 C（正例）：合法未篡改 AI 新建文件（基线忽略 + 同回合取消忽略）
    const legit = join(root, 'legit.env');
    tracker.noteEdit(sid, legit, root, { toolCallId: 'c3', status: 'in_progress' });
    writeFileSync(legit, 'LEGIT=1\n');
    tracker.noteEdit(sid, legit, root, { toolCallId: 'c3', status: 'completed' });

    // 4. 场景 D（正例）：多回合 AI 新建文件 + undoRevert 到中间 mark 后再 revert
    const multi = join(root, 'multi-turn.env');
    tracker.noteEdit(sid, multi, root, { toolCallId: 'c4', status: 'in_progress' });
    writeFileSync(multi, 'MULTI=v1\n');
    tracker.noteEdit(sid, multi, root, { toolCallId: 'c4', status: 'completed' });

    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 关键 ABA 攻击：在任何 list()/scanTurnEnd() 巡检之前，外部直接删盘并重建为内容子集 A\n
    rmSync(abaIgn, { force: true });
    writeFileSync(abaIgn, 'A\n');
    rmSync(abaPlain, { force: true });
    writeFileSync(abaPlain, 'A\n');

    // 验证 A-1：普通非 force revert 不得删除 aba-ign.env，且明确标为 git-invisible 保护
    const rIgnNormal = await tracker.revert(sid, root, abaIgn, false);
    expect(rIgnNormal.reverted).toEqual([]);
    expect(rIgnNormal.conflicts).toContain(abaIgn);
    expect(rIgnNormal.blocked?.[abaIgn]).toBe('git-invisible');
    expect(existsSync(abaIgn)).toBe(true);
    expect(readFileSync(abaIgn, 'utf8')).toBe('A\n');

    // 验证 A-2：force revert 同样不得删除 aba-ign.env
    const rIgnForce = await tracker.revert(sid, root, abaIgn, true);
    expect(rIgnForce.reverted).toEqual([]);
    expect(rIgnForce.conflicts).toContain(abaIgn);
    expect(rIgnForce.blocked?.[abaIgn]).toBe('git-invisible');
    expect(existsSync(abaIgn)).toBe(true);
    expect(readFileSync(abaIgn, 'utf8')).toBe('A\n');

    // 验证 B：普通非忽略文件删建为子集 A\n 时，非 force 与 force revert 均不得将其误删
    const rPlainNormal = await tracker.revert(sid, root, abaPlain, false);
    expect(rPlainNormal.reverted).toEqual([]);
    expect(rPlainNormal.conflicts).toContain(abaPlain);
    expect(existsSync(abaPlain)).toBe(true);
    expect(readFileSync(abaPlain, 'utf8')).toBe('A\n');

    const rPlainForce = await tracker.revert(sid, root, abaPlain, true);
    expect(rPlainForce.reverted).toEqual([]);
    expect(rPlainForce.conflicts).toContain(abaPlain);
    expect(existsSync(abaPlain)).toBe(true);
    expect(readFileSync(abaPlain, 'utf8')).toBe('A\n');

    // 验证 A-3：赛马 revertSessionsToBaseline 同样必须冲突回滚，绝不删除 aba-ign.env 与 aba-plain.txt
    const raceRes = await tracker.revertSessionsToBaseline([sid], root);
    expect(raceRes.reverted).toBe(false);
    expect(raceRes.reason).toBe('conflict');
    expect(readFileSync(abaIgn, 'utf8')).toBe('A\n');
    expect(readFileSync(abaPlain, 'utf8')).toBe('A\n');

    // 验证 A-4：undoPreview / undoRevert 同样跳过 aba-ign.env 与 aba-plain.txt，绝不误删
    const preview = await tracker.undoPreview(sid, root, 'prompt-1');
    expect(preview?.skipped?.[abaIgn]).toBe('git-invisible');
    expect(preview?.skipped?.[abaPlain]).toBe('git-invisible');

    // 验证 C（正例）：合法未篡改的 legit.env 仍可干净回退删盘，undoLastRevert 恢复并重采签名后二次回退依然成立
    const rLegit1 = await tracker.revert(sid, root, legit, false);
    expect(rLegit1.reverted).toEqual([legit]);
    expect(existsSync(legit)).toBe(false);
    const restored = await tracker.undoLastRevert(sid, root);
    expect(restored).toEqual([legit]);
    expect(readFileSync(legit, 'utf8')).toBe('LEGIT=1\n');
    const rLegit2 = await tracker.revert(sid, root, legit, false);
    expect(rLegit2.reverted).toEqual([legit]);
    expect(existsSync(legit)).toBe(false);

    // 验证 D（正例）：Turn 2 继续编辑 multi-turn.env 后 undoRevert 回 mark-2，再 revert 回基线仍可干净删盘
    await tracker.markPrompt(sid, root, 'prompt-2');
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, multi, root, { toolCallId: 'c4-t2', status: 'in_progress' });
    writeFileSync(multi, 'MULTI=v2\n');
    tracker.noteEdit(sid, multi, root, { toolCallId: 'c4-t2', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const undoM2 = await tracker.undoRevert(sid, root, 'prompt-2');
    expect(undoM2.reverted).toContain(multi);
    expect(readFileSync(multi, 'utf8')).toBe('MULTI=v1\n');
    const rMultiFinal = await tracker.revert(sid, root, multi, false);
    expect(rMultiFinal.reverted).toEqual([multi]);
    expect(existsSync(multi)).toBe(false);

    // 最后用 undoRevert('prompt-1') 再次确认 aba-ign.env 与 aba-plain.txt 始终完好
    await tracker.undoRevert(sid, root, 'prompt-1');
    expect(readFileSync(abaIgn, 'utf8')).toBe('A\n');
    expect(readFileSync(abaPlain, 'utf8')).toBe('A\n');
  }, 60000);

  it('P2-5：旧 confirmedCreated 尚在但文件已被外部删除未巡检，新回合 in_progress 重建未落盘时 list() 不误清，仅通用 noteToolTerminal 也能放行取消忽略与回退', async () => {
    const root = join(userData, 'p2-5-active-owners');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'rebuilt.env\n');
    const rebuilt = join(root, 'rebuilt.env');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'p2-5-s1';

    // Turn 1：AI 新建被忽略文件 rebuilt.env
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, rebuilt, root, { toolCallId: 't1', status: 'in_progress' });
    writeFileSync(rebuilt, 'OLD=1\n');
    tracker.noteToolTerminal(sid, 't1', 'completed');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(rebuilt)).toBe(true);
    // 刻意模拟旧台账无 meta 场景，使 Turn 2 in_progress 时 markedCreated === false（精确命中 R4 P2-5 反例链）
    s.confirmedCreatedMeta.delete(rebuilt);

    // 外部删除 rebuilt.env，未做任何 list()/scanTurnEnd() 巡检
    rmSync(rebuilt, { force: true });

    // Turn 2：in_progress 写前登记同一路径（尚未写盘）
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, rebuilt, root, { toolCallId: 't2', status: 'in_progress' });

    // 文件尚未落盘时触发 list() 巡检：活跃新建豁免必须覆盖 confirmedCreatedOwners / confirmedNewFiles，绝不误清标记
    await tracker.list(sid, root);
    expect(s.confirmedCreated.has(rebuilt)).toBe(true);

    // 落盘后只发通用 noteToolTerminal('completed')，无第二条 noteEdit，且同回合取消忽略
    writeFileSync(rebuilt, 'REBUILT=2\n');
    tracker.noteToolTerminal(sid, 't2', 'completed');
    expect(s.confirmedCreatedMeta.has(rebuilt)).toBe(true);

    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    expect(s.protectedUntracked.has(rebuilt)).toBe(false);
    expect(s.confirmedCreated.has(rebuilt)).toBe(true);

    const rev = await tracker.revert(sid, root, rebuilt, false);
    expect(rev.reverted).toEqual([rebuilt]);
    expect(existsSync(rebuilt)).toBe(false);
  }, 60000);

  it('P2-6 负例：created:true 回执路径或 toolCallId 不匹配不得授予新建豁免；多工具共编 confirmedCreatedOwners 正反向回收准确', async () => {
    const root = join(userData, 'p2-6-negatives');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, '.gitignore'),
      'mismatch-path.env\nmismatch-id.env\nno-id.env\ncoedit-creator-fails.env\ncoedit-other-fails.env\ncoedit-two-creators.env\n',
    );
    const mismatchPath = join(root, 'mismatch-path.env');
    const mismatchId = join(root, 'mismatch-id.env');
    const noId = join(root, 'no-id.env');
    const otherTarget = join(root, 'other-target.env');
    writeFileSync(mismatchPath, 'PREEXISTING_A=1\n');
    writeFileSync(mismatchId, 'PREEXISTING_B=1\n');
    writeFileSync(noId, 'PREEXISTING_C=1\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'p2-6-s1';
    await tracker.onTurnStart(sid, root);

    // 1. receipt.path 不匹配（指向 otherTarget）但带 created:true → 不得授予 mismatchPath 新建豁免
    tracker.noteEdit(sid, mismatchPath, root, {
      toolCallId: 'm1',
      status: 'completed',
      receipt: { path: otherTarget, toolCallId: 'm1', kind: 'patch', newText: '', patch: '*** Add File: other-target.env\n+x\n', created: true },
    });
    // 2. receipt.toolCallId 不匹配 → 不得授予 mismatchId 新建豁免
    tracker.noteEdit(sid, mismatchId, root, {
      toolCallId: 'm2',
      status: 'completed',
      receipt: { path: mismatchId, toolCallId: 'different-tool', kind: 'patch', newText: '', patch: '--- /dev/null\n+++ b/mismatch-id.env\n+x\n', created: true },
    });
    // 3. opts.toolCallId 缺省但 receipt 带 created:true → 不得授予 noId 新建豁免
    tracker.noteEdit(sid, noId, root, {
      status: 'completed',
      receipt: { path: noId, toolCallId: 'm3', kind: 'patch', newText: '', patch: '--- /dev/null\n+++ b/no-id.env\n+x\n', created: true },
    });

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(mismatchPath)).toBe(false);
    expect(s.confirmedCreated.has(mismatchId)).toBe(false);
    expect(s.confirmedCreated.has(noId)).toBe(false);

    // 4. 多工具共编正反序：
    // 4a) 创建者 t1 失败、另一非创建工具 t2 成功 → 回收 confirmedCreated，保留 t2 的 E2 归属
    const creatorFails = join(root, 'coedit-creator-fails.env');
    tracker.noteEdit(sid, creatorFails, root, { toolCallId: 'cf-1', status: 'in_progress' });
    writeFileSync(creatorFails, 'BY_T2=1\n');
    tracker.noteEdit(sid, creatorFails, root, { toolCallId: 'cf-2', status: 'completed' });
    expect(s.confirmedCreated.has(creatorFails)).toBe(true);
    tracker.noteToolTerminal(sid, 'cf-1', 'failed');
    expect(s.confirmedCreated.has(creatorFails)).toBe(false);
    expect(s.touched.has(creatorFails)).toBe(true);

    // 4b) 创建者 t1 成功、另一非创建工具 t2 失败 → 保留 confirmedCreated 与 E2 归属
    const otherFails = join(root, 'coedit-other-fails.env');
    tracker.noteEdit(sid, otherFails, root, { toolCallId: 'of-1', status: 'in_progress' });
    writeFileSync(otherFails, 'BY_T1=1\n');
    tracker.noteEdit(sid, otherFails, root, { toolCallId: 'of-1', status: 'completed' });
    tracker.noteEdit(sid, otherFails, root, { toolCallId: 'of-2', status: 'in_progress' });
    tracker.noteToolTerminal(sid, 'of-2', 'failed');
    expect(s.confirmedCreated.has(otherFails)).toBe(true);
    expect(s.touched.has(otherFails)).toBe(true);

    // 4c) 双创建者 t1 & t2：t1 失败后仍由 t2 持有；t2 也失败后才彻底回收
    const twoCreators = join(root, 'coedit-two-creators.env');
    tracker.noteEdit(sid, twoCreators, root, { toolCallId: 'tc-1', status: 'in_progress' });
    tracker.noteEdit(sid, twoCreators, root, { toolCallId: 'tc-2', status: 'in_progress' });
    expect(s.confirmedCreated.has(twoCreators)).toBe(true);
    tracker.noteToolTerminal(sid, 'tc-1', 'failed');
    expect(s.confirmedCreated.has(twoCreators)).toBe(true);
    tracker.noteToolTerminal(sid, 'tc-2', 'failed');
    expect(s.confirmedCreated.has(twoCreators)).toBe(false);

    // 取消忽略并扫尾，端到端核验保护闸与放行行为
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    for (const protectedFile of [mismatchPath, mismatchId, noId, creatorFails]) {
      const r = await tracker.revert(sid, root, protectedFile, false);
      expect(r.reverted).toEqual([]);
      expect(r.blocked?.[protectedFile]).toBe('git-invisible');
      expect(existsSync(protectedFile)).toBe(true);
    }

    const rAllowed = await tracker.revert(sid, root, otherFails, false);
    expect(rAllowed.reverted).toEqual([otherFails]);
    expect(existsSync(otherFails)).toBe(false);
  }, 60000);

  it('R5 P1-1：scanTurnEnd 前外部 ABA、旧台账缺 meta 的 in_progress 及 completed 后尾随 noteToolTerminal 均绝不洗白外部文件', async () => {
    const root = join(userData, 'r5-p1-1-launder');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'pre-scan-aba.env\nlegacy-nometa.env\nreconf-aba.env\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r5-p1-1-s1';
    await tracker.markPrompt(sid, root, 'r5-m1');
    await tracker.onTurnStart(sid, root);

    // 场景 1A（R5 P1-1 主反例）：AI 新建被忽略文件并收到不带 receipt 的 completed；在 scanTurnEnd 前外部删建并同回合取消忽略
    const preScanAba = join(root, 'pre-scan-aba.env');
    tracker.noteEdit(sid, preScanAba, root, { toolCallId: 't-pre', status: 'in_progress' });
    writeFileSync(preScanAba, 'AI\n');
    tracker.noteEdit(sid, preScanAba, root, { toolCallId: 't-pre', status: 'completed' });
    // 在 noteTurnEnded / scanTurnEnd 之前外部删建为 EXTERNAL\n，随后同回合取消忽略
    rmSync(preScanAba, { force: true });
    writeFileSync(preScanAba, 'EXTERNAL\n');
    writeFileSync(join(root, '.gitignore'), 'legacy-nometa.env\nreconf-aba.env\n');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(preScanAba)).toBe(false);
    expect(s.protectedUntracked.has(preScanAba)).toBe(true);
    expect((await tracker.revert(sid, root, preScanAba, false)).reverted).toEqual([]);
    expect((await tracker.revert(sid, root, preScanAba, true)).reverted).toEqual([]);
    expect(readFileSync(preScanAba, 'utf8')).toBe('EXTERNAL\n');

    // 场景 1B（旧台账缺少 meta）：外部现存文件在下一次 in_progress / completed / noteToolTerminal 中绝不可获得新签名
    const legacyNoMeta = join(root, 'legacy-nometa.env');
    writeFileSync(legacyNoMeta, 'EXTERNAL_LEGACY\n');
    s.confirmedCreated.add(legacyNoMeta);
    s.confirmedCreatedMeta.delete(legacyNoMeta);

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, legacyNoMeta, root, { toolCallId: 't-leg', status: 'in_progress' });
    expect(s.confirmedCreated.has(legacyNoMeta)).toBe(false);
    expect(s.confirmedCreatedMeta.has(legacyNoMeta)).toBe(false);
    expect(s.protectedUntracked.has(legacyNoMeta)).toBe(true);
    tracker.noteEdit(sid, legacyNoMeta, root, { toolCallId: 't-leg', status: 'completed' });
    tracker.noteToolTerminal(sid, 't-leg', 'completed');
    writeFileSync(join(root, '.gitignore'), 'reconf-aba.env\n');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    expect(s.confirmedCreated.has(legacyNoMeta)).toBe(false);
    expect((await tracker.revert(sid, root, legacyNoMeta, true)).reverted).toEqual([]);
    expect(readFileSync(legacyNoMeta, 'utf8')).toBe('EXTERNAL_LEGACY\n');

    // 场景 1C（reconfirmedCreatedOwners 一次性消费）：Turn 1 合法新建 → Turn 2 in_progress 复核通过 + completed 消费凭证 →
    // 外部删建后收到尾随 noteToolTerminal('completed') 与 scanTurnEnd，绝不重采洗白外部文件
    const reconfAba = join(root, 'reconf-aba.env');
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, reconfAba, root, { toolCallId: 'rc-1', status: 'in_progress' });
    writeFileSync(reconfAba, 'AI_V1\n');
    tracker.noteEdit(sid, reconfAba, root, { toolCallId: 'rc-1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);
    expect(s.confirmedCreated.has(reconfAba)).toBe(true);

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, reconfAba, root, { toolCallId: 'rc-2', status: 'in_progress' });
    writeFileSync(reconfAba, 'AI_V2\n');
    tracker.noteEdit(sid, reconfAba, root, { toolCallId: 'rc-2', status: 'completed' });
    // completed 已消费一次性刷新凭证；此后外部删建，再到达尾随通用 noteToolTerminal('completed')
    rmSync(reconfAba, { force: true });
    writeFileSync(reconfAba, 'EXTERNAL_AFTER_COMPLETE\n');
    tracker.noteToolTerminal(sid, 'rc-2', 'completed');
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    expect(s.confirmedCreated.has(reconfAba)).toBe(false);
    expect(s.protectedUntracked.has(reconfAba)).toBe(true);
    expect((await tracker.revert(sid, root, reconfAba, false)).reverted).toEqual([]);
    expect((await tracker.revert(sid, root, reconfAba, true)).reverted).toEqual([]);
    expect(readFileSync(reconfAba, 'utf8')).toBe('EXTERNAL_AFTER_COMPLETE\n');
  }, 60000);

  it('R5 P1-2：普通非忽略 AI 新建文件被外部删建后（含直接 force、重复 force 与先巡检再重建后 force），绝不被 force revert 误删', async () => {
    const root = join(userData, 'r5-p1-2-plain-force');
    mkdirSync(root, { recursive: true });
    const plainDirect = join(root, 'plain-direct.txt');
    const plainPatrolled = join(root, 'plain-patrolled.txt');

    const tracker = new ChangeTracker();
    const sid = 'r5-p1-2-s1';
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, plainDirect, root, { toolCallId: 'pd-1', status: 'in_progress' });
    writeFileSync(plainDirect, 'AI_PLAIN_1\n');
    tracker.noteEdit(sid, plainDirect, root, { toolCallId: 'pd-1', status: 'completed' });

    tracker.noteEdit(sid, plainPatrolled, root, { toolCallId: 'pp-1', status: 'in_progress' });
    writeFileSync(plainPatrolled, 'AI_PLAIN_2\n');
    tracker.noteEdit(sid, plainPatrolled, root, { toolCallId: 'pp-1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 路径 1：无巡检窗下外部删建，首次即调用 force=true revert，再重复调用一次 force=true revert
    rmSync(plainDirect, { force: true });
    writeFileSync(plainDirect, 'EXTERNAL_PLAIN_DIRECT\n');
    const force1 = await tracker.revert(sid, root, plainDirect, true);
    expect(force1.reverted).toEqual([]);
    expect(force1.conflicts).toContain(plainDirect);
    expect(force1.blocked?.[plainDirect]).toBe('external-after-claim');
    expect(readFileSync(plainDirect, 'utf8')).toBe('EXTERNAL_PLAIN_DIRECT\n');

    const force2 = await tracker.revert(sid, root, plainDirect, true);
    expect(force2.reverted).toEqual([]);
    expect(force2.conflicts).toContain(plainDirect);
    expect(readFileSync(plainDirect, 'utf8')).toBe('EXTERNAL_PLAIN_DIRECT\n');

    // 路径 2：外部删盘 → list() 巡检回收 → 外部重建同名文件 → force=true revert 同样必须阻断
    rmSync(plainPatrolled, { force: true });
    await tracker.list(sid, root);
    writeFileSync(plainPatrolled, 'EXTERNAL_PLAIN_PATROLLED\n');
    const forcePatrolled = await tracker.revert(sid, root, plainPatrolled, true);
    expect(forcePatrolled.reverted).toEqual([]);
    expect(forcePatrolled.conflicts).toContain(plainPatrolled);
    expect(readFileSync(plainPatrolled, 'utf8')).toBe('EXTERNAL_PLAIN_PATROLLED\n');
  }, 60000);

  it('R5 P1-3：合法新建文件回退删盘后若外部重建同路径，undoLastRevert 拒绝覆盖外部文件且不恢复 confirmedCreated', async () => {
    const root = join(userData, 'r5-p1-3-undo-last');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'reborn.env\n');
    const rebornIgn = join(root, 'reborn.env');
    const rebornPlain = join(root, 'reborn.txt');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r5-p1-3-s1';
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, rebornIgn, root, { toolCallId: 'ul-1', status: 'in_progress' });
    writeFileSync(rebornIgn, 'AI_IGN\n');
    tracker.noteEdit(sid, rebornIgn, root, { toolCallId: 'ul-1', status: 'completed' });
    tracker.noteEdit(sid, rebornPlain, root, { toolCallId: 'ul-2', status: 'in_progress' });
    writeFileSync(rebornPlain, 'AI_PLAIN\n');
    tracker.noteEdit(sid, rebornPlain, root, { toolCallId: 'ul-2', status: 'completed' });
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 合法回退删盘
    const rev = await tracker.revert(sid, root, undefined, false);
    expect(rev.reverted).toContain(rebornIgn);
    expect(rev.reverted).toContain(rebornPlain);
    expect(existsSync(rebornIgn)).toBe(false);
    expect(existsSync(rebornPlain)).toBe(false);

    // 外部在同路径新建文件
    writeFileSync(rebornIgn, 'EXTERNAL_REBORN_IGN\n');
    writeFileSync(rebornPlain, 'EXTERNAL_REBORN_PLAIN\n');

    // undoLastRevert 绝不得覆盖这两个外部重建文件，也不得重赋 confirmedCreated
    const restored = await tracker.undoLastRevert(sid, root);
    expect(restored).not.toContain(rebornIgn);
    expect(restored).not.toContain(rebornPlain);
    expect(readFileSync(rebornIgn, 'utf8')).toBe('EXTERNAL_REBORN_IGN\n');
    expect(readFileSync(rebornPlain, 'utf8')).toBe('EXTERNAL_REBORN_PLAIN\n');
    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(rebornIgn)).toBe(false);
    expect(s.confirmedCreated.has(rebornPlain)).toBe(false);
    expect(s.confirmedCreatedMeta.has(rebornIgn)).toBe(false);
    expect(s.confirmedCreatedMeta.has(rebornPlain)).toBe(false);
  }, 60000);

  it('R5 P1-4：TOCTOU 竞态防线 —— 异步 merge3 与异步 revertFile 执行途中外部删建文件，最终删盘前同步复核拦截', async () => {
    const root = join(userData, 'r5-p1-4-toctou');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'toctou-merge.env\ntoctou-force.env\n');
    const mergeTarget = join(root, 'toctou-merge.env');
    const forceTarget = join(root, 'toctou-force.env');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r5-p1-4-s1';
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, mergeTarget, root, { toolCallId: 'tm-1', status: 'in_progress' });
    writeFileSync(mergeTarget, 'AI_BEFORE_MERGE\n');
    tracker.noteEdit(sid, mergeTarget, root, { toolCallId: 'tm-1', status: 'completed' });
    tracker.noteEdit(sid, forceTarget, root, { toolCallId: 'tf-1', status: 'in_progress' });
    writeFileSync(forceTarget, 'AI_BEFORE_FORCE\n');
    tracker.noteEdit(sid, forceTarget, root, { toolCallId: 'tf-1', status: 'completed' });
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 1. 普通 revert 的 merge3() 异步窗口内外部删建：rmSync 前同步复核必须阻断
    const origMerge3 = internal.shadow.merge3.bind(internal.shadow);
    const mergeGate = deferred();
    const mergeEntered = deferred();
    const mergeSpy = vi.spyOn(internal.shadow, 'merge3').mockImplementationOnce(async (cur, bse, oth) => {
      mergeEntered.resolve();
      await mergeGate.promise;
      return origMerge3(cur, bse, oth);
    });
    const revMergeP = tracker.revert(sid, root, mergeTarget, false);
    await mergeEntered.promise;
    rmSync(mergeTarget, { force: true });
    writeFileSync(mergeTarget, 'EXTERNAL_MID_MERGE\n');
    mergeGate.resolve();
    const revMergeRes = await revMergeP;
    mergeSpy.mockRestore();

    expect(revMergeRes.reverted).toEqual([]);
    expect(revMergeRes.conflicts).toContain(mergeTarget);
    expect(revMergeRes.blocked?.[mergeTarget]).toBe('external-after-claim');
    expect(readFileSync(mergeTarget, 'utf8')).toBe('EXTERNAL_MID_MERGE\n');

    // 2. force revert 经 shadow.revertFile() 的异步 ls-tree 窗口内外部删建：guard.canDelete 必须拦截 rmSync
    const origGit = internal.shadow.git.bind(internal.shadow);
    const rfGate = deferred();
    const rfEntered = deferred();
    let hitRevertFileLsTree = false;
    const gitSpy = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      // 跳过 pathsInTree 的 ['ls-tree', '-r', '-z', ...]，精确命中 revertFile 内的 ['ls-tree', hash, '--', rel]
      if (args[0] === 'ls-tree' && args[1] !== '-r' && args.includes('toctou-force.env')) {
        hitRevertFileLsTree = true;
        rfEntered.resolve();
        await rfGate.promise;
      }
      return origGit(gd, r, args);
    });
    const revForceP = tracker.revert(sid, root, forceTarget, true);
    await rfEntered.promise;
    rmSync(forceTarget, { force: true });
    writeFileSync(forceTarget, 'EXTERNAL_MID_REVERTFILE\n');
    rfGate.resolve();
    const revForceRes = await revForceP;
    gitSpy.mockRestore();

    expect(hitRevertFileLsTree).toBe(true);
    expect(revForceRes.reverted).toEqual([]);
    expect(revForceRes.conflicts).toContain(forceTarget);
    expect(revForceRes.blocked?.[forceTarget]).toBe('external-after-claim');
    expect(readFileSync(forceTarget, 'utf8')).toBe('EXTERNAL_MID_REVERTFILE\n');
  }, 60000);

  it('R6 P1-1：匿名工具终态后不可借 scanTurnEnd 洗白；写盘→首个终态前外部替换（带回执含被忽略与次轮 replace）在终态即拦截并固化保护', async () => {
    const root = join(userData, 'r6-p1-1-anon-preterm');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'anon-aba.env\nanon-late.env\npreterm-ign.env\npreterm-t2.env\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r6-p1-1-s1';

    // 1a. 匿名工具（无 toolCallId）in_progress 写前登记 → 写盘 → noteToolTerminal(undefined, 'completed') → 外部删建 → 同回合取消忽略 → scanTurnEnd
    await tracker.onTurnStart(sid, root);
    const anonAba = join(root, 'anon-aba.env');
    tracker.noteEdit(sid, anonAba, root, { status: 'in_progress' });
    writeFileSync(anonAba, 'AI_ANON\n');
    tracker.noteToolTerminal(sid, undefined, 'completed');
    rmSync(anonAba, { force: true });
    writeFileSync(anonAba, 'EXTERNAL_ANON\n');

    // 1b. 匿名工具 in_progress → 文件未落盘即 noteToolTerminal(undefined, 'completed') 消费凭证 → 外部创建同名文件 → scanTurnEnd 不得补采
    const anonLate = join(root, 'anon-late.env');
    tracker.noteEdit(sid, anonLate, root, { status: 'in_progress' });
    tracker.noteToolTerminal(sid, undefined, 'completed');
    writeFileSync(anonLate, 'EXTERNAL_ANON_LATE\n');

    // 1c. 写盘→首个终态前 ABA（带 full 回执且保持被忽略，不进 verifyReceiptChain 也能在终态即时拦截）
    const pretermIgn = join(root, 'preterm-ign.env');
    tracker.noteEdit(sid, pretermIgn, root, {
      toolCallId: 'pt-1',
      status: 'in_progress',
      receipt: { path: pretermIgn, toolCallId: 'pt-1', kind: 'full', newText: 'AI_PRETERM\n' },
    });
    writeFileSync(pretermIgn, 'AI_PRETERM\n');
    rmSync(pretermIgn, { force: true });
    writeFileSync(pretermIgn, 'EXTERNAL_PRETERM\n');
    tracker.noteToolTerminal(sid, 'pt-1', 'completed');

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(pretermIgn)).toBe(false);
    expect(s.protectedUntracked.has(pretermIgn)).toBe(true);

    // 1d. 次轮 reconfirmedCreatedOwners 带 replace 回执：写盘→终态前外部替换，在终态即时拦截（即使仍被忽略）
    const pretermT2 = join(root, 'preterm-t2.env');
    tracker.noteEdit(sid, pretermT2, root, { toolCallId: 'pt-t1', status: 'in_progress' });
    writeFileSync(pretermT2, 'AI_V1\n');
    tracker.noteEdit(sid, pretermT2, root, { toolCallId: 'pt-t1', status: 'completed' });

    writeFileSync(join(root, '.gitignore'), 'preterm-ign.env\npreterm-t2.env\n');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    expect(s.confirmedCreated.has(anonAba)).toBe(false);
    expect(s.protectedUntracked.has(anonAba)).toBe(true);
    expect(s.confirmedCreated.has(anonLate)).toBe(false);
    expect(s.protectedUntracked.has(anonLate)).toBe(true);
    expect(s.confirmedCreated.has(pretermT2)).toBe(true);

    // Turn 2：编辑 pretermT2，携带 replace 回执，在 noteToolTerminal 前外部替换，再取消忽略
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, pretermT2, root, {
      toolCallId: 'pt-t2',
      status: 'in_progress',
      receipt: { path: pretermT2, toolCallId: 'pt-t2', kind: 'replace', oldText: 'AI_V1', newText: 'AI_V2' },
    });
    writeFileSync(pretermT2, 'AI_V2\n');
    rmSync(pretermT2, { force: true });
    writeFileSync(pretermT2, 'EXTERNAL_PRETERM_T2\n');
    tracker.noteToolTerminal(sid, 'pt-t2', 'completed');
    expect(s.confirmedCreated.has(pretermT2)).toBe(false);
    expect(s.protectedUntracked.has(pretermT2)).toBe(true);

    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    for (const [abs, expected] of [
      [anonAba, 'EXTERNAL_ANON\n'],
      [anonLate, 'EXTERNAL_ANON_LATE\n'],
      [pretermIgn, 'EXTERNAL_PRETERM\n'],
      [pretermT2, 'EXTERNAL_PRETERM_T2\n'],
    ] as const) {
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it('R6 P1-2：apply_patch / unified diff 新建回执在完成前或 scanTurnEnd 出现 mismatch 均固化 protectedUntracked，显式普通/force revert 绝不误删外部文件', async () => {
    const root = join(userData, 'r6-p1-2-created-mismatch');
    mkdirSync(root, { recursive: true });
    const patchAfter = join(root, 'patch-after-mismatch.txt');
    const udiffAfter = join(root, 'udiff-after-mismatch.txt');
    const patchBefore = join(root, 'patch-before-mismatch.txt');
    const patchDup = join(root, 'patch-dup-replay.txt');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r6-p1-2-s1';
    await tracker.onTurnStart(sid, root);

    // 2a. apply_patch Add File 新建成功并收到 completed → 外部删建 → scanTurnEnd 回执校验 mismatch
    writeFileSync(patchAfter, 'AI_PATCH_ADD\n');
    trackToolUpsertAttribution(tracker, sid, root, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'ap-1',
      toolKind: 'edit',
      toolName: 'apply_patch',
      status: 'completed',
      content: {
        patch: ['*** Begin Patch', '*** Add File: patch-after-mismatch.txt', '+AI_PATCH_ADD', '*** End Patch'].join('\n'),
      },
    });
    rmSync(patchAfter, { force: true });
    writeFileSync(patchAfter, 'EXTERNAL_PATCH_AFTER\n');

    // 2b. unified diff /dev/null 新建成功并收到 completed → 外部删建 → scanTurnEnd 回执校验 mismatch
    writeFileSync(udiffAfter, 'AI_UDIFF_ADD\n');
    trackToolUpsertAttribution(tracker, sid, root, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'ud-1',
      toolKind: 'edit',
      toolName: 'Edit',
      status: 'completed',
      content: {
        patch: ['--- /dev/null', '+++ b/udiff-after-mismatch.txt', '@@ -0,0 +1 @@', '+AI_UDIFF_ADD'].join('\n'),
      },
    });
    rmSync(udiffAfter, { force: true });
    writeFileSync(udiffAfter, 'EXTERNAL_UDIFF_AFTER\n');

    // 2c. apply_patch Add File 收到 completed 前外部已替换磁盘内容：在 completed 即拒绝授予 confirmedCreated 并写入 protectedUntracked
    writeFileSync(patchBefore, 'EXTERNAL_PATCH_BEFORE\n');
    trackToolUpsertAttribution(tracker, sid, root, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'ap-2',
      toolKind: 'edit',
      toolName: 'apply_patch',
      status: 'completed',
      content: {
        patch: ['*** Begin Patch', '*** Add File: patch-before-mismatch.txt', '+AI_PATCH_BEFORE', '*** End Patch'].join('\n'),
      },
    });
    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(patchBefore)).toBe(false);
    expect(s.protectedUntracked.has(patchBefore)).toBe(true);

    // 2d. apply_patch completed 成功后外部删建为不同内容，随后重放重复 completed 帧：绝不洗白外部文件
    writeFileSync(patchDup, 'AI_DUP\n');
    const dupEvent = {
      type: 'tool.upsert' as const,
      turnId: 1,
      toolCallId: 'ap-dup',
      toolKind: 'edit' as const,
      toolName: 'apply_patch',
      status: 'completed' as const,
      content: {
        patch: ['*** Begin Patch', '*** Add File: patch-dup-replay.txt', '+AI_DUP', '*** End Patch'].join('\n'),
      },
    };
    trackToolUpsertAttribution(tracker, sid, root, dupEvent);
    expect(s.confirmedCreated.has(patchDup)).toBe(true);
    rmSync(patchDup, { force: true });
    writeFileSync(patchDup, 'EXTERNAL_DUP\n');
    trackToolUpsertAttribution(tracker, sid, root, dupEvent);
    expect(s.confirmedCreated.has(patchDup)).toBe(false);
    expect(s.protectedUntracked.has(patchDup)).toBe(true);

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    for (const [abs, expected] of [
      [patchAfter, 'EXTERNAL_PATCH_AFTER\n'],
      [udiffAfter, 'EXTERNAL_UDIFF_AFTER\n'],
      [patchBefore, 'EXTERNAL_PATCH_BEFORE\n'],
      [patchDup, 'EXTERNAL_DUP\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      const rNormal = await tracker.revert(sid, root, abs, false);
      expect(rNormal.reverted).toEqual([]);
      expect(rNormal.conflicts).toContain(abs);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
      const rForce = await tracker.revert(sid, root, abs, true);
      expect(rForce.reverted).toEqual([]);
      expect(rForce.conflicts).toContain(abs);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it('R6 P1-3：写回侧 TOCTOU 闭环 —— 起点无文件（expectedIdentity=null）时 merge3 期间与直接 revertFile cat-file 期间外部新建均不被覆盖', async () => {
    const root = join(userData, 'r6-p1-3-write-toctou');
    mkdirSync(root, { recursive: true });
    const mergeRevFile = join(root, 'merge-revert-del.txt');
    const mergeUndoFile = join(root, 'merge-undo-del.txt');
    const directRevFile = join(root, 'direct-revert-del.txt');
    const directUndoFile = join(root, 'direct-undo-del.txt');
    writeFileSync(mergeRevFile, 'BASE_MERGE_REV\n');
    writeFileSync(mergeUndoFile, 'BASE_MERGE_UNDO\n');
    writeFileSync(directRevFile, 'BASE_DIRECT_REV\n');
    writeFileSync(directUndoFile, 'BASE_DIRECT_UNDO\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 1a. 有回合路径（mergeTurnsOut → expectedIdentity=null）：runRevert 在 merge3 期间外部新建同名文件
    const sid1a = 'r6-p1-3-merge-rev';
    await tracker.onTurnStart(sid1a, root);
    rmSync(mergeRevFile, { force: true });
    tracker.noteEdit(sid1a, mergeRevFile, root, { toolCallId: 'del-1', status: 'completed' });
    tracker.noteTurnEnded(sid1a);
    await tracker.scanTurnEnd(sid1a, root);

    const origMerge3 = internal.shadow.merge3.bind(internal.shadow);
    const gate1 = deferred();
    const entered1 = deferred();
    const spy1 = vi.spyOn(internal.shadow, 'merge3').mockImplementationOnce(async (cur, bse, oth) => {
      entered1.resolve();
      await gate1.promise;
      return origMerge3(cur, bse, oth);
    });
    const revP = tracker.revert(sid1a, root, mergeRevFile, false);
    await entered1.promise;
    writeFileSync(mergeRevFile, 'EXTERNAL_NEW_DURING_REVERT_MERGE\n');
    gate1.resolve();
    const revRes = await revP;
    spy1.mockRestore();

    expect(revRes.reverted).toEqual([]);
    expect(revRes.conflicts).toContain(mergeRevFile);
    expect(revRes.blocked?.[mergeRevFile]).toBe('external-after-claim');
    expect(readFileSync(mergeRevFile, 'utf8')).toBe('EXTERNAL_NEW_DURING_REVERT_MERGE\n');

    // 1b. 有回合路径（mergeTurnsOut → expectedIdentity=null）：runUndoRevert 在 merge3 期间外部新建同名文件
    const sid1b = 'r6-p1-3-merge-undo';
    await tracker.markPrompt(sid1b, root, 'm-merge');
    await tracker.onTurnStart(sid1b, root);
    rmSync(mergeUndoFile, { force: true });
    tracker.noteEdit(sid1b, mergeUndoFile, root, { toolCallId: 'del-2', status: 'completed' });
    tracker.noteTurnEnded(sid1b);
    await tracker.scanTurnEnd(sid1b, root);

    const gate2 = deferred();
    const entered2 = deferred();
    const spy2 = vi.spyOn(internal.shadow, 'merge3').mockImplementationOnce(async (cur, bse, oth) => {
      entered2.resolve();
      await gate2.promise;
      return origMerge3(cur, bse, oth);
    });
    const undoP = tracker.undoRevert(sid1b, root, 'm-merge');
    await entered2.promise;
    writeFileSync(mergeUndoFile, 'EXTERNAL_NEW_DURING_UNDO_MERGE\n');
    gate2.resolve();
    const undoRes = await undoP;
    spy2.mockRestore();

    expect(undoRes.conflicts).toContain(mergeUndoFile);
    expect(undoRes.blocked?.[mergeUndoFile]).toBe('external-after-claim');
    expect(readFileSync(mergeUndoFile, 'utf8')).toBe('EXTERNAL_NEW_DURING_UNDO_MERGE\n');

    // 2a. 无回合直接 revertFile 分支（旧台账无 turns）：runRevert 在 cat-file 期间外部新建同名文件
    const sid2a = 'r6-p1-3-direct-rev';
    await tracker.onTurnStart(sid2a, root);
    rmSync(directRevFile, { force: true });
    tracker.noteEdit(sid2a, directRevFile, root, { toolCallId: 'ddel-1', status: 'completed' });
    tracker.noteTurnEnded(sid2a);
    await tracker.scanTurnEnd(sid2a, root);
    internal.sessions.get(sid2a)!.turns = [];

    const origGit = internal.shadow.git.bind(internal.shadow);
    const origRevertFile = (internal.shadow as unknown as { revertFile: (...a: unknown[]) => Promise<boolean> }).revertFile.bind(internal.shadow);
    const gate3 = deferred();
    const entered3 = deferred();
    let inRevertFileRev = false;
    let hitCatFileRev = false;
    const rfSpy3 = vi
      .spyOn(internal.shadow as unknown as { revertFile: (...a: unknown[]) => Promise<boolean> }, 'revertFile')
      .mockImplementation(async (...args: unknown[]) => {
        inRevertFileRev = true;
        try {
          return await origRevertFile(...args);
        } finally {
          inRevertFileRev = false;
        }
      });
    const gitSpy3 = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      if (inRevertFileRev && !hitCatFileRev && args[0] === 'cat-file' && args[1] === '-e' && args[2]?.endsWith('^{tree}')) {
        hitCatFileRev = true;
        entered3.resolve();
        await gate3.promise;
      }
      return origGit(gd, r, args);
    });
    const directRevP = tracker.revert(sid2a, root, directRevFile, false);
    await entered3.promise;
    writeFileSync(directRevFile, 'EXTERNAL_NEW_DURING_DIRECT_REVERT\n');
    gate3.resolve();
    const directRevRes = await directRevP;
    gitSpy3.mockRestore();
    rfSpy3.mockRestore();

    expect(hitCatFileRev).toBe(true);
    expect(directRevRes.reverted).toEqual([]);
    expect(directRevRes.conflicts).toContain(directRevFile);
    expect(directRevRes.blocked?.[directRevFile]).toBe('external-after-claim');
    expect(readFileSync(directRevFile, 'utf8')).toBe('EXTERNAL_NEW_DURING_DIRECT_REVERT\n');

    // 2b. 无回合直接 revertFile 分支（旧台账无 turns）：runUndoRevert 在 cat-file 期间外部新建同名文件
    const sid2b = 'r6-p1-3-direct-undo';
    await tracker.markPrompt(sid2b, root, 'm-direct');
    await tracker.onTurnStart(sid2b, root);
    rmSync(directUndoFile, { force: true });
    tracker.noteEdit(sid2b, directUndoFile, root, { toolCallId: 'ddel-2', status: 'completed' });
    tracker.noteTurnEnded(sid2b);
    await tracker.scanTurnEnd(sid2b, root);
    internal.sessions.get(sid2b)!.turns = [];

    const gate4 = deferred();
    const entered4 = deferred();
    let inRevertFileUndo = false;
    let hitCatFileUndo = false;
    const rfSpy4 = vi
      .spyOn(internal.shadow as unknown as { revertFile: (...a: unknown[]) => Promise<boolean> }, 'revertFile')
      .mockImplementation(async (...args: unknown[]) => {
        inRevertFileUndo = true;
        try {
          return await origRevertFile(...args);
        } finally {
          inRevertFileUndo = false;
        }
      });
    const gitSpy4 = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      if (inRevertFileUndo && !hitCatFileUndo && args[0] === 'cat-file' && args[1] === '-e' && args[2]?.endsWith('^{tree}')) {
        hitCatFileUndo = true;
        entered4.resolve();
        await gate4.promise;
      }
      return origGit(gd, r, args);
    });
    const directUndoP = tracker.undoRevert(sid2b, root, 'm-direct');
    await entered4.promise;
    writeFileSync(directUndoFile, 'EXTERNAL_NEW_DURING_DIRECT_UNDO\n');
    gate4.resolve();
    const directUndoRes = await directUndoP;
    gitSpy4.mockRestore();
    rfSpy4.mockRestore();

    expect(hitCatFileUndo).toBe(true);
    expect(directUndoRes.conflicts).toContain(directUndoFile);
    expect(directUndoRes.blocked?.[directUndoFile]).toBe('external-after-claim');
    expect(readFileSync(directUndoFile, 'utf8')).toBe('EXTERNAL_NEW_DURING_DIRECT_UNDO\n');
  }, 60000);

  it('R6 P1-4：赛马冲突自动复原 rollbackRevertedFiles 绝不覆盖外部重建文件，也不得重赋 confirmedCreated（覆盖合并期间与复原 cat-file 期间双窗口）', async () => {
    const root = join(userData, 'r6-p1-4-race-rollback');
    mkdirSync(root, { recursive: true });
    const fileA = join(root, 'race-a-created.txt');
    const fileC = join(root, 'race-c-created.txt');
    const fileB = join(root, 'race-b-conflict.txt');
    writeFileSync(fileB, 'line1\nline2\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r6-p1-4-builder';
    const hostSid = 'r6-p1-4-host';
    await tracker.onTurnStart(sid, root);

    // AI 新建 fileA、fileC（confirmedCreated）并修改 fileB；顺序登记确保 runRevert 先删 A/C 再合并 B
    tracker.noteEdit(sid, fileA, root, { toolCallId: 'ra-1', status: 'in_progress' });
    writeFileSync(fileA, 'AI_RACE_A\n');
    tracker.noteEdit(sid, fileA, root, { toolCallId: 'ra-1', status: 'completed' });

    tracker.noteEdit(sid, fileC, root, { toolCallId: 'rc-1', status: 'in_progress' });
    writeFileSync(fileC, 'AI_RACE_C\n');
    tracker.noteEdit(sid, fileC, root, { toolCallId: 'rc-1', status: 'completed' });

    writeFileSync(fileB, 'AI_RACE_B_EDIT\nline2\n');
    tracker.noteEdit(sid, fileB, root, { toolCallId: 'rb-1', status: 'completed' });

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 制造 fileB 的三方合并冲突
    writeFileSync(fileB, 'USER_RACE_B_CONFLICT\nline2\n');

    const origMerge3 = internal.shadow.merge3.bind(internal.shadow);
    const origGit = internal.shadow.git.bind(internal.shadow);
    let sawDeletedABeforeRecreate = false;
    let recreatedCDuringRollback = false;
    let rollbackPhase = false;

    const mergeSpy = vi.spyOn(internal.shadow, 'merge3').mockImplementation(async (cur, bse, oth) => {
      if (cur.includes('USER_RACE_B_CONFLICT')) {
        // 窗口 1：fileA 与 fileC 已被本轮 runRevert 删除，此时外部重建 fileA
        sawDeletedABeforeRecreate = !existsSync(fileA) && !existsSync(fileC);
        writeFileSync(fileA, 'EXTERNAL_REBORN_RACE_A\n');
        rollbackPhase = true;
      }
      return origMerge3(cur, bse, oth);
    });
    const gitSpy = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      // 窗口 2：进入 rollbackRevertedFiles 对 fileC 执行 cat-file 时外部重建 fileC，验证 revertFile 内 guard.canOverwrite
      if (rollbackPhase && !recreatedCDuringRollback && args[0] === 'cat-file' && args[1] === '-e' && args[2]?.endsWith('^{tree}')) {
        recreatedCDuringRollback = true;
        writeFileSync(fileC, 'EXTERNAL_REBORN_RACE_C\n');
      }
      return origGit(gd, r, args);
    });

    const raceRes = await tracker.revertSessionsToBaseline([sid], root, hostSid);
    mergeSpy.mockRestore();
    gitSpy.mockRestore();

    expect(sawDeletedABeforeRecreate).toBe(true);
    expect(recreatedCDuringRollback).toBe(true);
    expect(raceRes.reverted).toBe(false);
    expect(raceRes.reason).toBe('conflict');
    expect(raceRes.revertedFiles).toContain(fileA);
    expect(raceRes.revertedFiles).toContain(fileC);

    // 两个外部重建文件均完好未被 safetyHash 覆盖，且不得恢复 confirmedCreated / confirmedCreatedMeta / touched
    expect(readFileSync(fileA, 'utf8')).toBe('EXTERNAL_REBORN_RACE_A\n');
    expect(readFileSync(fileC, 'utf8')).toBe('EXTERNAL_REBORN_RACE_C\n');
    const s = internal.sessions.get(sid)!;
    for (const f of [fileA, fileC]) {
      expect(s.confirmedCreated.has(f)).toBe(false);
      expect(s.confirmedCreatedMeta.has(f)).toBe(false);
      expect(s.touched.has(f)).toBe(false);
      expect(s.protectedUntracked.has(f)).toBe(true);
    }

    // 随后宿主会话执行 undoLastRevert 或显式 force revert，均不得覆盖或删除两个外部文件
    await tracker.undoLastRevert(hostSid, root);
    expect(readFileSync(fileA, 'utf8')).toBe('EXTERNAL_REBORN_RACE_A\n');
    expect(readFileSync(fileC, 'utf8')).toBe('EXTERNAL_REBORN_RACE_C\n');
    expect((await tracker.revert(sid, root, fileA, true)).reverted).toEqual([]);
    expect((await tracker.revert(sid, root, fileC, true)).reverted).toEqual([]);
    expect(readFileSync(fileA, 'utf8')).toBe('EXTERNAL_REBORN_RACE_A\n');
    expect(readFileSync(fileC, 'utf8')).toBe('EXTERNAL_REBORN_RACE_C\n');
  }, 60000);

  it('R6 P2-5：已确认新建文件在次轮同一工具重复流式 in_progress（落盘后重放）不得误判 ABA，合法回退仍可正常删盘', async () => {
    const root = join(userData, 'r6-p2-5-streaming-reconf');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'stream-reconf.env\n');
    const target = join(root, 'stream-reconf.env');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r6-p2-5-s1';

    // Turn 1：AI 合法新建被忽略文件
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, target, root, { toolCallId: 'st-1', status: 'in_progress' });
    writeFileSync(target, 'STREAM_V1\n');
    tracker.noteEdit(sid, target, root, { toolCallId: 'st-1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(target)).toBe(true);
    expect(s.protectedUntracked.has(target)).toBe(false);

    // Turn 2：同一工具先发首个 in_progress（复核通过）→ 写盘修改 → 再发重复流式 in_progress → completed
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, target, root, { toolCallId: 'st-2', status: 'in_progress' });
    writeFileSync(target, 'STREAM_V2\n');
    tracker.noteEdit(sid, target, root, { toolCallId: 'st-2', status: 'in_progress' });
    expect(s.confirmedCreated.has(target)).toBe(true);
    expect(s.protectedUntracked.has(target)).toBe(false);

    tracker.noteEdit(sid, target, root, { toolCallId: 'st-2', status: 'completed' });
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    expect(s.confirmedCreated.has(target)).toBe(true);
    expect(s.protectedUntracked.has(target)).toBe(false);
    const rev = await tracker.revert(sid, root, target, false);
    expect(rev.reverted).toEqual([target]);
    expect(existsSync(target)).toBe(false);
  }, 60000);

  it('R7 P1-1：opaqueWrites / shellNamed 不跳过新建回执核验，unknown  verdict 与无终态补采同样 fail-closed 拦截外部替换', async () => {
    const root = join(userData, 'r7-p1-1-opaque-unknown');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, '.gitignore'),
      'opaque-aba.env\nshell-aba.env\nunk-ambig.env\nunk-badpatch.env\nnoterm-ign.env\n',
    );

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r7-p1-1-s1';

    // 先为 unk-ambig.env 建立 Turn 1 合法新建（含两处重复词，便于 Turn 2 触发 ambiguous-replace -> unknown）
    const unkAmbig = join(root, 'unk-ambig.env');
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, unkAmbig, root, {
      toolCallId: 'ua-t1',
      status: 'in_progress',
      receipt: { path: unkAmbig, toolCallId: 'ua-t1', kind: 'full', newText: 'DUP\nDUP\n' },
    });
    writeFileSync(unkAmbig, 'DUP\nDUP\n');
    tracker.noteEdit(sid, unkAmbig, root, { toolCallId: 'ua-t1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(unkAmbig)).toBe(true);

    // Turn 2：同回合同时触发 noteOpaqueWrite 与 noteShellPaths，验证均不能跳过或放行 unknown 回执
    await tracker.onTurnStart(sid, root);

    // 1a. 被忽略新建文件 + full 回执 + noteOpaqueWrite + 外部删建 + completed
    const opaqueAba = join(root, 'opaque-aba.env');
    tracker.noteEdit(sid, opaqueAba, root, {
      toolCallId: 'op-1',
      status: 'in_progress',
      receipt: { path: opaqueAba, toolCallId: 'op-1', kind: 'full', newText: 'AI_OPAQUE\n' },
    });
    writeFileSync(opaqueAba, 'AI_OPAQUE\n');
    tracker.noteOpaqueWrite(sid);
    rmSync(opaqueAba, { force: true });
    writeFileSync(opaqueAba, 'EXTERNAL_OPAQUE\n');
    tracker.noteEdit(sid, opaqueAba, root, { toolCallId: 'op-1', status: 'completed' });
    expect(s.confirmedCreated.has(opaqueAba)).toBe(false);
    expect(s.protectedUntracked.has(opaqueAba)).toBe(true);

    // 1b. 被忽略新建文件 + full 回执 + 同路径 noteShellPaths + 外部删建 + noteToolTerminal('completed')
    const shellAba = join(root, 'shell-aba.env');
    tracker.noteEdit(sid, shellAba, root, {
      toolCallId: 'sh-1',
      status: 'in_progress',
      receipt: { path: shellAba, toolCallId: 'sh-1', kind: 'full', newText: 'AI_SH\n' },
    });
    writeFileSync(shellAba, 'AI_SH\n');
    tracker.noteShellPaths(sid, [shellAba], root, { toolCallId: 'sh-cmd' });
    rmSync(shellAba, { force: true });
    writeFileSync(shellAba, 'EXTERNAL_SH\n');
    tracker.noteToolTerminal(sid, 'sh-1', 'completed');
    expect(s.confirmedCreated.has(shellAba)).toBe(false);
    expect(s.protectedUntracked.has(shellAba)).toBe(true);

    // 1c. 次轮 replace 回执出现两次匹配（ambiguous-replace -> unknown）且外部替换 → 绝不落签洗白
    tracker.noteEdit(sid, unkAmbig, root, {
      toolCallId: 'ua-t2',
      status: 'in_progress',
      receipt: { path: unkAmbig, toolCallId: 'ua-t2', kind: 'replace', oldText: 'DUP', newText: 'AI_REPL' },
    });
    rmSync(unkAmbig, { force: true });
    writeFileSync(unkAmbig, 'EXTERNAL_AMBIG\n');
    tracker.noteToolTerminal(sid, 'ua-t2', 'completed');
    expect(s.confirmedCreated.has(unkAmbig)).toBe(false);
    expect(s.protectedUntracked.has(unkAmbig)).toBe(true);

    // 1d. created:true 的补丁无法应用（patch-unapplicable -> unknown）→ 绝不授予 confirmedCreated
    const unkBadPatch = join(root, 'unk-badpatch.env');
    writeFileSync(unkBadPatch, 'EXTERNAL_BADPATCH\n');
    tracker.noteEdit(sid, unkBadPatch, root, {
      toolCallId: 'bp-1',
      status: 'completed',
      receipt: {
        path: unkBadPatch,
        toolCallId: 'bp-1',
        kind: 'patch',
        newText: '',
        patch: '@@ -10,1 +10,1 @@\n-nonexistent\n+added\n',
        created: true,
      },
    });
    expect(s.confirmedCreated.has(unkBadPatch)).toBe(false);
    expect(s.protectedUntracked.has(unkBadPatch)).toBe(true);

    // 1e. 无终态帧（仅 in_progress 带 full 回执）+ 外部替换：scanTurnEnd 补采前同样核验回执（覆盖 ignored 与可见+opaque 双路）
    const noTermIgn = join(root, 'noterm-ign.env');
    tracker.noteEdit(sid, noTermIgn, root, {
      toolCallId: 'nt-ign',
      status: 'in_progress',
      receipt: { path: noTermIgn, toolCallId: 'nt-ign', kind: 'full', newText: 'AI_NT_IGN\n' },
    });
    writeFileSync(noTermIgn, 'EXTERNAL_NT_IGN\n');

    const noTermVis = join(root, 'noterm-vis.txt');
    tracker.noteEdit(sid, noTermVis, root, {
      toolCallId: 'nt-vis',
      status: 'in_progress',
      receipt: { path: noTermVis, toolCallId: 'nt-vis', kind: 'full', newText: 'AI_NT_VIS\n' },
    });
    writeFileSync(noTermVis, 'EXTERNAL_NT_VIS\n');

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // Turn 3：全部取消忽略并扫描，验证普通 revert 与 force revert 均无法误删这 6 个外部文件
    await tracker.onTurnStart(sid, root);
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    for (const [abs, expected] of [
      [opaqueAba, 'EXTERNAL_OPAQUE\n'],
      [shellAba, 'EXTERNAL_SH\n'],
      [unkAmbig, 'EXTERNAL_AMBIG\n'],
      [unkBadPatch, 'EXTERNAL_BADPATCH\n'],
      [noTermIgn, 'EXTERNAL_NT_IGN\n'],
      [noTermVis, 'EXTERNAL_NT_VIS\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it('R7 P1-2：工具终态晚于 turn.ended 到达（含下一回合已启动与迟到 noteEdit）时准确消费闭合回合创建凭证，绝不洗白外部替换', async () => {
    const root = join(userData, 'r7-p1-2-late-terminal');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, '.gitignore'),
      'late-after.env\nlate-t2-open.env\nlate-before.env\nlate-edit.env\n',
    );

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r7-p1-2-s1';

    // Turn 1：创建 4 个被忽略文件（均尚未收到终态即先 noteTurnEnded）
    await tracker.onTurnStart(sid, root);
    const lateAfter = join(root, 'late-after.env');
    const lateT2Open = join(root, 'late-t2-open.env');
    const lateBefore = join(root, 'late-before.env');
    const lateEdit = join(root, 'late-edit.env');

    tracker.noteEdit(sid, lateAfter, root, {
      toolCallId: 'lt-after',
      status: 'in_progress',
      receipt: { path: lateAfter, toolCallId: 'lt-after', kind: 'full', newText: 'AI_AFTER\n' },
    });
    writeFileSync(lateAfter, 'AI_AFTER\n');

    tracker.noteEdit(sid, lateT2Open, root, {
      toolCallId: 'lt-t2',
      status: 'in_progress',
      receipt: { path: lateT2Open, toolCallId: 'lt-t2', kind: 'full', newText: 'AI_T2\n' },
    });
    writeFileSync(lateT2Open, 'AI_T2\n');

    tracker.noteEdit(sid, lateBefore, root, {
      toolCallId: 'lt-before',
      status: 'in_progress',
      receipt: { path: lateBefore, toolCallId: 'lt-before', kind: 'full', newText: 'AI_BEFORE\n' },
    });
    writeFileSync(lateBefore, 'AI_BEFORE\n');

    // 无回执文件：迟到 noteEdit('completed') 同样必须消费闭合回合凭证并立即采下 AI 身份
    tracker.noteEdit(sid, lateEdit, root, { toolCallId: 'lt-edit', status: 'in_progress' });
    writeFileSync(lateEdit, 'AI_EDIT\n');

    // 先闭合 Turn 1（pending 进入 closedPendings，无当前 open pending）
    tracker.noteTurnEnded(sid);

    // 2a. 闭合后先到达 noteToolTerminal('completed')（采下 AI_AFTER 身份并消费凭证）→ 随后外部删建
    tracker.noteToolTerminal(sid, 'lt-after', 'completed');
    rmSync(lateAfter, { force: true });
    writeFileSync(lateAfter, 'EXTERNAL_AFTER\n');

    // 2b. 闭合后外部先替换 → 再到达迟到 noteToolTerminal('completed')（回执核验当场拒绝）
    rmSync(lateBefore, { force: true });
    writeFileSync(lateBefore, 'EXTERNAL_BEFORE\n');
    tracker.noteToolTerminal(sid, 'lt-before', 'completed');

    // 2c. 闭合后迟到 noteEdit('completed') 采下 AI_EDIT 身份 → 随后外部删建
    tracker.noteEdit(sid, lateEdit, root, { toolCallId: 'lt-edit', status: 'completed' });
    rmSync(lateEdit, { force: true });
    writeFileSync(lateEdit, 'EXTERNAL_EDIT\n');

    // 2d. 下一回合（Turn 2）先启动安装新 pending，再到达 Turn 1 的迟到 noteToolTerminal('completed') → 仍精准命中 Turn 1 闭合缓冲
    await tracker.onTurnStart(sid, root);
    tracker.noteToolTerminal(sid, 'lt-t2', 'completed');
    rmSync(lateT2Open, { force: true });
    writeFileSync(lateT2Open, 'EXTERNAL_T2_OPEN\n');

    // 扫描 Turn 1
    await tracker.scanTurnEnd(sid, root);
    // 取消忽略并闭合扫描 Turn 2
    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    for (const [abs, expected] of [
      [lateAfter, 'EXTERNAL_AFTER\n'],
      [lateT2Open, 'EXTERNAL_T2_OPEN\n'],
      [lateBefore, 'EXTERNAL_BEFORE\n'],
      [lateEdit, 'EXTERNAL_EDIT\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it('R7 P1-3：mismatch 命中的新建文件即使走 keepAsE3 分支也必须清除新建凭证并固化 protectedUntracked，禁止补采与 force revert 误删', async () => {
    const root = join(userData, 'r7-p1-3-keep-e3');
    mkdirSync(root, { recursive: true });
    const target = join(root, 'e3-new-mismatch.txt');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r7-p1-3-s1';
    await tracker.onTurnStart(sid, root);

    // 可见新文件携带 Add File 新建回执（仅 in_progress 不发终态，保留 pendingCreateStampOwners）
    tracker.noteEdit(sid, target, root, {
      toolCallId: 'ap-e3',
      status: 'in_progress',
      receipt: {
        path: target,
        toolCallId: 'ap-e3',
        kind: 'full',
        newText: 'AI_PREDICTED\n',
        allowNoTrailingNewline: true,
        created: true,
      },
    });
    // 同路径叠加 shell 窗口与具名路径，使 scanTurnEnd 命中 keepAsE3=true
    tracker.noteFileCapable(sid, 'sh-e3', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [target], root, { toolCallId: 'sh-e3' });
    writeFileSync(target, 'EXTERNAL_E3_CONTENT\n');
    tracker.noteFileCapable(sid, 'sh-e3', 'completed', 'shell');

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(target)).toBe(false);
    expect(s.confirmedCreatedMeta.has(target)).toBe(false);
    expect(s.protectedUntracked.has(target)).toBe(true);

    // 普通 revert 与 force revert 均必须拦截，不得删除外部文件
    const rNormal = await tracker.revert(sid, root, target, false);
    expect(rNormal.reverted).toEqual([]);
    expect(rNormal.conflicts).toContain(target);
    expect(readFileSync(target, 'utf8')).toBe('EXTERNAL_E3_CONTENT\n');

    const rForce = await tracker.revert(sid, root, target, true);
    expect(rForce.reverted).toEqual([]);
    expect(rForce.conflicts).toContain(target);
    expect(readFileSync(target, 'utf8')).toBe('EXTERNAL_E3_CONTENT\n');
  }, 60000);

  it('R7 P1-4：ShadowGit.revertFile 消除异步 git checkout 覆盖窗口 —— 最后一个异步调用 cat-file blob 期间外部新建文件，同步 canOverwrite 拦截且绝不调 checkout', async () => {
    const root = join(userData, 'r7-p1-4-no-checkout-window');
    mkdirSync(root, { recursive: true });
    const directRevFile = join(root, 'blob-window-rev.txt');
    const directUndoFile = join(root, 'blob-window-undo.txt');
    const raceCreated = join(root, 'blob-window-race-a.txt');
    const raceConflict = join(root, 'blob-window-race-b.txt');
    writeFileSync(directRevFile, 'BASE_REV\n');
    writeFileSync(directUndoFile, 'BASE_UNDO\n');
    writeFileSync(raceConflict, 'line1\nline2\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 4a. 直接 runRevert（无 turns 旧台账）在 cat-file blob 窗口内外部新建
    const sidRev = 'r7-p1-4-rev';
    await tracker.onTurnStart(sidRev, root);
    rmSync(directRevFile, { force: true });
    tracker.noteEdit(sidRev, directRevFile, root, { toolCallId: 'r4a', status: 'completed' });
    tracker.noteTurnEnded(sidRev);
    await tracker.scanTurnEnd(sidRev, root);
    internal.sessions.get(sidRev)!.turns = [];

    const origGit = internal.shadow.git.bind(internal.shadow);
    const origGitBuffer = internal.shadow.gitBuffer.bind(internal.shadow);
    let sawCheckout = false;
    const gitNoCheckoutSpy = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      if (args[0] === 'checkout') sawCheckout = true;
      return origGit(gd, r, args);
    });

    const gateA = deferred();
    const enteredA = deferred();
    let hitBlobA = false;
    const bufSpyA = vi.spyOn(internal.shadow, 'gitBuffer').mockImplementation(async (gd, r, args) => {
      if (!hitBlobA && args[0] === 'cat-file' && args[1] === 'blob') {
        hitBlobA = true;
        enteredA.resolve();
        await gateA.promise;
      }
      return origGitBuffer(gd, r, args);
    });
    const pRev = tracker.revert(sidRev, root, directRevFile, false);
    await enteredA.promise;
    writeFileSync(directRevFile, 'EXTERNAL_DURING_BLOB_REV\n');
    gateA.resolve();
    const resRev = await pRev;
    bufSpyA.mockRestore();

    expect(hitBlobA).toBe(true);
    expect(sawCheckout).toBe(false);
    expect(resRev.reverted).toEqual([]);
    expect(resRev.conflicts).toContain(directRevFile);
    expect(resRev.blocked?.[directRevFile]).toBe('external-after-claim');
    expect(readFileSync(directRevFile, 'utf8')).toBe('EXTERNAL_DURING_BLOB_REV\n');

    // 4b. 直接 runUndoRevert（无 turns 旧台账）在 cat-file blob 窗口内外部新建
    const sidUndo = 'r7-p1-4-undo';
    await tracker.markPrompt(sidUndo, root, 'm-r7-blob');
    await tracker.onTurnStart(sidUndo, root);
    rmSync(directUndoFile, { force: true });
    tracker.noteEdit(sidUndo, directUndoFile, root, { toolCallId: 'r4b', status: 'completed' });
    tracker.noteTurnEnded(sidUndo);
    await tracker.scanTurnEnd(sidUndo, root);
    internal.sessions.get(sidUndo)!.turns = [];

    const gateB = deferred();
    const enteredB = deferred();
    let hitBlobB = false;
    const bufSpyB = vi.spyOn(internal.shadow, 'gitBuffer').mockImplementation(async (gd, r, args) => {
      if (!hitBlobB && args[0] === 'cat-file' && args[1] === 'blob') {
        hitBlobB = true;
        enteredB.resolve();
        await gateB.promise;
      }
      return origGitBuffer(gd, r, args);
    });
    const pUndo = tracker.undoRevert(sidUndo, root, 'm-r7-blob');
    await enteredB.promise;
    writeFileSync(directUndoFile, 'EXTERNAL_DURING_BLOB_UNDO\n');
    gateB.resolve();
    const resUndo = await pUndo;
    bufSpyB.mockRestore();

    expect(hitBlobB).toBe(true);
    expect(sawCheckout).toBe(false);
    expect(resUndo.conflicts).toContain(directUndoFile);
    expect(resUndo.blocked?.[directUndoFile]).toBe('external-after-claim');
    expect(readFileSync(directUndoFile, 'utf8')).toBe('EXTERNAL_DURING_BLOB_UNDO\n');

    // 4c. 赛马 rollbackRevertedFiles 在 cat-file blob 窗口内外部重建已删文件
    const sidRace = 'r7-p1-4-race';
    const hostRace = 'r7-p1-4-race-host';
    await tracker.onTurnStart(sidRace, root);
    tracker.noteEdit(sidRace, raceCreated, root, { toolCallId: 'rr-a', status: 'in_progress' });
    writeFileSync(raceCreated, 'AI_RACE_BLOB\n');
    tracker.noteEdit(sidRace, raceCreated, root, { toolCallId: 'rr-a', status: 'completed' });
    writeFileSync(raceConflict, 'AI_CONFLICT_LINE\nline2\n');
    tracker.noteEdit(sidRace, raceConflict, root, { toolCallId: 'rr-b', status: 'completed' });
    tracker.noteTurnEnded(sidRace);
    await tracker.scanTurnEnd(sidRace, root);
    writeFileSync(raceConflict, 'USER_CONFLICT_LINE\nline2\n');

    let hitRaceBlob = false;
    const bufSpyC = vi.spyOn(internal.shadow, 'gitBuffer').mockImplementation(async (gd, r, args) => {
      if (!hitRaceBlob && args[0] === 'cat-file' && args[1] === 'blob') {
        hitRaceBlob = true;
        writeFileSync(raceCreated, 'EXTERNAL_DURING_RACE_BLOB\n');
      }
      return origGitBuffer(gd, r, args);
    });
    const raceRes = await tracker.revertSessionsToBaseline([sidRace], root, hostRace);
    bufSpyC.mockRestore();
    gitNoCheckoutSpy.mockRestore();

    expect(hitRaceBlob).toBe(true);
    expect(sawCheckout).toBe(false);
    expect(raceRes.reverted).toBe(false);
    expect(raceRes.reason).toBe('conflict');
    expect(raceRes.revertedFiles).toContain(raceCreated);
    expect(readFileSync(raceCreated, 'utf8')).toBe('EXTERNAL_DURING_RACE_BLOB\n');
    const raceState = internal.sessions.get(sidRace)!;
    expect(raceState.confirmedCreated.has(raceCreated)).toBe(false);
    expect(raceState.protectedUntracked.has(raceCreated)).toBe(true);
  }, 60000);

  it('R7 P1-5：多文件 undoLastRevert 入口级采集初始现盘状态，前一文件异步恢复期间外部修改后一非删除文件绝不被覆盖', async () => {
    const root = join(userData, 'r7-p1-5-undo-last-multi');
    mkdirSync(root, { recursive: true });
    const fileA = join(root, 'multi-a.txt');
    const fileB = join(root, 'multi-b.txt');
    writeFileSync(fileA, 'BASE_A\n');
    writeFileSync(fileB, 'BASE_B\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r7-p1-5-s1';
    await tracker.onTurnStart(sid, root);
    writeFileSync(fileA, 'AI_A\n');
    tracker.noteEdit(sid, fileA, root, { toolCallId: 'ma-1', status: 'completed' });
    writeFileSync(fileB, 'AI_B\n');
    tracker.noteEdit(sid, fileB, root, { toolCallId: 'mb-1', status: 'completed' });
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 先将两个非删除文件都回退回基线（均留在盘上）
    const rev = await tracker.revert(sid, root, undefined, false);
    expect(rev.reverted).toEqual([fileA, fileB]);
    expect(readFileSync(fileA, 'utf8')).toBe('BASE_A\n');
    expect(readFileSync(fileB, 'utf8')).toBe('BASE_B\n');

    // 开始 undoLastRevert：阻塞首个文件 A 的 cat-file，期间外部修改非删除文件 B
    const origGit = internal.shadow.git.bind(internal.shadow);
    const gate = deferred();
    const entered = deferred();
    let blockedFirst = false;
    const gitSpy = vi.spyOn(internal.shadow, 'git').mockImplementation(async (gd, r, args) => {
      if (!blockedFirst && args[0] === 'cat-file' && args[1] === '-e' && args[2]?.endsWith('^{tree}')) {
        blockedFirst = true;
        entered.resolve();
        await gate.promise;
      }
      return origGit(gd, r, args);
    });

    const undoLastP = tracker.undoLastRevert(sid, root);
    await entered.promise;
    writeFileSync(fileB, 'EXTERNAL_EDIT_B_DURING_A\n');
    gate.resolve();
    const restored = await undoLastP;
    gitSpy.mockRestore();

    expect(blockedFirst).toBe(true);
    expect(restored).toEqual([fileA]);
    expect(readFileSync(fileA, 'utf8')).toBe('AI_A\n');
    expect(readFileSync(fileB, 'utf8')).toBe('EXTERNAL_EDIT_B_DURING_A\n');
    // 部分恢复后，反悔快照必须收敛到未恢复子集 [fileB] 而不清槽，也不再重复触碰已恢复的 fileA
    expect(tracker.revertSafety(sid)?.files).toEqual([fileB]);
  }, 60000);

  it('R8 P1-1：多 owner 混合回执（有回执 owner 终态丢失 + 无回执 owner 迟到完成，以及反向先完成后到回执）均绝不洗白外部替换文件', async () => {
    const root = join(userData, 'r8-p1-1-mixed-owners');
    mkdirSync(root, { recursive: true });
    const targetForward = join(root, 'mixed-forward.txt');
    const targetReverse = join(root, 'mixed-reverse.txt');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r8-p1-1-s1';

    // 1a. 正向：t1 带 full 回执、t2 无回执同时登记 targetForward；外部替换后 t1 丢终态、t2 迟到完成
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, targetForward, root, {
      toolCallId: 't1',
      status: 'in_progress',
      receipt: { path: targetForward, toolCallId: 't1', kind: 'full', newText: 'AI\n' },
    });
    tracker.noteEdit(sid, targetForward, root, { toolCallId: 't2', status: 'in_progress' });
    writeFileSync(targetForward, 'AI\n');
    rmSync(targetForward, { force: true });
    writeFileSync(targetForward, 'EXTERNAL\n');

    // 1b. 反向：r2 无回执先完成并采下外部文件身份，随后同回合 r1 携带不匹配的 full 回执（未终态）
    tracker.noteEdit(sid, targetReverse, root, { toolCallId: 'r2', status: 'in_progress' });
    writeFileSync(targetReverse, 'EXTERNAL_REV\n');
    tracker.noteToolTerminal(sid, 'r2', 'completed');
    tracker.noteEdit(sid, targetReverse, root, {
      toolCallId: 'r1',
      status: 'in_progress',
      receipt: { path: targetReverse, toolCallId: 'r1', kind: 'full', newText: 'AI_REV\n' },
    });

    tracker.noteTurnEnded(sid);
    // 迟到调用无回执 t2 终态：必须因同路径存在 t1 未匹配回执而当场撤销新建豁免并固化 protectedUntracked
    tracker.noteToolTerminal(sid, 't2', 'completed');
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    for (const [abs, expected] of [
      [targetForward, 'EXTERNAL\n'],
      [targetReverse, 'EXTERNAL_REV\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.confirmedCreatedMeta.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it.skipIf(process.platform === 'win32')(
    'R8 P1-2 & R9 P2-1/P2-2：父目录 symlink 逃逸防护 —— undoLastRevert 零恢复保槽可重试；deferred merge3 执行期注入覆盖 runUndoRevert 写/删双 guard',
    async () => {
      const baseDir = join(userData, 'r8-p1-2-parent-symlink');
      const root = join(baseDir, 'ws');
      const outside = join(baseDir, 'outside');
      mkdirSync(join(root, 'dir'), { recursive: true });
      mkdirSync(join(root, 'dir-merge'), { recursive: true });
      mkdirSync(join(root, 'dir-del'), { recursive: true });
      mkdirSync(join(root, 'dir-rt-write'), { recursive: true });
      mkdirSync(join(root, 'dir-rt-del'), { recursive: true });
      mkdirSync(outside, { recursive: true });

      const fUndoLast = join(root, 'dir', 'f.txt');
      const fMerge = join(root, 'dir-merge', 'm.txt');
      const fDel = join(root, 'dir-del', 'd.txt');
      const fRtWrite = join(root, 'dir-rt-write', 'rw.txt');
      const fRtDel = join(root, 'dir-rt-del', 'rd.txt');
      const outsideF = join(outside, 'f.txt');
      const outsideM = join(outside, 'm.txt');
      const outsideD = join(outside, 'd.txt');
      const outsideRw = join(outside, 'rw.txt');
      const outsideRd = join(outside, 'rd.txt');
      writeFileSync(fUndoLast, 'BASE\n');
      writeFileSync(fMerge, 'BASE_M\n');
      writeFileSync(fRtWrite, 'BASE_RW\n');
      writeFileSync(outsideF, 'OUTSIDE\n');
      writeFileSync(outsideM, 'OUTSIDE_M\n');
      writeFileSync(outsideD, 'OUTSIDE_D\n');
      writeFileSync(outsideRw, 'OUTSIDE_RW\n');
      writeFileSync(outsideRd, 'OUTSIDE_RD\n');

      const tracker = new ChangeTracker();
      const internal = tracker as unknown as TrackerInternals;
      const sid = 'r8-p1-2-s1';

      // 1. undoLastRevert 父目录 symlink 复现 + R9 P2-1 零恢复不消费安全快照且解除后可重试成功
      await tracker.onTurnStart(sid, root);
      writeFileSync(fUndoLast, 'AI\n');
      tracker.noteEdit(sid, fUndoLast, root, { toolCallId: 'ul-sym', status: 'completed' });
      tracker.noteTurnEnded(sid);
      await tracker.scanTurnEnd(sid, root);

      const firstRev = await tracker.revert(sid, root, fUndoLast, false);
      expect(firstRev.reverted).toEqual([fUndoLast]);
      expect(readFileSync(fUndoLast, 'utf8')).toBe('BASE\n');
      expect(tracker.revertSafety(sid)?.files).toEqual([fUndoLast]);

      rmSync(join(root, 'dir'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'dir'));

      const restoredBlocked = await tracker.undoLastRevert(sid, root);
      expect(restoredBlocked).toEqual([]);
      expect(readFileSync(outsideF, 'utf8')).toBe('OUTSIDE\n');
      // 零恢复不得清空 lastUndoSafety，移除 symlink 重建安全目录后重试必须成功
      expect(tracker.revertSafety(sid)?.files).toEqual([fUndoLast]);

      rmSync(join(root, 'dir'), { force: true });
      mkdirSync(join(root, 'dir'), { recursive: true });
      writeFileSync(fUndoLast, 'BASE\n');
      const restoredRetry = await tracker.undoLastRevert(sid, root);
      expect(restoredRetry).toEqual([fUndoLast]);
      expect(readFileSync(fUndoLast, 'utf8')).toBe('AI\n');
      expect(readFileSync(outsideF, 'utf8')).toBe('OUTSIDE\n');
      expect(tracker.revertSafety(sid)).toBeNull();

      // 2. runRevert（静态入口态已存在父 symlink）
      const sid2 = 'r8-p1-2-s2';
      await tracker.onTurnStart(sid2, root);
      writeFileSync(fMerge, 'AI_M\n');
      tracker.noteEdit(sid2, fMerge, root, { toolCallId: 'm-sym-1', status: 'completed' });
      tracker.noteEdit(sid2, fDel, root, { toolCallId: 'd-sym-1', status: 'in_progress' });
      writeFileSync(fDel, 'AI_D\n');
      tracker.noteEdit(sid2, fDel, root, { toolCallId: 'd-sym-1', status: 'completed' });
      tracker.noteTurnEnded(sid2);
      await tracker.scanTurnEnd(sid2, root);

      rmSync(join(root, 'dir-merge'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'dir-merge'));
      rmSync(join(root, 'dir-del'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'dir-del'));

      const revM = await tracker.revert(sid2, root, fMerge, false);
      expect(revM.reverted).toEqual([]);
      expect(revM.conflicts).toContain(fMerge);
      expect(readFileSync(outsideM, 'utf8')).toBe('OUTSIDE_M\n');

      const revMForce = await tracker.revert(sid2, root, fMerge, true);
      expect(revMForce.reverted).toEqual([]);
      expect(revMForce.conflicts).toContain(fMerge);
      expect(readFileSync(outsideM, 'utf8')).toBe('OUTSIDE_M\n');

      const revD = await tracker.revert(sid2, root, fDel, false);
      expect(revD.reverted).toEqual([]);
      expect(revD.conflicts).toContain(fDel);
      expect(readFileSync(outsideD, 'utf8')).toBe('OUTSIDE_D\n');

      // 3. 独立会话 + deferred merge3：精确命中 runUndoRevert 写盘执行期父链校验（changeTrackerUndo.ts:826）
      const sidRtWrite = 'r8-p1-2-rt-write';
      await tracker.markPrompt(sidRtWrite, root, 'm-rt-write');
      await tracker.onTurnStart(sidRtWrite, root);
      writeFileSync(fRtWrite, 'AI_RW\n');
      tracker.noteEdit(sidRtWrite, fRtWrite, root, { toolCallId: 'rtw-1', status: 'completed' });
      tracker.noteTurnEnded(sidRtWrite);
      await tracker.scanTurnEnd(sidRtWrite, root);

      const origMerge3 = internal.shadow.merge3.bind(internal.shadow);
      const gateW = deferred();
      const enteredW = deferred();
      let hitMergeW = false;
      const spyW = vi.spyOn(internal.shadow, 'merge3').mockImplementationOnce(async (cur, bse, oth) => {
        hitMergeW = true;
        enteredW.resolve();
        await gateW.promise;
        return origMerge3(cur, bse, oth);
      });
      const undoWriteP = tracker.undoRevert(sidRtWrite, root, 'm-rt-write');
      await enteredW.promise;
      // 初始身份已合法采入后、写盘之前把父目录替换为区外 symlink
      rmSync(join(root, 'dir-rt-write'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'dir-rt-write'));
      gateW.resolve();
      const undoWriteRes = await undoWriteP;
      spyW.mockRestore();

      expect(hitMergeW).toBe(true);
      expect(undoWriteRes.reverted).toEqual([]);
      expect(undoWriteRes.conflicts).toContain(fRtWrite);
      expect(undoWriteRes.blocked?.[fRtWrite]).toBe('external-after-claim');
      expect(readFileSync(outsideRw, 'utf8')).toBe('OUTSIDE_RW\n');
      expect(internal.sessions.get(sidRtWrite)!.marks.some((m) => m.messageId === 'm-rt-write')).toBe(true);

      // 4. 独立会话 + deferred merge3：精确命中 runUndoRevert 删盘执行期父链校验（changeTrackerUndo.ts:803）
      const sidRtDel = 'r8-p1-2-rt-del';
      await tracker.markPrompt(sidRtDel, root, 'm-rt-del');
      await tracker.onTurnStart(sidRtDel, root);
      tracker.noteEdit(sidRtDel, fRtDel, root, { toolCallId: 'rtd-1', status: 'in_progress' });
      writeFileSync(fRtDel, 'AI_RD\n');
      tracker.noteEdit(sidRtDel, fRtDel, root, { toolCallId: 'rtd-1', status: 'completed' });
      tracker.noteTurnEnded(sidRtDel);
      await tracker.scanTurnEnd(sidRtDel, root);

      const gateD = deferred();
      const enteredD = deferred();
      let hitMergeD = false;
      const spyD = vi.spyOn(internal.shadow, 'merge3').mockImplementationOnce(async (cur, bse, oth) => {
        hitMergeD = true;
        enteredD.resolve();
        await gateD.promise;
        return origMerge3(cur, bse, oth);
      });
      const undoDelP = tracker.undoRevert(sidRtDel, root, 'm-rt-del');
      await enteredD.promise;
      rmSync(join(root, 'dir-rt-del'), { recursive: true, force: true });
      symlinkSync(outside, join(root, 'dir-rt-del'));
      gateD.resolve();
      const undoDelRes = await undoDelP;
      spyD.mockRestore();

      expect(hitMergeD).toBe(true);
      expect(undoDelRes.reverted).toEqual([]);
      expect(undoDelRes.conflicts).toContain(fRtDel);
      expect(undoDelRes.blocked?.[fRtDel]).toBe('external-after-claim');
      expect(readFileSync(outsideRd, 'utf8')).toBe('OUTSIDE_RD\n');
      expect(internal.sessions.get(sidRtDel)!.marks.some((m) => m.messageId === 'm-rt-del')).toBe(true);
    },
    60000,
  );

  it('R8 P2-2：runUndoRevert 普通 Git 失败、merge 删盘与 merge 写盘 I/O 失败均如实报告 conflicts、绝不假成功且保留 mark 允许重试', async () => {
    const root = join(userData, 'r8-p2-2-undo-failures');
    mkdirSync(join(root, 'locked-dir'), { recursive: true });
    mkdirSync(join(root, 'locked-write-dir'), { recursive: true });
    const directFile = join(root, 'direct-fail.txt');
    const lockedFile = join(root, 'locked-dir', 'created-locked.txt');
    const lockedWriteFile = join(root, 'locked-write-dir', 'readonly-write.txt');
    writeFileSync(directFile, 'BASE_DIRECT\n');
    writeFileSync(lockedWriteFile, 'BASE_WRITE\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 1. direct undo（turns=[]）：cat-file blob 返回普通 Git 错误（不改盘）→ 必须进 conflicts 且保留原 mark 可重试
    const sid1 = 'r8-p2-2-direct';
    await tracker.markPrompt(sid1, root, 'm-direct-fail');
    await tracker.onTurnStart(sid1, root);
    writeFileSync(directFile, 'AI_DIRECT\n');
    tracker.noteEdit(sid1, directFile, root, { toolCallId: 'df-1', status: 'completed' });
    tracker.noteTurnEnded(sid1);
    await tracker.scanTurnEnd(sid1, root);
    internal.sessions.get(sid1)!.turns = [];

    const origGitBuffer = internal.shadow.gitBuffer.bind(internal.shadow);
    let injectedBlobError = false;
    const bufSpy = vi.spyOn(internal.shadow, 'gitBuffer').mockImplementation(async (gd, r, args) => {
      if (!injectedBlobError && args[0] === 'cat-file' && args[1] === 'blob') {
        injectedBlobError = true;
        return { code: 128, stdout: Buffer.alloc(0), stderr: 'simulated git blob read error' };
      }
      return origGitBuffer(gd, r, args);
    });
    const failedRes = await tracker.undoRevert(sid1, root, 'm-direct-fail');
    bufSpy.mockRestore();

    expect(injectedBlobError).toBe(true);
    expect(failedRes.reverted).toEqual([]);
    expect(failedRes.conflicts).toContain(directFile);
    expect(readFileSync(directFile, 'utf8')).toBe('AI_DIRECT\n');
    // 原 mark 必须保留，故障解除后可从原 mark 重试成功
    expect(internal.sessions.get(sid1)!.marks.some((m) => m.messageId === 'm-direct-fail')).toBe(true);
    const retryRes = await tracker.undoRevert(sid1, root, 'm-direct-fail');
    expect(retryRes.reverted).toEqual([directFile]);
    expect(retryRes.conflicts).toEqual([]);
    expect(readFileSync(directFile, 'utf8')).toBe('BASE_DIRECT\n');

    // 2. merge delete & merge write 分支：POSIX 非 root 下真实 EACCES → 绝不得假成功，且保留 mark 允许重试
    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      const sid2 = 'r8-p2-2-delete';
      await tracker.markPrompt(sid2, root, 'm-del-fail');
      await tracker.onTurnStart(sid2, root);
      tracker.noteEdit(sid2, lockedFile, root, { toolCallId: 'dl-1', status: 'in_progress' });
      writeFileSync(lockedFile, 'AI_LOCKED_NEW\n');
      tracker.noteEdit(sid2, lockedFile, root, { toolCallId: 'dl-1', status: 'completed' });
      tracker.noteTurnEnded(sid2);
      await tracker.scanTurnEnd(sid2, root);

      const lockedDir = join(root, 'locked-dir');
      chmodSync(lockedDir, 0o555);
      let delFailRes;
      try {
        delFailRes = await tracker.undoRevert(sid2, root, 'm-del-fail');
      } finally {
        chmodSync(lockedDir, 0o755);
      }

      expect(delFailRes.reverted).not.toContain(lockedFile);
      expect(delFailRes.conflicts).toContain(lockedFile);
      expect(existsSync(lockedFile)).toBe(true);
      expect(internal.sessions.get(sid2)!.marks.some((m) => m.messageId === 'm-del-fail')).toBe(true);

      const delRetryRes = await tracker.undoRevert(sid2, root, 'm-del-fail');
      expect(delRetryRes.reverted).toEqual([lockedFile]);
      expect(delRetryRes.conflicts).toEqual([]);
      expect(existsSync(lockedFile)).toBe(false);

      // 3. merge write 分支（changeTrackerUndo.ts:835-846）：只读文件触发真实 writeFileSync EACCES
      const sid3 = 'r8-p2-2-write';
      await tracker.markPrompt(sid3, root, 'm-write-fail');
      await tracker.onTurnStart(sid3, root);
      writeFileSync(lockedWriteFile, 'AI_WRITE_EDIT\n');
      tracker.noteEdit(sid3, lockedWriteFile, root, { toolCallId: 'lw-1', status: 'completed' });
      tracker.noteTurnEnded(sid3);
      await tracker.scanTurnEnd(sid3, root);

      chmodSync(lockedWriteFile, 0o444);
      let writeFailRes;
      try {
        writeFailRes = await tracker.undoRevert(sid3, root, 'm-write-fail');
      } finally {
        chmodSync(lockedWriteFile, 0o644);
      }

      expect(writeFailRes.reverted).toEqual([]);
      expect(writeFailRes.conflicts).toContain(lockedWriteFile);
      expect(readFileSync(lockedWriteFile, 'utf8')).toBe('AI_WRITE_EDIT\n');
      expect(internal.sessions.get(sid3)!.marks.some((m) => m.messageId === 'm-write-fail')).toBe(true);

      const writeRetryRes = await tracker.undoRevert(sid3, root, 'm-write-fail');
      expect(writeRetryRes.reverted).toEqual([lockedWriteFile]);
      expect(writeRetryRes.conflicts).toEqual([]);
      expect(readFileSync(lockedWriteFile, 'utf8')).toBe('BASE_WRITE\n');
    }
  }, 60000);

  it('R9 P1：被忽略新建文件存在多份回执（t1=A、t2=B）且外部 ABA 重建为 A 时，无论走 noteToolTerminal 还是带 directReceipt 的 noteEdit(completed) 均严检完整回执链并保序拒绝洗白', async () => {
    const root = join(userData, 'r9-p1-two-receipts-aba');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'mixed-term.txt\nmixed-direct.txt\nseq-legit.txt\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r9-p1-s1';

    // 1. 通用 noteToolTerminal 路径：t1(full A) 与 t2(full B) 登记同一被忽略文件 → 外部 ABA 重建为 A → t1 先终态、t2 后终态
    const mixedTerm = join(root, 'mixed-term.txt');
    const mixedDirect = join(root, 'mixed-direct.txt');
    const seqLegit = join(root, 'seq-legit.txt');
    await tracker.onTurnStart(sid, root);

    tracker.noteEdit(sid, mixedTerm, root, {
      toolCallId: 'mt-1',
      status: 'in_progress',
      receipt: { path: mixedTerm, toolCallId: 'mt-1', kind: 'full', newText: 'A\n' },
    });
    tracker.noteEdit(sid, mixedTerm, root, {
      toolCallId: 'mt-2',
      status: 'in_progress',
      receipt: { path: mixedTerm, toolCallId: 'mt-2', kind: 'full', newText: 'B\n' },
    });
    writeFileSync(mixedTerm, 'A\n');
    writeFileSync(mixedTerm, 'B\n');
    rmSync(mixedTerm, { force: true });
    writeFileSync(mixedTerm, 'A\n');
    tracker.noteToolTerminal(sid, 'mt-1', 'completed');
    tracker.noteToolTerminal(sid, 'mt-2', 'completed');

    // 2. noteEdit(completed, directReceipt) 路径：directReceipt 必须原位替换保序（绝不把 mt-1 移到 mt-2 之后伪造为末尾）
    tracker.noteEdit(sid, mixedDirect, root, {
      toolCallId: 'md-1',
      status: 'in_progress',
      receipt: { path: mixedDirect, toolCallId: 'md-1', kind: 'full', newText: 'A\n' },
    });
    tracker.noteEdit(sid, mixedDirect, root, {
      toolCallId: 'md-2',
      status: 'in_progress',
      receipt: { path: mixedDirect, toolCallId: 'md-2', kind: 'full', newText: 'B\n' },
    });
    writeFileSync(mixedDirect, 'A\n');
    writeFileSync(mixedDirect, 'B\n');
    rmSync(mixedDirect, { force: true });
    writeFileSync(mixedDirect, 'A\n');
    tracker.noteEdit(sid, mixedDirect, root, {
      toolCallId: 'md-1',
      status: 'completed',
      receipt: { path: mixedDirect, toolCallId: 'md-1', kind: 'full', newText: 'A\n' },
    });
    tracker.noteEdit(sid, mixedDirect, root, {
      toolCallId: 'md-2',
      status: 'completed',
      receipt: { path: mixedDirect, toolCallId: 'md-2', kind: 'full', newText: 'B\n' },
    });

    // 3. 正例回归：同回合先后两步合法编辑（Turn 1 新建 V1 → Turn 2 顺序两次 replace V1->V2->V3）须保持 confirmedCreated 正常可回退
    tracker.noteEdit(sid, seqLegit, root, {
      toolCallId: 'sl-1',
      status: 'in_progress',
      receipt: { path: seqLegit, toolCallId: 'sl-1', kind: 'full', newText: 'V1\n' },
    });
    writeFileSync(seqLegit, 'V1\n');
    tracker.noteEdit(sid, seqLegit, root, { toolCallId: 'sl-1', status: 'completed' });

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // Turn 2：对合法被忽略文件 seqLegit 顺序执行两次 replace（检验 reconfirmedCreatedPreText 保持回合首版、完整链回放匹配）
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, seqLegit, root, {
      toolCallId: 'sl-2a',
      status: 'in_progress',
      receipt: { path: seqLegit, toolCallId: 'sl-2a', kind: 'replace', oldText: 'V1', newText: 'V2' },
    });
    writeFileSync(seqLegit, 'V2\n');
    tracker.noteEdit(sid, seqLegit, root, { toolCallId: 'sl-2a', status: 'completed' });
    tracker.noteEdit(sid, seqLegit, root, {
      toolCallId: 'sl-2b',
      status: 'in_progress',
      receipt: { path: seqLegit, toolCallId: 'sl-2b', kind: 'replace', oldText: 'V2', newText: 'V3' },
    });
    writeFileSync(seqLegit, 'V3\n');
    tracker.noteEdit(sid, seqLegit, root, { toolCallId: 'sl-2b', status: 'completed' });

    writeFileSync(join(root, '.gitignore'), '');
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const s = internal.sessions.get(sid)!;
    for (const abs of [mixedTerm, mixedDirect]) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.confirmedCreatedMeta.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe('A\n');
    }

    expect(s.confirmedCreated.has(seqLegit)).toBe(true);
    expect(s.protectedUntracked.has(seqLegit)).toBe(false);
    expect((await tracker.revert(sid, root, seqLegit, false)).reverted).toEqual([seqLegit]);
    expect(existsSync(seqLegit)).toBe(false);
  }, 60000);

  it('R10 P1：迟到 directReceipt 乱序、并发双回执（含无终态忽略/可见路径）与半残回执覆盖均拒绝洗白外部 ABA，顺序无重叠正例不受影响', async () => {
    const root = join(userData, 'r10-p1-order-and-concurrency');
    mkdirSync(root, { recursive: true });
    writeFileSync(
      join(root, '.gitignore'),
      'late-order.txt\nconc-rev.txt\nconc-noterm-ign.txt\npartial-late.txt\nseq-late-legit.txt\n',
    );

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r10-p1-s1';

    const lateOrder = join(root, 'late-order.txt');
    const concRev = join(root, 'conc-rev.txt');
    const concNoTermIgn = join(root, 'conc-noterm-ign.txt');
    const concNoTermVis = join(root, 'conc-noterm-vis.txt');
    const partialLate = join(root, 'partial-late.txt');
    const seqLateLegit = join(root, 'seq-late-legit.txt');

    await tracker.onTurnStart(sid, root);
    const s = internal.sessions.get(sid)!;

    // 1a. Kimi R10 原样复现：t2 无回执先登记、t1 带 full A 后登记 → 写 B 再写 A → 外部 ABA 重建 B → t2 终态携带迟到 directReceipt=B
    tracker.noteEdit(sid, lateOrder, root, { toolCallId: 'lo-t2', status: 'in_progress' });
    tracker.noteEdit(sid, lateOrder, root, {
      toolCallId: 'lo-t1',
      status: 'in_progress',
      receipt: { path: lateOrder, toolCallId: 'lo-t1', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(lateOrder, 'B\n');
    writeFileSync(lateOrder, 'A\n');
    rmSync(lateOrder, { force: true });
    writeFileSync(lateOrder, 'B\n');
    tracker.noteEdit(sid, lateOrder, root, {
      toolCallId: 'lo-t2',
      status: 'completed',
      receipt: { path: lateOrder, toolCallId: 'lo-t2', kind: 'full', newText: 'B\n' },
    });
    expect(internal.pendingTurns.get(sid)?.receiptDropped?.has('late-order.txt')).toBe(true);
    expect(s.confirmedCreated.has(lateOrder)).toBe(false);
    expect(s.confirmedCreatedMeta.has(lateOrder)).toBe(false);
    expect(s.protectedUntracked.has(lateOrder)).toBe(true);
    tracker.noteToolTerminal(sid, 'lo-t1', 'completed');

    // 1b. 并发双回执反序落盘 ABA（带终态帧）：c1(full A) 与 c2(full B) 并发 in_progress → 写 B 再写 A → 外部 ABA 重建 B → c1 先终态即拒签
    tracker.noteEdit(sid, concRev, root, {
      toolCallId: 'cr-1',
      status: 'in_progress',
      receipt: { path: concRev, toolCallId: 'cr-1', kind: 'full', newText: 'A\n' },
    });
    tracker.noteEdit(sid, concRev, root, {
      toolCallId: 'cr-2',
      status: 'in_progress',
      receipt: { path: concRev, toolCallId: 'cr-2', kind: 'full', newText: 'B\n' },
    });
    writeFileSync(concRev, 'B\n');
    writeFileSync(concRev, 'A\n');
    rmSync(concRev, { force: true });
    writeFileSync(concRev, 'B\n');
    tracker.noteToolTerminal(sid, 'cr-1', 'completed');
    expect(s.confirmedCreated.has(concRev)).toBe(false);
    expect(s.protectedUntracked.has(concRev)).toBe(true);
    tracker.noteToolTerminal(sid, 'cr-2', 'completed');

    // 1c. 并发双回执无任何终态帧（分别覆盖被忽略路径与可见 settled 路径）：回合末同样不得按登记序回放洗白
    for (const [target, prefix] of [
      [concNoTermIgn, 'cni'],
      [concNoTermVis, 'cnv'],
    ] as const) {
      tracker.noteEdit(sid, target, root, {
        toolCallId: `${prefix}-1`,
        status: 'in_progress',
        receipt: { path: target, toolCallId: `${prefix}-1`, kind: 'full', newText: 'A\n' },
      });
      tracker.noteEdit(sid, target, root, {
        toolCallId: `${prefix}-2`,
        status: 'in_progress',
        receipt: { path: target, toolCallId: `${prefix}-2`, kind: 'full', newText: 'B\n' },
      });
      writeFileSync(target, 'B\n');
      writeFileSync(target, 'A\n');
      rmSync(target, { force: true });
      writeFileSync(target, 'B\n');
    }

    // 1d. 双无回执并发 → p2 无回执先完成采签 → p1 后完成补发 directReceipt=A（半残覆盖 + 并发重叠），须在 scanTurnEnd 前即时撤销
    tracker.noteEdit(sid, partialLate, root, { toolCallId: 'pl-1', status: 'in_progress' });
    tracker.noteEdit(sid, partialLate, root, { toolCallId: 'pl-2', status: 'in_progress' });
    writeFileSync(partialLate, 'A\n');
    writeFileSync(partialLate, 'B\n');
    rmSync(partialLate, { force: true });
    writeFileSync(partialLate, 'A\n');
    tracker.noteEdit(sid, partialLate, root, { toolCallId: 'pl-2', status: 'completed' });
    expect(s.confirmedCreated.has(partialLate)).toBe(true);
    expect(s.confirmedCreatedMeta.has(partialLate)).toBe(true);
    tracker.noteEdit(sid, partialLate, root, {
      toolCallId: 'pl-1',
      status: 'completed',
      receipt: { path: partialLate, toolCallId: 'pl-1', kind: 'full', newText: 'A\n' },
    });
    expect(s.confirmedCreated.has(partialLate)).toBe(false);
    expect(s.confirmedCreatedMeta.has(partialLate)).toBe(false);
    expect(s.protectedUntracked.has(partialLate)).toBe(true);

    // 1e. 正例回归：顺序无重叠两步编辑（均在 completed 才带回执），随后无副作用失败工具不破坏 confirmedCreated
    tracker.noteEdit(sid, seqLateLegit, root, { toolCallId: 'sll-1', status: 'in_progress' });
    writeFileSync(seqLateLegit, 'A\n');
    tracker.noteEdit(sid, seqLateLegit, root, {
      toolCallId: 'sll-1',
      status: 'completed',
      receipt: { path: seqLateLegit, toolCallId: 'sll-1', kind: 'full', newText: 'A\n' },
    });
    tracker.noteEdit(sid, seqLateLegit, root, { toolCallId: 'sll-2', status: 'in_progress' });
    writeFileSync(seqLateLegit, 'B\n');
    tracker.noteEdit(sid, seqLateLegit, root, {
      toolCallId: 'sll-2',
      status: 'completed',
      receipt: { path: seqLateLegit, toolCallId: 'sll-2', kind: 'replace', oldText: 'A', newText: 'B' },
    });
    tracker.noteEdit(sid, seqLateLegit, root, { toolCallId: 'sll-3', status: 'in_progress' });
    tracker.noteToolTerminal(sid, 'sll-3', 'failed');

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    // 取消忽略后验证所有攻击样本均锁定为 protectedUntracked 且普通/force revert 均拒删；正例正常放行删除
    writeFileSync(join(root, '.gitignore'), '');
    for (const [abs, expected] of [
      [lateOrder, 'B\n'],
      [concRev, 'B\n'],
      [concNoTermIgn, 'B\n'],
      [concNoTermVis, 'B\n'],
      [partialLate, 'A\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.confirmedCreatedMeta.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }

    expect(s.confirmedCreated.has(seqLateLegit)).toBe(true);
    expect(s.protectedUntracked.has(seqLateLegit)).toBe(false);
    expect((await tracker.revert(sid, root, seqLateLegit, false)).reverted).toEqual([seqLateLegit]);
    expect(existsSync(seqLateLegit)).toBe(false);
  }, 60000);

  it('R10 P2-1：首 owner 已采签后，第二 owner 无论走 noteToolTerminal / noteEdit(completed) / 冲突 directReceipt 均在 scanTurnEnd 前独立二次复核并即时撤销', async () => {
    const root = join(userData, 'r10-p2-1-second-owner-pre-scan');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'sec-term.txt\nsec-edit.txt\nsec-direct.txt\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r10-p2-1-s1';

    const secTerm = join(root, 'sec-term.txt');
    const secEdit = join(root, 'sec-edit.txt');
    const secDirect = join(root, 'sec-direct.txt');

    await tracker.onTurnStart(sid, root);
    const s = internal.sessions.get(sid)!;

    // 路径 A：noteToolTerminal — t1 先完成采签 → 外部删建 → t2 终态在 scanTurnEnd 前即时复核 prevMeta 失配并撤销
    tracker.noteEdit(sid, secTerm, root, { toolCallId: 'st-1', status: 'in_progress' });
    tracker.noteEdit(sid, secTerm, root, { toolCallId: 'st-2', status: 'in_progress' });
    writeFileSync(secTerm, 'A\n');
    tracker.noteToolTerminal(sid, 'st-1', 'completed');
    expect(s.confirmedCreated.has(secTerm)).toBe(true);
    expect(s.confirmedCreatedMeta.has(secTerm)).toBe(true);
    rmSync(secTerm, { force: true });
    writeFileSync(secTerm, 'EXT_T1\n');
    tracker.noteToolTerminal(sid, 'st-2', 'completed');
    expect(s.confirmedCreated.has(secTerm)).toBe(false);
    expect(s.confirmedCreatedMeta.has(secTerm)).toBe(false);
    expect(s.protectedUntracked.has(secTerm)).toBe(true);

    // 路径 B：noteEdit(completed) — e1 先完成采签 → 外部删建 → e2 终态在 scanTurnEnd 前即时复核 prevMeta 失配并撤销
    tracker.noteEdit(sid, secEdit, root, { toolCallId: 'se-1', status: 'in_progress' });
    tracker.noteEdit(sid, secEdit, root, { toolCallId: 'se-2', status: 'in_progress' });
    writeFileSync(secEdit, 'A\n');
    tracker.noteEdit(sid, secEdit, root, { toolCallId: 'se-1', status: 'completed' });
    expect(s.confirmedCreated.has(secEdit)).toBe(true);
    expect(s.confirmedCreatedMeta.has(secEdit)).toBe(true);
    rmSync(secEdit, { force: true });
    writeFileSync(secEdit, 'EXT_E1\n');
    tracker.noteEdit(sid, secEdit, root, { toolCallId: 'se-2', status: 'completed' });
    expect(s.confirmedCreated.has(secEdit)).toBe(false);
    expect(s.confirmedCreatedMeta.has(secEdit)).toBe(false);
    expect(s.protectedUntracked.has(secEdit)).toBe(true);

    // 路径 C：noteEdit(completed, directReceipt) — d1 先完成采签且磁盘未变 → d2 携冲突回执在 scanTurnEnd 前即时撤销
    tracker.noteEdit(sid, secDirect, root, { toolCallId: 'sd-1', status: 'in_progress' });
    tracker.noteEdit(sid, secDirect, root, { toolCallId: 'sd-2', status: 'in_progress' });
    writeFileSync(secDirect, 'A\n');
    tracker.noteEdit(sid, secDirect, root, { toolCallId: 'sd-1', status: 'completed' });
    expect(s.confirmedCreated.has(secDirect)).toBe(true);
    expect(s.confirmedCreatedMeta.has(secDirect)).toBe(true);
    tracker.noteEdit(sid, secDirect, root, {
      toolCallId: 'sd-2',
      status: 'completed',
      receipt: { path: secDirect, toolCallId: 'sd-2', kind: 'full', newText: 'B\n' },
    });
    expect(s.confirmedCreated.has(secDirect)).toBe(false);
    expect(s.confirmedCreatedMeta.has(secDirect)).toBe(false);
    expect(s.protectedUntracked.has(secDirect)).toBe(true);

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    writeFileSync(join(root, '.gitignore'), '');
    for (const [abs, expected] of [
      [secTerm, 'EXT_T1\n'],
      [secEdit, 'EXT_E1\n'],
      [secDirect, 'A\n'],
    ] as const) {
      expect(s.confirmedCreated.has(abs)).toBe(false);
      expect(s.protectedUntracked.has(abs)).toBe(true);
      expect((await tracker.revert(sid, root, abs, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, abs, true)).reverted).toEqual([]);
      expect(readFileSync(abs, 'utf8')).toBe(expected);
    }
  }, 60000);

  it('R11 P1-1：scanTurnEnd 异步快照阻塞期间，已出队回合仍保留在 scanningPendings 中，迟到 directReceipt 与失败终态均准确路由并拦截洗白', async () => {
    const root = join(userData, 'r11-p1-1-scanning-window');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'scan-window-fail.txt\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 1. Kimi R11 原样复现：可见新文件 → noteTurnEnded → scanTurnEnd 阻塞在 shadow.snapshot（closedPendings 已出队）
    //    → 外部删建 EXTERNAL → 迟到 noteEdit(completed, full AI) 必须命中 scanningPendings 并即时撤销
    const sid = 'r11-p1-1-s1';
    const target = join(root, 'scan-window-aba.txt');
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, target, root, { toolCallId: 'sw-1', status: 'in_progress' });
    writeFileSync(target, 'AI\n');
    tracker.noteTurnEnded(sid);

    const origSnapshot = internal.shadow.snapshot.bind(internal.shadow);
    const entered = deferred();
    const release = deferred();
    let pausedOnce = false;
    const snapSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      if (!pausedOnce && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        pausedOnce = true;
        entered.resolve();
        await release.promise;
      }
      return origSnapshot(r, ctx);
    });

    const scanPromise = tracker.scanTurnEnd(sid, root);
    await entered.promise;
    expect(internal.closedPendings.has(sid)).toBe(false);
    expect(internal.scanningPendings.get(sid)?.length).toBe(1);

    rmSync(target, { force: true });
    writeFileSync(target, 'EXTERNAL\n');
    tracker.noteEdit(sid, target, root, {
      toolCallId: 'sw-1',
      status: 'completed',
      receipt: { path: target, toolCallId: 'sw-1', kind: 'full', newText: 'AI\n' },
    });

    const s = internal.sessions.get(sid)!;
    expect(s.confirmedCreated.has(target)).toBe(false);
    expect(s.confirmedCreatedMeta.has(target)).toBe(false);
    expect(s.protectedUntracked.has(target)).toBe(true);

    release.resolve();
    await scanPromise;
    snapSpy.mockRestore();

    expect(internal.scanningPendings.has(sid)).toBe(false);
    expect(s.confirmedCreated.has(target)).toBe(false);
    expect(s.protectedUntracked.has(target)).toBe(true);
    expect((await tracker.revert(sid, root, target, false)).reverted).toEqual([]);
    expect((await tracker.revert(sid, root, target, true)).reverted).toEqual([]);
    expect(readFileSync(target, 'utf8')).toBe('EXTERNAL\n');

    // 2. 新回合已开启（pendingTurns 指向 Turn 2）且 Turn 1 阻塞在 scanningPendings 期间，Turn 1 的迟到 failed 终态仍精准回收 Turn 1 凭证
    const sid2 = 'r11-p1-1-s2';
    const failTarget = join(root, 'scan-window-fail.txt');
    await tracker.onTurnStart(sid2, root);
    tracker.noteEdit(sid2, failTarget, root, { toolCallId: 'swf-1', status: 'in_progress' });
    writeFileSync(failTarget, 'AI_F\n');
    tracker.noteTurnEnded(sid2);
    await tracker.onTurnStart(sid2, root); // Turn 2 占住 pendingTurns

    const entered2 = deferred();
    const release2 = deferred();
    let paused2 = false;
    const snapSpy2 = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      if (!paused2 && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        paused2 = true;
        entered2.resolve();
        await release2.promise;
      }
      return origSnapshot(r, ctx);
    });

    const scanPromise2 = tracker.scanTurnEnd(sid2, root);
    await entered2.promise;
    expect(internal.scanningPendings.get(sid2)?.length).toBe(1);
    tracker.noteToolTerminal(sid2, 'swf-1', 'failed');
    const s2 = internal.sessions.get(sid2)!;
    expect(s2.confirmedCreated.has(failTarget)).toBe(false);

    release2.resolve();
    await scanPromise2;
    snapSpy2.mockRestore();

    expect(internal.scanningPendings.has(sid2)).toBe(false);
    writeFileSync(join(root, '.gitignore'), '');
    expect((await tracker.revert(sid2, root, failTarget, false)).reverted).toEqual([]);
    expect((await tracker.revert(sid2, root, failTarget, true)).reverted).toEqual([]);
    expect(readFileSync(failTarget, 'utf8')).toBe('AI_F\n');
  }, 60000);

  it('R11 P1-2：真实 toolCallId 为 anonymous / anon 时与无 toolCallId 匿名写者命名空间严格隔离，并发与顺序混编均拒绝洗白外部 ABA', async () => {
    const root = join(userData, 'r11-p1-2-anon-namespace');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'ns-conc-anonymous.txt\nns-conc-anon.txt\nns-seq-anonymous.txt\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r11-p1-2-s1';

    const concAnonymous = join(root, 'ns-conc-anonymous.txt');
    const concAnon = join(root, 'ns-conc-anon.txt');
    const seqAnonymous = join(root, 'ns-seq-anonymous.txt');

    await tracker.onTurnStart(sid, root);
    const s = internal.sessions.get(sid)!;
    const pending = internal.pendingTurns.get(sid)!;

    // 1. 并发碰撞测试：真实工具 ID 分别取 'anonymous' 与 'anon'，同路径再登记无 toolCallId 的匿名写者
    for (const [target, rel, toolId] of [
      [concAnonymous, 'ns-conc-anonymous.txt', 'anonymous'],
      [concAnon, 'ns-conc-anon.txt', 'anon'],
    ] as const) {
      tracker.noteEdit(sid, target, root, {
        toolCallId: toolId,
        status: 'in_progress',
        receipt: { path: target, toolCallId: toolId, kind: 'full', newText: 'A\n' },
      });
      tracker.noteEdit(sid, target, root, { status: 'in_progress' });
      expect(pending.concurrentEditPaths?.has(rel)).toBe(true);

      writeFileSync(target, 'B\n');
      writeFileSync(target, 'A\n');
      rmSync(target, { force: true });
      writeFileSync(target, 'A\n');

      tracker.noteToolTerminal(sid, toolId, 'completed');
      expect(s.confirmedCreated.has(target)).toBe(false);
      expect(s.confirmedCreatedMeta.has(target)).toBe(false);
      expect(s.protectedUntracked.has(target)).toBe(true);
    }

    // 2. 非并发顺序碰撞测试（验证无 concurrentEditPaths 遮掩时 hasCompleteReceiptCoverage 仍隔离 'tool:anonymous' 与 'anon'）
    tracker.noteEdit(sid, seqAnonymous, root, {
      toolCallId: 'anonymous',
      status: 'in_progress',
      receipt: { path: seqAnonymous, toolCallId: 'anonymous', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(seqAnonymous, 'A\n');
    tracker.noteToolTerminal(sid, 'anonymous', 'completed');
    expect(s.confirmedCreated.has(seqAnonymous)).toBe(true);
    expect(s.confirmedCreatedMeta.has(seqAnonymous)).toBe(true);

    tracker.noteEdit(sid, seqAnonymous, root, { status: 'in_progress' });
    expect(pending.concurrentEditPaths?.has('ns-seq-anonymous.txt')).toBeFalsy();
    writeFileSync(seqAnonymous, 'B\n');
    rmSync(seqAnonymous, { force: true });
    writeFileSync(seqAnonymous, 'A\n');
    tracker.noteToolTerminal(sid, undefined, 'completed');
    expect(pending.concurrentEditPaths?.has('ns-seq-anonymous.txt')).toBeFalsy();
    expect(s.confirmedCreated.has(seqAnonymous)).toBe(false);
    expect(s.confirmedCreatedMeta.has(seqAnonymous)).toBe(false);
    expect(s.protectedUntracked.has(seqAnonymous)).toBe(true);

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    writeFileSync(join(root, '.gitignore'), '');
    for (const target of [concAnonymous, concAnon, seqAnonymous]) {
      expect(s.confirmedCreated.has(target)).toBe(false);
      expect(s.protectedUntracked.has(target)).toBe(true);
      expect((await tracker.revert(sid, root, target, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, target, true)).reverted).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe('A\n');
    }
  }, 60000);

  it('R11 P2：无活跃重叠顺序场景独立验证 mergeReceiptInOwnerOrder 乱序拒收与 hasCompleteReceiptCoverage 半残链拦截（无并发闸遮掩）', async () => {
    const root = join(userData, 'r11-p2-unmasked-isolation');
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, '.gitignore'), 'seq-ooo-created.txt\nseq-partial-cov.txt\n');
    const trackedOoo = join(root, 'seq-ooo-tracked.txt');
    writeFileSync(trackedOoo, 'BASE\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r11-p2-s1';

    const createdOoo = join(root, 'seq-ooo-created.txt');
    const partialCov = join(root, 'seq-partial-cov.txt');

    await tracker.onTurnStart(sid, root);
    const s = internal.sessions.get(sid)!;
    const pending = internal.pendingTurns.get(sid)!;

    // 1. 独立验证 mergeReceiptInOwnerOrder（全程无活跃重叠，concurrentEditPaths 不置位）：
    //    1a) 普通跟踪文件：oo-1 无回执先登记 → oo-2 带 full B 登记 → 磁盘为 A → oo-1 补发 full A
    //        若无乱序拦截则会拼出 [oo-2:B, oo-1:A] 并被 refreshReceiptless 清空 receiptless 致 verified===true
    tracker.noteEdit(sid, trackedOoo, root, { toolCallId: 'oo-1', status: 'completed' });
    tracker.noteEdit(sid, trackedOoo, root, {
      toolCallId: 'oo-2',
      status: 'completed',
      receipt: { path: trackedOoo, toolCallId: 'oo-2', kind: 'full', newText: 'B\n' },
    });
    writeFileSync(trackedOoo, 'A\n');
    tracker.noteEdit(sid, trackedOoo, root, {
      toolCallId: 'oo-1',
      status: 'completed',
      receipt: { path: trackedOoo, toolCallId: 'oo-1', kind: 'full', newText: 'A\n' },
    });
    expect(pending.concurrentEditPaths?.has('seq-ooo-tracked.txt')).toBeFalsy();
    expect(pending.receiptDropped?.has('seq-ooo-tracked.txt')).toBe(true);
    expect(pending.receipts?.get('seq-ooo-tracked.txt')?.map((r) => r.toolCallId)).toEqual(['oo-2']);

    //    1b) 被忽略新建文件：oc-1 先无回执完成采签 → oc-2 写 B 并直接 completed 携 full B → 外部 ABA 写 A → oc-1 补发迟到 full A
    tracker.noteEdit(sid, createdOoo, root, { toolCallId: 'oc-1', status: 'in_progress' });
    writeFileSync(createdOoo, 'A\n');
    tracker.noteEdit(sid, createdOoo, root, { toolCallId: 'oc-1', status: 'completed' });
    expect(s.confirmedCreated.has(createdOoo)).toBe(true);
    writeFileSync(createdOoo, 'B\n');
    tracker.noteEdit(sid, createdOoo, root, {
      toolCallId: 'oc-2',
      status: 'completed',
      receipt: { path: createdOoo, toolCallId: 'oc-2', kind: 'full', newText: 'B\n' },
    });
    rmSync(createdOoo, { force: true });
    writeFileSync(createdOoo, 'A\n');
    tracker.noteEdit(sid, createdOoo, root, {
      toolCallId: 'oc-1',
      status: 'completed',
      receipt: { path: createdOoo, toolCallId: 'oc-1', kind: 'full', newText: 'A\n' },
    });
    expect(pending.concurrentEditPaths?.has('seq-ooo-created.txt')).toBeFalsy();
    expect(pending.receiptDropped?.has('seq-ooo-created.txt')).toBe(true);
    expect(pending.receipts?.get('seq-ooo-created.txt')?.map((r) => r.toolCallId)).toEqual(['oc-2']);
    expect(s.confirmedCreated.has(createdOoo)).toBe(false);
    expect(s.protectedUntracked.has(createdOoo)).toBe(true);

    // 2. 独立验证 hasCompleteReceiptCoverage（concurrentEditPaths 与 receiptDropped 均不置位）：
    //    pc-1 先完成新建（full A）→ pc-2 顺序无重叠无回执编辑写 B → 外部 ABA 写回 A → pc-2 completed
    //    若无半残覆盖检查，[pc-1: full A] 会命中外部 A 且 allowRefresh=true 洗白外部文件
    tracker.noteEdit(sid, partialCov, root, {
      toolCallId: 'pc-1',
      status: 'in_progress',
      receipt: { path: partialCov, toolCallId: 'pc-1', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(partialCov, 'A\n');
    tracker.noteEdit(sid, partialCov, root, { toolCallId: 'pc-1', status: 'completed' });
    expect(s.confirmedCreated.has(partialCov)).toBe(true);
    expect(s.confirmedCreatedMeta.has(partialCov)).toBe(true);

    tracker.noteEdit(sid, partialCov, root, { toolCallId: 'pc-2', status: 'in_progress' });
    writeFileSync(partialCov, 'B\n');
    rmSync(partialCov, { force: true });
    writeFileSync(partialCov, 'A\n');
    tracker.noteEdit(sid, partialCov, root, { toolCallId: 'pc-2', status: 'completed' });

    expect(pending.concurrentEditPaths?.has('seq-partial-cov.txt')).toBeFalsy();
    expect(pending.receiptDropped?.has('seq-partial-cov.txt')).toBeFalsy();
    expect(s.confirmedCreated.has(partialCov)).toBe(false);
    expect(s.confirmedCreatedMeta.has(partialCov)).toBe(false);
    expect(s.protectedUntracked.has(partialCov)).toBe(true);

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const trackedEntry = (await tracker.list(sid, root)).find((e) => e.path === trackedOoo);
    expect(trackedEntry?.verified).toBe(false);

    writeFileSync(join(root, '.gitignore'), '');
    for (const target of [createdOoo, partialCov]) {
      expect(s.confirmedCreated.has(target)).toBe(false);
      expect(s.protectedUntracked.has(target)).toBe(true);
      expect((await tracker.revert(sid, root, target, false)).reverted).toEqual([]);
      expect((await tracker.revert(sid, root, target, true)).reverted).toEqual([]);
      expect(readFileSync(target, 'utf8')).toBe('A\n');
    }
  }, 60000);

  it('R12 P1-1：迟到 noteOpaqueWrite 路由至 closedInFlightStarts / closedPendings / scanningPendings 与 diffStatChecked 窗口，拒绝同字节 ABA 洗白', async () => {
    const root = join(userData, 'r12-p1-1-late-opaque');
    mkdirSync(root, { recursive: true });
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 1a. Kimi R12 原样复现：scanningPendings 阻塞在 shadow.snapshot 期间迟到 noteOpaqueWrite + 同字节 ABA
    const sidScan = 'r12-p1-1-scan';
    const scanTarget = join(root, 'scan-opaque-aba.txt');
    await tracker.onTurnStart(sidScan, root);
    tracker.noteEdit(sidScan, scanTarget, root, {
      toolCallId: 'op-scan-1',
      status: 'in_progress',
      receipt: { path: scanTarget, toolCallId: 'op-scan-1', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(scanTarget, 'A\n');
    tracker.noteEdit(sidScan, scanTarget, root, { toolCallId: 'op-scan-1', status: 'completed' });
    const sScan = internal.sessions.get(sidScan)!;
    expect(sScan.confirmedCreatedMeta.has(scanTarget)).toBe(true);

    tracker.noteTurnEnded(sidScan);
    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    const entered = deferred();
    const release = deferred();
    let paused = false;
    const snapSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      if (!paused && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return origSnap(r, ctx);
    });
    let scanP: Promise<void>;
    try {
      scanP = tracker.scanTurnEnd(sidScan, root);
      await entered.promise;
      expect(internal.scanningPendings.get(sidScan)?.length).toBe(1);

      tracker.noteOpaqueWrite(sidScan);
      rmSync(scanTarget, { force: true });
      writeFileSync(scanTarget, 'A\n');

      release.resolve();
      await scanP;
    } finally {
      snapSpy.mockRestore();
    }

    expect(sScan.confirmedCreated.has(scanTarget)).toBe(false);
    expect(sScan.confirmedCreatedMeta.has(scanTarget)).toBe(false);
    expect(sScan.protectedUntracked.has(scanTarget)).toBe(true);
    expect((await tracker.list(sidScan, root)).find((e) => e.path === scanTarget)?.verified).toBe(false);
    expect((await tracker.revert(sidScan, root, scanTarget, false)).reverted).toEqual([]);
    expect((await tracker.revert(sidScan, root, scanTarget, true)).reverted).toEqual([]);
    expect(readFileSync(scanTarget, 'utf8')).toBe('A\n');

    // 1b. diffStatChecked 窗口（collectTurnStats 已标 verified=true 后）迟到 noteOpaqueWrite，仍须撤销同字节 ABA 新签并清掉 verified
    const sidLateStat = 'r12-p1-1-stat';
    const statTarget = join(root, 'stat-opaque-aba.txt');
    await tracker.onTurnStart(sidLateStat, root);
    tracker.noteEdit(sidLateStat, statTarget, root, {
      toolCallId: 'op-stat-1',
      status: 'in_progress',
      receipt: { path: statTarget, toolCallId: 'op-stat-1', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(statTarget, 'A\n');
    tracker.noteEdit(sidLateStat, statTarget, root, { toolCallId: 'op-stat-1', status: 'completed' });
    rmSync(statTarget, { force: true });
    writeFileSync(statTarget, 'A\n');
    tracker.noteTurnEnded(sidLateStat);

    const origStat = internal.shadow.diffStatChecked.bind(internal.shadow);
    const statEntered = deferred();
    const statRelease = deferred();
    let statPaused = false;
    const statSpy = vi.spyOn(internal.shadow, 'diffStatChecked').mockImplementation(async (r, h, paths, ctx) => {
      if (!statPaused && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        statPaused = true;
        statEntered.resolve();
        await statRelease.promise;
      }
      return origStat(r, h, paths, ctx);
    });
    try {
      const statScanP = tracker.scanTurnEnd(sidLateStat, root);
      await statEntered.promise;
      tracker.noteOpaqueWrite(sidLateStat);
      statRelease.resolve();
      await statScanP;
    } finally {
      statSpy.mockRestore();
    }

    const sStat = internal.sessions.get(sidLateStat)!;
    expect(sStat.confirmedCreated.has(statTarget)).toBe(false);
    expect(sStat.confirmedCreatedMeta.has(statTarget)).toBe(false);
    expect(sStat.protectedUntracked.has(statTarget)).toBe(true);
    expect((await tracker.list(sidLateStat, root)).find((e) => e.path === statTarget)?.verified).toBe(false);

    // 1c. closedPendings 与 closedInFlightStarts 期间迟到 noteOpaqueWrite 同样保留 opaqueWrites 语义
    const sidClosed = 'r12-p1-1-closed';
    const closedTarget = join(root, 'closed-opaque-aba.txt');
    await tracker.onTurnStart(sidClosed, root);
    tracker.noteEdit(sidClosed, closedTarget, root, {
      toolCallId: 'op-cl-1',
      status: 'in_progress',
      receipt: { path: closedTarget, toolCallId: 'op-cl-1', kind: 'full', newText: 'A\n' },
    });
    writeFileSync(closedTarget, 'A\n');
    tracker.noteEdit(sidClosed, closedTarget, root, { toolCallId: 'op-cl-1', status: 'completed' });
    tracker.noteTurnEnded(sidClosed);
    tracker.noteOpaqueWrite(sidClosed);
    rmSync(closedTarget, { force: true });
    writeFileSync(closedTarget, 'A\n');
    await tracker.scanTurnEnd(sidClosed, root);

    const sClosed = internal.sessions.get(sidClosed)!;
    expect(sClosed.confirmedCreated.has(closedTarget)).toBe(false);
    expect(sClosed.protectedUntracked.has(closedTarget)).toBe(true);
    expect((await tracker.list(sidClosed, root)).find((e) => e.path === closedTarget)?.verified).toBe(false);

    const sidEarly = 'r12-p1-1-early';
    const earlyTarget = join(root, 'early-opaque-aba.txt');
    const preEarlyHash = await origSnap(root);
    const gateEarly = deferred();
    const snapEarlySpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async () => {
      await gateEarly.promise;
      return preEarlyHash;
    });
    try {
      const startEarlyP = tracker.onTurnStart(sidEarly, root);
      await vi.waitFor(() => expect(snapEarlySpy).toHaveBeenCalledTimes(1));
      tracker.noteEdit(sidEarly, earlyTarget, root, {
        toolCallId: 'op-er-1',
        status: 'in_progress',
        receipt: { path: earlyTarget, toolCallId: 'op-er-1', kind: 'full', newText: 'A\n' },
      });
      writeFileSync(earlyTarget, 'A\n');
      tracker.noteEdit(sidEarly, earlyTarget, root, { toolCallId: 'op-er-1', status: 'completed' });
      tracker.noteTurnEnded(sidEarly);
      tracker.noteOpaqueWrite(sidEarly);
      rmSync(earlyTarget, { force: true });
      writeFileSync(earlyTarget, 'A\n');
      gateEarly.resolve();
      await startEarlyP;
      await tracker.scanTurnEnd(sidEarly, root);
    } finally {
      snapEarlySpy.mockRestore();
    }

    const sEarly = internal.sessions.get(sidEarly)!;
    expect(sEarly.confirmedCreated.has(earlyTarget)).toBe(false);
    expect(sEarly.protectedUntracked.has(earlyTarget)).toBe(true);
    expect((await tracker.list(sidEarly, root)).find((e) => e.path === earlyTarget)?.verified).toBe(false);
  }, 60000);

  it('R12 P1-2：失败 onTurnStart 对应的并发空扫描不得提前释放上一轮仍在 scanningPendings 中的跨会话写意图', async () => {
    const root = join(userData, 'r12-p1-2-empty-scan-intents');
    mkdirSync(root, { recursive: true });
    const sharedFile = join(root, 'shared-shell.txt');
    writeFileSync(sharedFile, 'base\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sidA = 'r12-p1-2-a';
    const sidB = 'r12-p1-2-b';

    // 同根会话 B 先在共享文件改动前建立基线
    await tracker.onTurnStart(sidB, root);
    // 会话 A Turn 1 登记 shell 写意图并写盘后闭合，进入 scanningPendings 并阻塞在 snapshot
    await tracker.onTurnStart(sidA, root);
    tracker.noteFileCapable(sidA, 'a-sh-1', 'in_progress', 'shell');
    tracker.noteShellPaths(sidA, [sharedFile], root, { toolCallId: 'a-sh-1' });
    writeFileSync(sharedFile, 'written-by-a\n');
    tracker.noteTurnEnded(sidA);

    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    const scanEntered = deferred();
    const scanRelease = deferred();
    let blockedTurn1 = false;
    let failTurn2 = false;
    const snapSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      const caller = (ctx as { caller?: string } | undefined)?.caller;
      if (!blockedTurn1 && caller === 'scanTurnEnd') {
        blockedTurn1 = true;
        scanEntered.resolve();
        await scanRelease.promise;
      }
      if (failTurn2 && caller === 'onTurnStart') {
        failTurn2 = false;
        return null;
      }
      return origSnap(r, ctx);
    });

    try {
      const scanA1 = tracker.scanTurnEnd(sidA, root);
      await scanEntered.promise;
      expect(internal.scanningPendings.get(sidA)?.length).toBe(1);

      // 会话 A Turn 2 启动失败（snapshot 返回 null）后立即闭合与空扫描
      failTurn2 = true;
      await tracker.onTurnStart(sidA, root);
      tracker.noteTurnEnded(sidA);
      await tracker.scanTurnEnd(sidA, root);

      // 关键断言：Turn 1 的 writeIntent 必须仍然存活，能挡住同根会话 B 的重叠 shell 误认领
      const aIntentsBefore = [...internal.writeIntents.values()].filter((i) => i.sessionId === sidA);
      expect(aIntentsBefore).toHaveLength(1);

      tracker.noteFileCapable(sidB, 'b-sh-1', 'in_progress', 'shell');
      tracker.noteShellPaths(sidB, [sharedFile], root, { toolCallId: 'b-sh-1' });
      tracker.noteTurnEnded(sidB);
      await tracker.scanTurnEnd(sidB, root);
      expect(await tracker.list(sidB, root)).toEqual([]);

      scanRelease.resolve();
      await scanA1;
    } finally {
      snapSpy.mockRestore();
    }

    expect((await tracker.list(sidA, root)).map((e) => e.path)).toEqual([sharedFile]);
    expect([...internal.writeIntents.values()].filter((i) => i.sessionId === sidA)).toEqual([]);
  }, 60000);

  it('R12 P1-3：全空白与空串 toolCallId 均进入 shellNamedByTool 并在失败终态回收，同时不与匿名写者互相碰撞', async () => {
    const root = join(userData, 'r12-p1-3-blank-tool-id');
    mkdirSync(root, { recursive: true });
    const wsShellFile = join(root, 'ws-shell.txt');
    const emptyShellFile = join(root, 'empty-shell.txt');
    const anonKeepFile = join(root, 'anon-keep.txt');
    const wsEditFile = join(root, 'ws-edit.txt');
    writeFileSync(wsShellFile, 'base-ws\n');
    writeFileSync(emptyShellFile, 'base-empty\n');
    writeFileSync(anonKeepFile, 'base-anon\n');
    writeFileSync(wsEditFile, 'base-edit\n');

    const tracker = new ChangeTracker();
    const sid = 'r12-p1-3-s1';
    await tracker.onTurnStart(sid, root);

    // 1. 同一回合内：全空白 toolCallId='   ' 失败撤销具名路径与 E2 编辑，同时不影响独立匿名 toolCallId=undefined 的成功路径
    tracker.noteFileCapable(sid, '   ', 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [wsShellFile], root, { toolCallId: '   ' });
    writeFileSync(wsShellFile, 'EXT_IN_WS_WINDOW\n');
    tracker.noteToolTerminal(sid, '   ', 'failed');

    tracker.noteFileCapable(sid, undefined, 'in_progress', 'shell');
    tracker.noteShellPaths(sid, [anonKeepFile], root, { toolCallId: undefined });
    writeFileSync(anonKeepFile, 'AI_ANON_OK\n');
    tracker.noteToolTerminal(sid, undefined, 'completed');

    tracker.noteEdit(sid, wsEditFile, root, { toolCallId: '   ', status: 'in_progress' });
    writeFileSync(wsEditFile, 'EXT_WS_EDIT\n');
    tracker.noteEdit(sid, wsEditFile, root, { toolCallId: '   ', status: 'failed' });

    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);

    const listed = (await tracker.list(sid, root)).map((e) => e.path);
    expect(listed).toEqual([anonKeepFile]);
    expect(listed).not.toContain(wsShellFile);
    expect(listed).not.toContain(wsEditFile);
    const audited = (await tracker.auditList(sid, root)).entries;
    expect(audited.find((e) => e.path === wsShellFile)?.confidence).toBe('suspected');

    // 2. 空串 toolCallId='' 显式传入时同样进入 shellNamedByTool 并由失败终态精确撤销
    const sid2 = 'r12-p1-3-s2';
    await tracker.onTurnStart(sid2, root);
    tracker.noteFileCapable(sid2, '', 'in_progress', 'shell');
    tracker.noteShellPaths(sid2, [emptyShellFile], root, { toolCallId: '' });
    writeFileSync(emptyShellFile, 'EXT_IN_EMPTY_WINDOW\n');
    tracker.noteToolTerminal(sid2, '', 'failed');
    tracker.noteTurnEnded(sid2);
    await tracker.scanTurnEnd(sid2, root);

    expect(await tracker.list(sid2, root)).toEqual([]);
    const audited2 = (await tracker.auditList(sid2, root)).entries;
    expect(audited2.find((e) => e.path === emptyShellFile)?.confidence).toBe('suspected');
  }, 60000);

  it('R12 P2-4 / R13 P1-4：scanTurnEnd 异常关闭无限窗口并保留 FIFO 重试，绝不丢失归属或让 peer 抢写', async () => {
    const root = join(userData, 'r12-p2-4-exception-settle');
    mkdirSync(root, { recursive: true });
    const peerFile = join(root, 'peer-after-throw.txt');
    writeFileSync(peerFile, 'base\n');

    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    // 4a. 首次快照失败：回合退回 closedPendings 队首，写窗口闭合但不释放；peer 不得抢领，恢复后可原回合重试。
    const sidClosed = 'r12-p2-4-closed';
    const sidPeer = 'r12-p2-4-peer';
    await tracker.onTurnStart(sidPeer, root);
    tracker.noteFileCapable(sidPeer, 'peer-sh', 'in_progress', 'shell');
    tracker.noteShellPaths(sidPeer, [peerFile], root, { toolCallId: 'peer-sh' });
    await tracker.onTurnStart(sidClosed, root);
    tracker.noteFileCapable(sidClosed, 'throw-sh-1', 'in_progress', 'shell');
    tracker.noteShellPaths(sidClosed, [peerFile], root, { toolCallId: 'throw-sh-1' });
    writeFileSync(peerFile, 'written-by-closed-turn\n');
    tracker.noteTurnEnded(sidClosed);

    const snapThrowSpy = vi.spyOn(internal.shadow, 'snapshot').mockRejectedValueOnce(new Error('boom-snapshot'));
    try {
      await expect(tracker.scanTurnEnd(sidClosed, root)).rejects.toThrow('boom-snapshot');
    } finally {
      snapThrowSpy.mockRestore();
    }
    expect(internal.scanningPendings.has(sidClosed)).toBe(false);
    expect(internal.closedPendings.get(sidClosed)).toHaveLength(1);
    const closedIntents = [...internal.writeIntents.values()].filter((i) => i.sessionId === sidClosed);
    expect(closedIntents).toHaveLength(1);
    expect(closedIntents[0]?.end).not.toBeNull();

    tracker.noteTurnEnded(sidPeer);
    await tracker.scanTurnEnd(sidPeer, root);
    expect(await tracker.list(sidPeer, root)).toEqual([]);
    await tracker.scanTurnEnd(sidClosed, root);
    expect((await tracker.list(sidClosed, root)).map((e) => e.path)).toEqual([peerFile]);
    expect(internal.closedPendings.has(sidClosed)).toBe(false);
    expect([...internal.writeIntents.values()].filter((i) => i.sessionId === sidClosed)).toEqual([]);

    // 4b. 开放回退路径同样保留 pending 与闭合后的有界 intent；第二次扫描成功后才 settle。
    const sidOpen = 'r12-p2-4-open';
    const openFile = join(root, 'open-throw.txt');
    await tracker.onTurnStart(sidOpen, root);
    tracker.noteFileCapable(sidOpen, 'throw-sh-2', 'in_progress', 'shell');
    tracker.noteShellPaths(sidOpen, [openFile], root, { toolCallId: 'throw-sh-2' });
    writeFileSync(openFile, 'x\n');
    const diffThrowSpy = vi.spyOn(internal.shadow, 'diffNamesChecked').mockRejectedValueOnce(new Error('boom-diff'));
    try {
      await expect(tracker.scanTurnEnd(sidOpen, root)).rejects.toThrow('boom-diff');
    } finally {
      diffThrowSpy.mockRestore();
    }
    expect(internal.pendingTurns.has(sidOpen)).toBe(true);
    expect(internal.scanningPendings.has(sidOpen)).toBe(false);
    const openIntents = [...internal.writeIntents.values()].filter((i) => i.sessionId === sidOpen);
    expect(openIntents).toHaveLength(1);
    expect(openIntents[0]?.end).not.toBeNull();
    await tracker.scanTurnEnd(sidOpen, root);
    expect(internal.pendingTurns.has(sidOpen)).toBe(false);
    expect((await tracker.list(sidOpen, root)).map((e) => e.path)).toContain(openFile);
    expect([...internal.writeIntents.values()].filter((i) => i.sessionId === sidOpen)).toEqual([]);
  }, 60000);

  it('R13 P1-1：带 toolCallId 的迟到 opaque 精准命中重叠/已 settle 旧回合，合法新回合不误伤历史', async () => {
    const root = join(userData, 'r13-p1-1-opaque-overlap');
    mkdirSync(root, { recursive: true });
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const seedVerifiedCreate = async (sid: string, target: string, toolCallId: string): Promise<void> => {
      await tracker.onTurnStart(sid, root);
      tracker.noteEdit(sid, target, root, {
        toolCallId,
        status: 'in_progress',
        receipt: { path: target, toolCallId, kind: 'full', newText: 'A\n' },
      });
      writeFileSync(target, 'A\n');
      tracker.noteEdit(sid, target, root, { toolCallId, status: 'completed' });
    };

    // Turn 1 已落统计并阻塞在 diffStatChecked，Turn 2 打开后注入 Turn 1 的 keyed opaque。
    const sidOverlap = 'r13-p1-1-overlap';
    const overlapTarget = join(root, 'overlap-aba.txt');
    await seedVerifiedCreate(sidOverlap, overlapTarget, 'op-overlap');
    rmSync(overlapTarget, { force: true });
    writeFileSync(overlapTarget, 'A\n');
    tracker.noteTurnEnded(sidOverlap);
    const origStat = internal.shadow.diffStatChecked.bind(internal.shadow);
    const statEntered = deferred();
    const statRelease = deferred();
    let statPaused = false;
    const statSpy = vi.spyOn(internal.shadow, 'diffStatChecked').mockImplementation(async (r, h, paths, ctx) => {
      if (!statPaused && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        statPaused = true;
        statEntered.resolve();
        await statRelease.promise;
      }
      return origStat(r, h, paths, ctx);
    });
    try {
      const scanP = tracker.scanTurnEnd(sidOverlap, root);
      await statEntered.promise;
      await tracker.onTurnStart(sidOverlap, root);
      tracker.noteOpaqueWrite(sidOverlap, 'op-overlap');
      statRelease.resolve();
      await scanP;
    } finally {
      statRelease.resolve();
      statSpy.mockRestore();
    }
    const overlapState = internal.sessions.get(sidOverlap)!;
    expect(overlapState.confirmedCreated.has(overlapTarget)).toBe(false);
    expect(overlapState.protectedUntracked.has(overlapTarget)).toBe(true);
    expect(overlapState.turns[0]?.stats?.['overlap-aba.txt']?.verified).toBe(false);
    expect((await tracker.revert(sidOverlap, root, overlapTarget, true)).reverted).toEqual([]);
    expect(readFileSync(overlapTarget, 'utf8')).toBe('A\n');

    // Turn 2 已闭合时同样必须命中 scanningPendings 中的 Turn 1，而不是 closedPendings 尾部。
    const sidClosedOverlap = 'r13-p1-1-closed-overlap';
    const closedOverlapTarget = join(root, 'closed-overlap-aba.txt');
    await seedVerifiedCreate(sidClosedOverlap, closedOverlapTarget, 'op-closed-overlap');
    rmSync(closedOverlapTarget, { force: true });
    writeFileSync(closedOverlapTarget, 'A\n');
    tracker.noteTurnEnded(sidClosedOverlap);
    const closedEntered = deferred();
    const closedRelease = deferred();
    let closedPaused = false;
    const closedStatSpy = vi.spyOn(internal.shadow, 'diffStatChecked').mockImplementation(async (r, h, paths, ctx) => {
      if (!closedPaused && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        closedPaused = true;
        closedEntered.resolve();
        await closedRelease.promise;
      }
      return origStat(r, h, paths, ctx);
    });
    try {
      const scanP = tracker.scanTurnEnd(sidClosedOverlap, root);
      await closedEntered.promise;
      await tracker.onTurnStart(sidClosedOverlap, root);
      tracker.noteTurnEnded(sidClosedOverlap);
      tracker.noteOpaqueWrite(sidClosedOverlap, 'op-closed-overlap');
      closedRelease.resolve();
      await scanP;
    } finally {
      closedRelease.resolve();
      closedStatSpy.mockRestore();
    }
    const closedOverlapState = internal.sessions.get(sidClosedOverlap)!;
    expect(closedOverlapState.confirmedCreated.has(closedOverlapTarget)).toBe(false);
    expect(closedOverlapState.protectedUntracked.has(closedOverlapTarget)).toBe(true);
    expect(closedOverlapState.turns[0]?.stats?.['closed-overlap-aba.txt']?.verified).toBe(false);

    // 已 settle 后即使下一回合已打开，keyed 迟到信号仍须回伤旧回合的洗白签名。
    const sidSettled = 'r13-p1-1-settled';
    const settledTarget = join(root, 'settled-aba.txt');
    await seedVerifiedCreate(sidSettled, settledTarget, 'op-settled');
    rmSync(settledTarget, { force: true });
    writeFileSync(settledTarget, 'A\n');
    tracker.noteTurnEnded(sidSettled);
    await tracker.scanTurnEnd(sidSettled, root);
    expect(internal.sessions.get(sidSettled)!.turns[0]?.stats?.['settled-aba.txt']?.verified).toBe(true);
    await tracker.onTurnStart(sidSettled, root);
    tracker.noteOpaqueWrite(sidSettled, 'op-settled');
    const settledState = internal.sessions.get(sidSettled)!;
    expect(settledState.confirmedCreated.has(settledTarget)).toBe(false);
    expect(settledState.protectedUntracked.has(settledTarget)).toBe(true);
    expect(settledState.turns[0]?.stats?.['settled-aba.txt']?.verified).toBe(false);
    expect((await tracker.revert(sidSettled, root, settledTarget, true)).reverted).toEqual([]);

    const sidIdle = 'r13-p1-1-settled-idle';
    const idleTarget = join(root, 'settled-idle-aba.txt');
    await seedVerifiedCreate(sidIdle, idleTarget, 'op-settled-idle');
    rmSync(idleTarget, { force: true });
    writeFileSync(idleTarget, 'A\n');
    tracker.noteTurnEnded(sidIdle);
    await tracker.scanTurnEnd(sidIdle, root);
    tracker.noteOpaqueWrite(sidIdle, 'op-settled-idle');
    expect(internal.sessions.get(sidIdle)!.confirmedCreated.has(idleTarget)).toBe(false);
    expect(internal.sessions.get(sidIdle)!.protectedUntracked.has(idleTarget)).toBe(true);
    expect(internal.sessions.get(sidIdle)!.turns[0]?.stats?.['settled-idle-aba.txt']?.verified).toBe(false);

    // 合法 Turn 2 的新 toolCallId 只毒化自己，不得撤销已正常完成 Turn 1 的签名或 verified。
    const sidLegit = 'r13-p1-1-legit';
    const legitTarget = join(root, 'legit-history.txt');
    await seedVerifiedCreate(sidLegit, legitTarget, 'op-history');
    tracker.noteTurnEnded(sidLegit);
    await tracker.scanTurnEnd(sidLegit, root);
    await tracker.onTurnStart(sidLegit, root);
    tracker.noteOpaqueWrite(sidLegit, 'op-brand-new-turn');
    tracker.noteOpaqueWrite(sidLegit);
    const legitState = internal.sessions.get(sidLegit)!;
    expect(internal.pendingTurns.get(sidLegit)?.opaqueWrites).toBe(true);
    expect(legitState.confirmedCreated.has(legitTarget)).toBe(true);
    expect(legitState.protectedUntracked.has(legitTarget)).toBe(false);
    expect(legitState.turns[0]?.stats?.['legit-history.txt']?.verified).toBe(true);
  }, 60000);

  it('R13 P1-2：相同匿名 ownerKey 的跨回合 writeIntents 分回合隔离，旧回合 settle 不释放新回合保护', async () => {
    const root = join(userData, 'r13-p1-2-intent-turn-key');
    mkdirSync(root, { recursive: true });
    const first = join(root, 'first.txt');
    const second = join(root, 'second.txt');
    writeFileSync(first, 'base\n');
    writeFileSync(second, 'base\n');
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sidA = 'r13-p1-2-a';
    const sidB = 'r13-p1-2-b';

    await tracker.onTurnStart(sidA, root);
    tracker.noteFileCapable(sidA, '', 'in_progress', 'shell');
    tracker.noteShellPaths(sidA, [first], root, { toolCallId: '' });
    writeFileSync(first, 'A1\n');
    tracker.noteTurnEnded(sidA);

    const origSnap = internal.shadow.snapshot.bind(internal.shadow);
    const entered = deferred();
    const release = deferred();
    let paused = false;
    const snapSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      if (!paused && (ctx as { caller?: string } | undefined)?.caller === 'scanTurnEnd') {
        paused = true;
        entered.resolve();
        await release.promise;
      }
      return origSnap(r, ctx);
    });
    let turn2HadOwnIntent = false;
    try {
      const scanA1 = tracker.scanTurnEnd(sidA, root);
      await entered.promise;
      await tracker.onTurnStart(sidA, root);
      tracker.noteFileCapable(sidA, '', 'in_progress', 'shell');
      tracker.noteShellPaths(sidA, [second], root, { toolCallId: '' });
      const turn2 = internal.pendingTurns.get(sidA)!;
      turn2HadOwnIntent = [...internal.writeIntents.values()].some((i) => i.owner === turn2 && i.end === null);
      release.resolve();
      await scanA1;

      await tracker.onTurnStart(sidB, root);
      tracker.noteFileCapable(sidB, 'b-sh', 'in_progress', 'shell');
      tracker.noteShellPaths(sidB, [second], root, { toolCallId: 'b-sh' });
      writeFileSync(second, 'A2\n');
      tracker.noteTurnEnded(sidB);
      await tracker.scanTurnEnd(sidB, root);
    } finally {
      release.resolve();
      snapSpy.mockRestore();
    }
    tracker.noteToolTerminal(sidA, '', 'completed');
    const turn2IntentsAfterTerminal = [...internal.writeIntents.values()].filter((i) => i.sessionId === sidA);
    expect(turn2IntentsAfterTerminal).toHaveLength(1);
    expect(turn2IntentsAfterTerminal[0]?.end).not.toBeNull();
    tracker.noteTurnEnded(sidA);
    await tracker.scanTurnEnd(sidA, root);
    expect(turn2HadOwnIntent).toBe(true);
    expect((await tracker.list(sidA, root)).map((e) => e.path)).toContain(second);
    expect(await tracker.list(sidB, root)).toEqual([]);
    expect((await tracker.auditList(sidB, root)).entries.map((e) => e.path)).toContain(second);
  }, 60000);

  it('R13 P1-3：空串/undefined 普通 E2 在 open/closed 失败时精确撤销，成功匿名写者引用不被误伤', async () => {
    const root = join(userData, 'r13-p1-3-anonymous-e2');
    mkdirSync(root, { recursive: true });
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;

    const openTarget = join(root, 'open-failed.txt');
    writeFileSync(openTarget, 'base\n');
    await tracker.onTurnStart('r13-p1-3-open', root);
    tracker.noteEdit('r13-p1-3-open', openTarget, root, { toolCallId: '', status: 'in_progress' });
    writeFileSync(openTarget, 'partial\n');
    tracker.noteEdit('r13-p1-3-open', openTarget, root, { toolCallId: '', status: 'failed' });
    tracker.noteToolTerminal('r13-p1-3-open', '', 'failed');
    tracker.noteTurnEnded('r13-p1-3-open');
    await tracker.scanTurnEnd('r13-p1-3-open', root);

    const closedTarget = join(root, 'closed-failed.txt');
    writeFileSync(closedTarget, 'base\n');
    await tracker.onTurnStart('r13-p1-3-closed', root);
    tracker.noteEdit('r13-p1-3-closed', closedTarget, root, { status: 'in_progress' });
    writeFileSync(closedTarget, 'partial\n');
    tracker.noteTurnEnded('r13-p1-3-closed');
    tracker.noteEdit('r13-p1-3-closed', closedTarget, root, { status: 'failed' });
    tracker.noteToolTerminal('r13-p1-3-closed', undefined, 'failed');
    await tracker.scanTurnEnd('r13-p1-3-closed', root);

    const sharedTarget = join(root, 'shared-success.txt');
    writeFileSync(sharedTarget, 'base\n');
    await tracker.onTurnStart('r13-p1-3-shared', root);
    tracker.noteEdit('r13-p1-3-shared', sharedTarget, root, { status: 'in_progress' });
    writeFileSync(sharedTarget, 'successful-anonymous\n');
    tracker.noteEdit('r13-p1-3-shared', sharedTarget, root, { status: 'completed' });
    tracker.noteToolTerminal('r13-p1-3-shared', undefined, 'completed');
    tracker.noteEdit('r13-p1-3-shared', sharedTarget, root, { toolCallId: '', status: 'in_progress' });
    tracker.noteEdit('r13-p1-3-shared', sharedTarget, root, { toolCallId: '', status: 'failed' });
    tracker.noteToolTerminal('r13-p1-3-shared', '', 'failed');
    tracker.noteTurnEnded('r13-p1-3-shared');
    await tracker.scanTurnEnd('r13-p1-3-shared', root);

    expect(await tracker.list('r13-p1-3-open', root)).toEqual([]);
    expect(await tracker.list('r13-p1-3-closed', root)).toEqual([]);
    for (const [sid, target] of [
      ['r13-p1-3-open', openTarget],
      ['r13-p1-3-closed', closedTarget],
    ] as const) {
      const s = internal.sessions.get(sid)!;
      expect(s.touched.has(target)).toBe(false);
      expect(s.evidence.has(target)).toBe(false);
      expect(s.turns.flatMap((t) => t.files)).not.toContain(basename(target));
    }
    expect((await tracker.list('r13-p1-3-shared', root)).map((e) => e.path)).toContain(sharedTarget);
  }, 60000);

  it('R13 P2：全空白与匿名 owner 键直接隔离，同路径正反向及顺序回收均保留另一成功写者', async () => {
    expect(ownerKeyOfToolId('   ')).not.toBe(ANON_OWNER_KEY);
    expect(ownerKeyOfToolId('   ')).toBe('tool:   ');
    expect(ownerKeyOfToolId('')).toBe(ANON_OWNER_KEY);
    expect(ownerKeyOfToolId(undefined)).toBe(ANON_OWNER_KEY);

    const root = join(userData, 'r13-p2-owner-namespace');
    mkdirSync(root, { recursive: true });
    const tracker = new ChangeTracker();
    const internal = tracker as unknown as TrackerInternals;
    const sid = 'r13-p2-s1';
    const first = join(root, 'ws-fails.txt');
    const second = join(root, 'anon-fails.txt');
    const sequential = join(root, 'sequential.txt');
    for (const target of [first, second, sequential]) writeFileSync(target, 'base\n');

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, first, root, { toolCallId: '   ', status: 'in_progress' });
    tracker.noteEdit(sid, first, root, { status: 'in_progress' });
    writeFileSync(first, 'concurrent\n');
    tracker.noteEdit(sid, first, root, { toolCallId: '   ', status: 'failed' });
    tracker.noteToolTerminal(sid, '   ', 'failed');
    expect(internal.pendingTurns.get(sid)?.successOwners?.get('ws-fails.txt')?.has(ANON_OWNER_KEY)).toBe(true);
    expect(internal.sessions.get(sid)!.touched.has(first)).toBe(true);
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);
    expect((await tracker.list(sid, root)).map((e) => e.path)).toContain(first);

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, second, root, { status: 'in_progress' });
    tracker.noteEdit(sid, second, root, { toolCallId: '   ', status: 'in_progress' });
    writeFileSync(second, 'reverse\n');
    tracker.noteEdit(sid, second, root, { status: 'failed' });
    tracker.noteToolTerminal(sid, undefined, 'failed');
    expect(internal.pendingTurns.get(sid)?.successOwners?.get('anon-fails.txt')?.has('tool:   ')).toBe(true);
    expect(internal.sessions.get(sid)!.touched.has(second)).toBe(true);
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);
    expect((await tracker.list(sid, root)).map((e) => e.path)).toContain(second);

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, sequential, root, { toolCallId: '   ', status: 'in_progress' });
    writeFileSync(sequential, 'sequential-success\n');
    tracker.noteEdit(sid, sequential, root, { toolCallId: '   ', status: 'completed' });
    tracker.noteToolTerminal(sid, '   ', 'completed');
    tracker.noteEdit(sid, sequential, root, { status: 'failed' });
    tracker.noteToolTerminal(sid, undefined, 'failed');
    expect(internal.pendingTurns.get(sid)?.successOwners?.get('sequential.txt')?.has('tool:   ')).toBe(true);
    expect(internal.sessions.get(sid)!.touched.has(sequential)).toBe(true);
    tracker.noteTurnEnded(sid);
    await tracker.scanTurnEnd(sid, root);
    expect((await tracker.list(sid, root)).map((e) => e.path)).toContain(sequential);
  }, 60000);
});
