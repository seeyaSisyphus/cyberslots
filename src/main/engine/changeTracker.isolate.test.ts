import { existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const userData = vi.hoisted(() => {
  const sep = process.platform === 'win32' ? '\\' : '/';
  const raw = process.env.TEMP || process.env.TMP || (process.platform === 'win32' ? process.cwd() : '/tmp');
  const base = /^([A-Za-z]:[\\/]|\\|\/)/.test(raw) ? raw : `${process.cwd()}${sep}${raw}`;
  return `${base}${sep}cs-ct-isolate-${process.pid}-${Date.now()}`;
});

vi.mock('electron', () => ({
  app: { getPath: () => userData },
}));
vi.mock('./shadowGit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./shadowGit')>();
  return {
    ...actual,
    isDriveRoot: (r: string): boolean => r === '/__mock_drive_root__' || actual.isDriveRoot(r),
  };
});

import { ChangeTracker } from './changeTracker';
import { createInFlightTurnStart } from './changeTrackerAttribution';
import { trackToolUpsertAttribution } from './fileMutationRisk';
import { ShadowGit } from './shadowGit';
import { changeTrackerSeam } from '../../../test/helpers/engineCompatibility/adapterTestSeams';

afterAll(() => {
  rmSync(userData, { recursive: true, force: true });
});

describe('ChangeTracker.inspectForIsolate', () => {
  const root = join(userData, 'repo');

  beforeAll(() => {
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, 'index.ts'), 'export const v = 1;\n');
  });

  it('allows a clean brand-new session without triggering shadow.ensure', async () => {
    const tracker = new ChangeTracker();
    const res = await tracker.inspectForIsolate('fresh-session', root);
    expect(res).toEqual({
      shadowUnavailable: false,
      shadowRefusal: null,
      ledgerUnavailable: false,
      closedScanPending: false,
      openTurnPending: false,
      openTurnUnverifiedWrite: false,
      unverifiedClosedTurn: false,
      inFlightScan: false,
      hasBaseline: false,
      missingBaselineAfterTurns: false,
      changedCount: 0,
    });
    expect(existsSync(join(userData, 'shadow-git', ShadowGit.repoNameFor(root)))).toBe(false);
  });

  it('lazy-loads persisted disk ledger and detects changedCount from touched/accepted', async () => {
    const t1 = new ChangeTracker();
    const sid = 'persisted-touched';
    await t1.onTurnStart(sid, root);
    const fileA = join(root, 'a.ts');
    writeFileSync(fileA, 'export const a = 1;\n');
    t1.noteEdit(sid, fileA, root);
    await t1.scanTurnEnd(sid, root);

    const t2 = new ChangeTracker();
    const res = await t2.inspectForIsolate(sid, root);
    expect(res.ledgerUnavailable).toBe(false);
    expect(res.inFlightScan).toBe(false);
    expect(res.missingBaselineAfterTurns).toBe(false);
    expect(res.changedCount).toBe(1);
  }, 60000);

  it('detects accepted-only changes from persisted ledger after revert/accept cleanup', async () => {
    const tracker = new ChangeTracker();
    const sid = 'accepted-session';
    const fileB = join(root, 'b.ts');
    writeFileSync(fileB, 'export const b = 1;\n');
    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, fileB, root);
    writeFileSync(fileB, 'export const b = 2;\n');
    await tracker.scanTurnEnd(sid, root);
    await tracker.accept(sid, root, fileB);

    const fresh = new ChangeTracker();
    const res = await fresh.inspectForIsolate(sid, root);
    expect(res.changedCount).toBe(1);
  }, 60000);

  it('fails closed (ledgerUnavailable=true) on corrupt ledger JSON and clears on clear/rebindRoot', async () => {
    const sid = 'corrupt-session';
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });
    writeFileSync(join(changesDir, `${sid}.json`), '{ not-valid-json');

    const tracker = new ChangeTracker();
    const res = await tracker.inspectForIsolate(sid, root);
    expect(res.ledgerUnavailable).toBe(true);

    tracker.clear(sid);
    const afterClear = await tracker.inspectForIsolate(sid, root);
    expect(afterClear.ledgerUnavailable).toBe(false);

    writeFileSync(join(changesDir, `${sid}.json`), '{ broken again');
    const tracker2 = new ChangeTracker();
    expect((await tracker2.inspectForIsolate(sid, root)).ledgerUnavailable).toBe(true);
    await tracker2.rebindRoot(sid, root, false);
    expect((await tracker2.inspectForIsolate(sid, root)).ledgerUnavailable).toBe(false);
  });

  it('flags missingBaselineAfterTurns when nextTurnSeq > 1 and baselineHash is null', async () => {
    const sid = 'missing-baseline';
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });
    writeFileSync(
      join(changesDir, `${sid}.json`),
      JSON.stringify({
        baselineHash: null,
        touched: {},
        accepted: {},
        marks: [],
        turns: [],
        nextTurnSeq: 2,
      }),
    );

    const tracker = new ChangeTracker();
    const res = await tracker.inspectForIsolate(sid, root);
    expect(res.missingBaselineAfterTurns).toBe(true);
    expect(res.ledgerUnavailable).toBe(false);
  });

  it('detects pendingTurns and closedPendings as inFlightScan and counts direct-reported pending paths', async () => {
    const tracker = new ChangeTracker();
    const sidPending = 'pending-turn-session';
    const internal = changeTrackerSeam(tracker);
    internal.pendingTurns.set(sidPending, {
      hash: 'a'.repeat(40),
      ts: Date.now(),
      files: new Set([join(root, 'p1.ts')]),
      shellNamed: new Set([join(root, 'p2.ts')]),
      toolPaths: new Map([['t1', new Set([join(root, 'p3.ts')])]]),
      allowUnattributed: false,
      seq: 1,
    });
    const rPending = await tracker.inspectForIsolate(sidPending, root);
    expect(rPending.inFlightScan).toBe(true);
    expect(rPending.openTurnPending).toBe(true);
    expect(rPending.closedScanPending).toBe(false);
    expect(rPending.openTurnUnverifiedWrite).toBe(false);
    expect(rPending.changedCount).toBe(3);

    const sidClosed = 'closed-pending-session';
    internal.closedPendings.set(sidClosed, [
      {
        hash: 'b'.repeat(40),
        ts: Date.now(),
        files: new Set([join(root, 'c1.ts')]),
        allowUnattributed: false,
        seq: 1,
      },
    ]);
    const rClosed = await tracker.inspectForIsolate(sidClosed, root);
    expect(rClosed.inFlightScan).toBe(true);
    expect(rClosed.closedScanPending).toBe(true);
    expect(rClosed.openTurnPending).toBe(false);
    expect(rClosed.changedCount).toBe(1);
  });

  it('blocks drive root, recorded shadow refusal, and recent diff failure without ensure', async () => {
    const tracker = new ChangeTracker();
    const driveRoot = process.platform === 'win32' ? 'C:\\' : '/__mock_drive_root__';
    const driveRes = await tracker.inspectForIsolate('drive-session', driveRoot);
    expect(driveRes.shadowUnavailable).toBe(true);
    expect(driveRes.shadowRefusal).toEqual({ reason: 'drive-root' });

    const refusedRoot = join(userData, 'refused-root');
    mkdirSync(refusedRoot, { recursive: true });
    const internal = changeTrackerSeam(tracker);
    internal.shadow.refusals.set(refusedRoot, { reason: 'too-large', files: 250_000 });
    const refRes = await tracker.inspectForIsolate('refused-session', refusedRoot);
    expect(refRes.shadowUnavailable).toBe(true);
    expect(refRes.shadowRefusal).toEqual({ reason: 'too-large', files: 250_000 });

    const diffFailedRoot = join(userData, 'diff-failed-root');
    mkdirSync(diffFailedRoot, { recursive: true });
    internal.shadow.diffFailedRoots.add(diffFailedRoot);
    const diffRes = await tracker.inspectForIsolate('diff-failed-session', diffFailedRoot);
    expect(diffRes.shadowUnavailable).toBe(true);
    expect(diffRes.shadowRefusal).toBeNull();
  });

  it('expands linked sessions for changedCount and corrupt ledger propagation', async () => {
    const hostSid = 'linked-host';
    const childSid = 'linked-builder';
    const corruptChildSid = 'linked-corrupt-builder';
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });
    writeFileSync(join(changesDir, `${corruptChildSid}.json`), '{ broken-child');

    const tracker = new ChangeTracker();
    const internal = changeTrackerSeam(tracker);
    internal.loaded.add(hostSid);
    internal.loaded.add(childSid);
    internal.sessions.set(childSid, {
      baselineHash: 'c'.repeat(40),
      touched: new Map([[join(root, 'builder-edit.ts'), 100]]),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map(),
      nextTurnSeq: 2,
    });
    internal.sessions.set(hostSid, {
      baselineHash: 'd'.repeat(40),
      touched: new Map(),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map([
        [childSid, root],
        [corruptChildSid, root],
      ]),
      nextTurnSeq: 2,
    });

    const res = await tracker.inspectForIsolate(hostSid, root);
    expect(res.changedCount).toBe(1);
    expect(res.ledgerUnavailable).toBe(true);
  });

  it('distinguishes read-only open turn from openTurnUnverifiedWrite and supports discardOpenPendingTurn (P0-3)', async () => {
    const tracker = new ChangeTracker();
    const sid = 'plan-open-turn';
    await tracker.onTurnStart(sid, root);
    // 纯读工具终态不得把 anySuccessfulMutation 置 true
    tracker.noteToolTerminal(sid, 'read-1', 'completed');

    const readOnlyRes = await tracker.inspectForIsolate(sid, root);
    expect(readOnlyRes.hasBaseline).toBe(true);
    expect(readOnlyRes.openTurnPending).toBe(true);
    expect(readOnlyRes.closedScanPending).toBe(false);
    expect(readOnlyRes.openTurnUnverifiedWrite).toBe(false);

    // 可写 shell / 不透明写 / 已登记文件工具完成 -> 必须置 openTurnUnverifiedWrite=true
    tracker.noteFileCapable(sid, 'sh-1', 'in_progress', 'shell');
    const shellRes = await tracker.inspectForIsolate(sid, root);
    expect(shellRes.openTurnUnverifiedWrite).toBe(true);

    // discardOpenPendingTurn 仅清理内存态 pendingTurn/window/intent，绝不动持久化台账
    tracker.discardOpenPendingTurn(sid);
    const afterDiscard = await tracker.inspectForIsolate(sid, root);
    expect(afterDiscard.openTurnPending).toBe(false);
    expect(afterDiscard.openTurnUnverifiedWrite).toBe(false);
    expect(afterDiscard.hasBaseline).toBe(true);

    const sidEdit = 'plan-open-edit-terminal';
    await tracker.onTurnStart(sidEdit, root);
    tracker.noteFileCapable(sidEdit, 'ed-1', 'completed', 'edit');
    expect((await tracker.inspectForIsolate(sidEdit, root)).openTurnUnverifiedWrite).toBe(true);
  }, 60000);

  it('fails closed on invalid-schema JSON ledger and preserves missingBaselineAfterTurns across restart (P1-2)', async () => {
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });
    const badSchemaSid = 'bad-schema-json';
    writeFileSync(join(changesDir, `${badSchemaSid}.json`), JSON.stringify({ foo: 1, bar: 'unexpected' }));

    const t1 = new ChangeTracker();
    const badRes = await t1.inspectForIsolate(badSchemaSid, root);
    expect(badRes.ledgerUnavailable).toBe(true);

    // nextTurnSeq > 1 且 baselineHash === null 时 persist 不应删盘，重启后仍报 missingBaselineAfterTurns
    const missingBaseSid = 'persist-missing-base';
    await t1.onTurnStart(missingBaseSid, root);
    const internal = changeTrackerSeam(t1);
    const st = internal.sessions.get(missingBaseSid)!;
    st.baselineHash = null;
    st.nextTurnSeq = 2;
    internal.persist(missingBaseSid);

    expect(existsSync(join(changesDir, `${missingBaseSid}.json`))).toBe(true);
    const t2 = new ChangeTracker();
    const reloaded = await t2.inspectForIsolate(missingBaseSid, root);
    expect(reloaded.missingBaselineAfterTurns).toBe(true);
    expect(reloaded.hasBaseline).toBe(false);
  }, 60000);

  it('recursively checks multi-hop linked chains and deduplicates touched vs pending paths (P1-2, P2-4)', async () => {
    const sid = 'dedup-and-bfs';
    const childA = 'bfs-child-a';
    const childB = 'bfs-child-b';
    const tracker = new ChangeTracker();
    const childBRefusedRoot = join(userData, 'bfs-refused-root');
    mkdirSync(childBRefusedRoot, { recursive: true });

    const internal = changeTrackerSeam(tracker);
    internal.loaded.add(sid);
    internal.loaded.add(childA);
    internal.loaded.add(childB);
    internal.shadow.refusals.set(childBRefusedRoot, { reason: 'too-large', files: 100 });

    const dupAbs = join(root, 'dup.ts');
    internal.sessions.set(sid, {
      baselineHash: 'e'.repeat(40),
      touched: new Map([[dupAbs, 100]]),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map([[childA, root]]),
      nextTurnSeq: 2,
    });
    // pending.files 用相对路径 'dup.ts'，应与 touched 的绝对路径归一去重为 1（P2-4）
    internal.pendingTurns.set(sid, {
      hash: 'e'.repeat(40),
      ts: 1,
      files: new Set(['dup.ts']),
      allowUnattributed: false,
      closed: false,
      seq: 2,
    });
    internal.sessions.set(childA, {
      baselineHash: null,
      touched: new Map([[dupAbs, 200]]),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map([
        [childB, childBRefusedRoot],
        [sid, root], // 环回防死循环
      ]),
      nextTurnSeq: 2,
    });
    internal.sessions.set(childB, {
      baselineHash: 'f'.repeat(40),
      touched: new Map(),
      accepted: new Map(),
      marks: [],
      turns: [],
      auditTurns: [],
      suspectTurns: [],
      evidence: new Map(),
      lastWriteHash: new Map(),
      protectedUntracked: new Set(),
      confirmedCreated: new Set(),
      confirmedCreatedMeta: new Map(),
      linked: new Map(),
      nextTurnSeq: 2,
    });
    internal.closedPendings.set(childB, [
      {
        hash: 'f'.repeat(40),
        ts: 2,
        files: new Set(['nested.ts']),
        allowUnattributed: false,
        seq: 2,
      },
    ]);

    const res = await tracker.inspectForIsolate(sid, root);
    expect(res.changedCount).toBe(2); // dup.ts (归一去重) + childB/nested.ts
    expect(res.closedScanPending).toBe(true);
    expect(res.openTurnPending).toBe(true);
    expect(res.missingBaselineAfterTurns).toBe(true); // childA
    expect(res.shadowUnavailable).toBe(true); // childBRefusedRoot
    expect(res.shadowRefusal).toEqual({ reason: 'too-large', files: 100 });
  });

  it('does not poison openTurnUnverifiedWrite on multi-tick read-only Explore subagent replay via trackToolUpsertAttribution (P0-1)', async () => {
    const tracker = new ChangeTracker();
    const sid = 'explore-subagent-replay';
    await tracker.onTurnStart(sid, root);

    const readTranscript = [
      {
        kind: 'tool_call' as const,
        seq: 1,
        ts: 1,
        toolCallId: 'read-call-1',
        toolKind: 'read',
        toolName: 'read_file',
        text: 'Read index.ts',
        input: JSON.stringify({ path: join(root, 'index.ts') }),
        ok: true,
        streaming: false,
      },
      {
        kind: 'tool_result' as const,
        seq: 2,
        ts: 2,
        toolCallId: 'read-call-1',
        text: 'export const v = 1;\n',
        ok: true,
      },
    ];

    // Tick 1: Explore subagent running with completed Read inside transcript
    trackToolUpsertAttribution(tracker, sid, root, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'task-explore-1',
      toolKind: 'task',
      toolName: 'task',
      status: 'in_progress',
      content: {
        subagent: { agentType: 'Explore' },
        progress: { transcript: readTranscript },
      },
    });
    // Tick 2: repeated progress.transcript replay + subagent completion
    trackToolUpsertAttribution(tracker, sid, root, {
      type: 'tool.upsert',
      turnId: 1,
      toolCallId: 'task-explore-1',
      toolKind: 'task',
      toolName: 'task',
      status: 'completed',
      content: {
        subagent: { agentType: 'Explore' },
        progress: { transcript: readTranscript },
      },
    });

    const res = await tracker.inspectForIsolate(sid, root);
    expect(res.openTurnPending).toBe(true);
    expect(res.openTurnUnverifiedWrite).toBe(false);
  }, 60000);

  it('ignores duplicate/anonymous read-only noteToolTerminal and kind=other while tracking real write tools (P0-1)', async () => {
    const tracker = new ChangeTracker();
    const sidRead = 'readonly-dup-anon';
    await tracker.onTurnStart(sidRead, root);
    tracker.noteToolTerminal(sidRead, undefined, 'completed');
    tracker.noteToolTerminal(sidRead, undefined, 'completed');
    tracker.noteToolTerminal(sidRead, 'read-1', 'completed');
    tracker.noteToolTerminal(sidRead, 'read-1', 'completed');
    tracker.noteFileCapable(sidRead, 'other-1', 'completed', 'other');

    const readRes = await tracker.inspectForIsolate(sidRead, root);
    expect(readRes.openTurnPending).toBe(true);
    expect(readRes.openTurnUnverifiedWrite).toBe(false);

    const sidWrite = 'real-write-tool-terminal';
    await tracker.onTurnStart(sidWrite, root);
    tracker.noteFileCapable(sidWrite, 'edit-1', 'in_progress', 'edit');
    tracker.noteToolTerminal(sidWrite, 'edit-1', 'completed');

    const writeRes = await tracker.inspectForIsolate(sidWrite, root);
    expect(writeRes.openTurnPending).toBe(true);
    expect(writeRes.openTurnUnverifiedWrite).toBe(true);
  }, 60000);

  it('persists unverifiedClosedTurn fail-closed across restarts on dirty discard while keeping clean read-only discard clean (P0-2)', async () => {
    const t1 = new ChangeTracker();
    const sidDirty = 'discard-dirty-persisted';
    await t1.onTurnStart(sidDirty, root);
    t1.noteFileCapable(sidDirty, 'sh-1', 'in_progress', 'shell');
    t1.discardOpenPendingTurn(sidDirty);

    const dirtyCheck = await t1.inspectForIsolate(sidDirty, root);
    expect(dirtyCheck.openTurnPending).toBe(false);
    expect(dirtyCheck.unverifiedClosedTurn).toBe(true);
    expect(dirtyCheck.hasBaseline).toBe(true);

    const t2 = new ChangeTracker();
    const reloadedDirty = await t2.inspectForIsolate(sidDirty, root);
    expect(reloadedDirty.unverifiedClosedTurn).toBe(true);
    expect(reloadedDirty.hasBaseline).toBe(true);

    const sidClean = 'discard-clean-readonly';
    await t1.onTurnStart(sidClean, root);
    t1.noteToolTerminal(sidClean, 'read-1', 'completed');
    t1.discardOpenPendingTurn(sidClean);

    const cleanCheck = await t1.inspectForIsolate(sidClean, root);
    expect(cleanCheck.openTurnPending).toBe(false);
    expect(cleanCheck.unverifiedClosedTurn).toBe(false);
    expect(cleanCheck.hasBaseline).toBe(true);

    const t3 = new ChangeTracker();
    const reloadedClean = await t3.inspectForIsolate(sidClean, root);
    expect(reloadedClean.unverifiedClosedTurn).toBe(false);
    expect(reloadedClean.openTurnPending).toBe(false);
  }, 60000);

  it('fences in-flight onTurnStart snapshot when discardOpenPendingTurn runs before snapshot resolves (P2-1)', async () => {
    const tracker = new ChangeTracker();
    const sid = 'inflight-start-discard-race';
    // 先完成一个干净回合使基线落定，再测下一回合 in-flight onTurnStart 竞态。
    await tracker.onTurnStart(sid, root);
    await tracker.scanTurnEnd(sid, root);

    const internal = changeTrackerSeam(tracker);
    const origSnapshot = internal.shadow.snapshot.bind(internal.shadow);
    let releaseSnapshot!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseSnapshot = resolve;
    });
    const spy = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async (r, ctx) => {
      await gate;
      return origSnapshot(r, ctx);
    });

    const pendingStart = tracker.onTurnStart(sid, root);
    await vi.waitFor(() => expect(spy).toHaveBeenCalledTimes(1));

    tracker.discardOpenPendingTurn(sid);
    releaseSnapshot();
    await pendingStart;

    const afterRace = await tracker.inspectForIsolate(sid, root);
    expect(afterRace.openTurnPending).toBe(false);
    expect(afterRace.inFlightScan).toBe(false);
    expect(afterRace.unverifiedClosedTurn).toBe(false);
  }, 60000);

  it('captures shell & opaque writes during in-flight onTurnStart snapshot and fails closed on discard or post-snapshot inspect (Round 3 P1-1)', async () => {
    const tracker = new ChangeTracker();
    const internal = changeTrackerSeam(tracker);
    const origSnapshot = internal.shadow.snapshot.bind(internal.shadow);

    // 场景 1：Turn 2 onTurnStart 快照在途期间出现可写 shell，且在快照完成前会话被 close(discard) → 必须持久化 unverifiedClosedTurn=true
    const sidDiscard = 'inflight-write-then-discard';
    await tracker.onTurnStart(sidDiscard, root);
    await tracker.scanTurnEnd(sidDiscard, root);

    let release1!: () => void;
    const gate1 = new Promise<void>((resolve) => {
      release1 = resolve;
    });
    const spy1 = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async (r, ctx) => {
      await gate1;
      return origSnapshot(r, ctx);
    });
    const start1 = tracker.onTurnStart(sidDiscard, root);
    await vi.waitFor(() => expect(spy1).toHaveBeenCalledTimes(1));

    tracker.noteFileCapable(sidDiscard, 'sh-inflight', 'in_progress', 'shell');
    const duringCheck = await tracker.inspectForIsolate(sidDiscard, root);
    expect(duringCheck.openTurnPending).toBe(true);
    expect(duringCheck.openTurnUnverifiedWrite).toBe(true);

    tracker.discardOpenPendingTurn(sidDiscard);
    release1();
    await start1;
    spy1.mockRestore();

    const afterDiscard = await tracker.inspectForIsolate(sidDiscard, root);
    expect(afterDiscard.openTurnPending).toBe(false);
    expect(afterDiscard.unverifiedClosedTurn).toBe(true);

    const reloaded = await new ChangeTracker().inspectForIsolate(sidDiscard, root);
    expect(reloaded.unverifiedClosedTurn).toBe(true);

    // 场景 2：Turn 2 快照在途期间出现 opaque write，快照完成后 fold 进 PendingTurn，Plan awaiting 仍必拒 openTurnUnverifiedWrite=true
    const sidFold = 'inflight-opaque-fold';
    await tracker.onTurnStart(sidFold, root);
    await tracker.scanTurnEnd(sidFold, root);

    let release2!: () => void;
    const gate2 = new Promise<void>((resolve) => {
      release2 = resolve;
    });
    const spy2 = vi.spyOn(internal.shadow, 'snapshot').mockImplementationOnce(async (r, ctx) => {
      await gate2;
      return origSnapshot(r, ctx);
    });
    const start2 = tracker.onTurnStart(sidFold, root);
    await vi.waitFor(() => expect(spy2).toHaveBeenCalledTimes(1));

    tracker.noteOpaqueWrite(sidFold);
    const beforeResolve = await tracker.inspectForIsolate(sidFold, root);
    expect(beforeResolve.openTurnPending).toBe(true);
    expect(beforeResolve.openTurnUnverifiedWrite).toBe(true);

    release2();
    await start2;
    spy2.mockRestore();

    const afterResolve = await tracker.inspectForIsolate(sidFold, root);
    expect(afterResolve.openTurnPending).toBe(true);
    expect(afterResolve.openTurnUnverifiedWrite).toBe(true);

    // 场景 3：onTurnStart 在 awaitRebind 期间被 discardOpenPendingTurn，rebind 结束后不得装回僵尸 pending
    const sidRebind = 'inflight-rebind-discard';
    let releaseRebind!: () => void;
    const rebindGate = new Promise<void>((resolve) => {
      releaseRebind = resolve;
    });
    const rebindSpy = vi.spyOn(internal.shadow, 'snapshot').mockImplementation(async (r, ctx) => {
      if ((ctx as { caller?: string } | undefined)?.caller === 'rebindRoot') {
        await rebindGate;
      }
      return origSnapshot(r, ctx);
    });
    const rebindPromise = tracker.rebindRoot(sidRebind, root, true);
    await vi.waitFor(() => expect(rebindSpy).toHaveBeenCalledTimes(1));

    const startAfterRebind = tracker.onTurnStart(sidRebind, root);
    tracker.discardOpenPendingTurn(sidRebind);
    releaseRebind();
    await rebindPromise;
    await startAfterRebind;

    // startAfterRebind 在 awaitRebind 返回后必须立刻被 discardGen 围栏拦截，不再发起第二次 snapshot
    expect(rebindSpy).toHaveBeenCalledTimes(1);
    rebindSpy.mockRestore();
    tracker.discardOpenPendingTurn(sidRebind);
    const afterRebindDiscard = await tracker.inspectForIsolate(sidRebind, root);
    expect(afterRebindDiscard.openTurnPending).toBe(false);
    expect(afterRebindDiscard.unverifiedClosedTurn).toBe(false);
  }, 60000);

  it('propagates unverifiedClosedTurn and unclosed dirty pending turns across absorb() for XAgent shared children (Round 3 P2-1)', async () => {
    const tracker = new ChangeTracker();
    const hostA = 'absorb-host-a';
    const childA = 'absorb-child-a';
    await tracker.onTurnStart(hostA, root);
    await tracker.scanTurnEnd(hostA, root);

    // 子会话在途写后被 discard → unverifiedClosedTurn=true，经 absorb 传递给宿主
    await tracker.onTurnStart(childA, root);
    tracker.noteFileCapable(childA, 'child-sh', 'in_progress', 'shell');
    tracker.discardOpenPendingTurn(childA);
    tracker.absorb(hostA, childA, root);

    const hostACheck = await tracker.inspectForIsolate(hostA, root);
    expect(hostACheck.unverifiedClosedTurn).toBe(true);
    expect((await new ChangeTracker().inspectForIsolate(hostA, root)).unverifiedClosedTurn).toBe(true);

    // 子会话尚未 discard、仍带着脏开放 pendingTurn 时直接 absorb → 宿主同样标 unverifiedClosedTurn=true
    const hostB = 'absorb-host-b';
    const childB = 'absorb-child-b';
    await tracker.onTurnStart(hostB, root);
    await tracker.scanTurnEnd(hostB, root);
    await tracker.onTurnStart(childB, root);
    tracker.noteOpaqueWrite(childB);
    tracker.absorb(hostB, childB, root);

    const hostBCheck = await tracker.inspectForIsolate(hostB, root);
    expect(hostBCheck.unverifiedClosedTurn).toBe(true);
  }, 60000);

  it('returns deduplicated changedAbsPaths across touched, accepted, and linked ledgers for git commit verification', async () => {
    const tracker = new ChangeTracker();
    const hostId = 'abs-paths-host';
    const linkedId = 'abs-paths-linked';
    await tracker.onTurnStart(hostId, root);
    writeFileSync(join(root, 'a.ts'), 'v1');
    tracker.noteEdit(hostId, join(root, 'a.ts'), root, { toolCallId: 'e1' });
    writeFileSync(join(root, 'b.ts'), 'v1');
    tracker.noteEdit(hostId, join(root, 'b.ts'), root, { toolCallId: 'e2' });
    await tracker.scanTurnEnd(hostId, root);
    await tracker.accept(hostId, root, join(root, 'b.ts'));

    await tracker.onTurnStart(linkedId, root);
    writeFileSync(join(root, 'c.ts'), 'v1');
    tracker.noteEdit(linkedId, join(root, 'c.ts'), root, { toolCallId: 'e3' });
    await tracker.scanTurnEnd(linkedId, root);
    tracker.link(hostId, linkedId, root);

    const res = await tracker.inspectForIsolate(hostId, root);
    expect(res.changedCount).toBe(3);
    expect(res.changedAbsPaths).toHaveLength(3);
    expect(new Set(res.changedAbsPaths)).toEqual(new Set([join(root, 'a.ts'), join(root, 'b.ts'), join(root, 'c.ts')]));
  }, 60000);

  it('does not mark openTurnUnverifiedWrite or unverifiedClosedTurn for outside-root edits while keeping in-root edits guarded', async () => {
    const tracker = new ChangeTracker();
    const sidOutside = 'plan-outside-edit';
    const outsideDir = join(userData, 'ext-brain');
    mkdirSync(outsideDir, { recursive: true });
    const outsidePlan = join(outsideDir, 'plan.md');
    writeFileSync(outsidePlan, '# plan');

    await tracker.onTurnStart(sidOutside, root);
    tracker.noteEdit(sidOutside, outsidePlan, root, { toolCallId: 'ext-1', status: 'completed' });
    tracker.noteToolTerminal(sidOutside, 'ext-1', 'completed');

    const outsideRes = await tracker.inspectForIsolate(sidOutside, root);
    expect(outsideRes.openTurnPending).toBe(true);
    expect(outsideRes.openTurnUnverifiedWrite).toBe(false);
    expect(outsideRes.changedCount).toBe(1);
    expect(outsideRes.changedAbsPaths).toEqual([outsidePlan]);

    tracker.discardOpenPendingTurn(sidOutside);
    const afterDiscardOutside = await tracker.inspectForIsolate(sidOutside, root);
    expect(afterDiscardOutside.openTurnPending).toBe(false);
    expect(afterDiscardOutside.unverifiedClosedTurn).toBe(false);

    // 对照：根内编辑仍必须置 openTurnUnverifiedWrite=true 与 unverifiedClosedTurn=true
    const sidInside = 'plan-inside-edit';
    const insideFile = join(root, 'in-root.ts');
    writeFileSync(insideFile, 'export const x = 1;\n');
    await tracker.onTurnStart(sidInside, root);
    tracker.noteEdit(sidInside, insideFile, root, { toolCallId: 'in-1', status: 'completed' });
    tracker.noteToolTerminal(sidInside, 'in-1', 'completed');

    const insideRes = await tracker.inspectForIsolate(sidInside, root);
    expect(insideRes.openTurnPending).toBe(true);
    expect(insideRes.openTurnUnverifiedWrite).toBe(true);

    tracker.discardOpenPendingTurn(sidInside);
    const afterDiscardInside = await tracker.inspectForIsolate(sidInside, root);
    expect(afterDiscardInside.unverifiedClosedTurn).toBe(true);
  }, 60000);

  it('persists priorRootChangeRecorded across warm and cold rebindRoot(preserveIsolateHistory: true) without empty-ledger pruning', async () => {
    const repoB = join(userData, 'repo-b-rebind');
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(repoB, 'b.ts'), 'export const b = 1;\n');
    const changesDir = join(userData, 'changes');

    // 1) 热态：会话在 repoA 产生过文件改动，切到 repoB 并保留历史
    const warmTracker = new ChangeTracker();
    const sidWarm = 'mr-rebind-warm';
    await warmTracker.onTurnStart(sidWarm, root);
    const fileA = join(root, 'warm-a.ts');
    writeFileSync(fileA, 'export const w = 1;\n');
    warmTracker.noteEdit(sidWarm, fileA, root, { toolCallId: 'w1' });
    await warmTracker.scanTurnEnd(sidWarm, root);

    await warmTracker.rebindRoot(sidWarm, repoB, false, { preserveIsolateHistory: true });
    expect(existsSync(join(changesDir, `${sidWarm}.json`))).toBe(true);

    const warmReloaded = await new ChangeTracker().inspectForIsolate(sidWarm, repoB, [root]);
    expect(warmReloaded.priorRootChangeRecorded).toBe(true);
    expect(warmReloaded.changedCount).toBe(0);

    // 2) 冷重启态：新 ChangeTracker 未提前调用 inspectForIsolate，直接 rebindRoot 也必须先加载旧台账再保留 priorRootChangeRecorded
    const sidCold = 'mr-rebind-cold';
    const writer = new ChangeTracker();
    await writer.onTurnStart(sidCold, root);
    const fileC = join(root, 'cold-a.ts');
    writeFileSync(fileC, 'export const c = 1;\n');
    writer.noteEdit(sidCold, fileC, root, { toolCallId: 'c1' });
    await writer.scanTurnEnd(sidCold, root);

    const coldTracker = new ChangeTracker();
    await coldTracker.rebindRoot(sidCold, repoB, false, { preserveIsolateHistory: true });
    expect(existsSync(join(changesDir, `${sidCold}.json`))).toBe(true);

    const coldReloaded = await new ChangeTracker().inspectForIsolate(sidCold, repoB, [root]);
    expect(coldReloaded.priorRootChangeRecorded).toBe(true);
    expect(coldReloaded.changedCount).toBe(0);
  }, 60000);

  it('tracks openTurnUnverifiedWrite and unverifiedClosedTurn for edits inside a secondary workspace root', async () => {
    const repoB = join(userData, 'repo-b-open-turn');
    mkdirSync(repoB, { recursive: true });
    const fileB = join(repoB, 'b.ts');
    writeFileSync(fileB, 'export const b = 1;\n');

    const tracker = new ChangeTracker();
    tracker.sessionWorkspaceRootsFor = (sid) => (sid === 'mr-second-root-edit' ? [root, repoB] : undefined);
    const sid = 'mr-second-root-edit';

    await tracker.onTurnStart(sid, root);
    tracker.noteEdit(sid, fileB, root, { toolCallId: 'eb-1', status: 'completed' });
    tracker.noteToolTerminal(sid, 'eb-1', 'completed');

    const during = await tracker.inspectForIsolate(sid, root, [repoB]);
    expect(during.openTurnPending).toBe(true);
    expect(during.openTurnUnverifiedWrite).toBe(true);

    tracker.discardOpenPendingTurn(sid);
    const afterDiscard = await tracker.inspectForIsolate(sid, root, [repoB]);
    expect(afterDiscard.unverifiedClosedTurn).toBe(true);
  }, 60000);

  it('checks shadow refusals dual-keyed across symlink path and canonical realpath', async () => {
    const realRoot = join(userData, 'shadow-real-root');
    const symRoot = join(userData, 'shadow-sym-root');
    mkdirSync(realRoot, { recursive: true });
    if (!existsSync(symRoot)) {
      symlinkSync(realRoot, symRoot, 'junction');
    }

    const tracker = new ChangeTracker();
    const internal = changeTrackerSeam(tracker);
    internal.shadow.refusals.set(realRoot, { reason: 'too-large', files: 200_000 });

    const viaSym = await tracker.inspectForIsolate('dual-key-sym', symRoot);
    expect(viaSym.shadowUnavailable).toBe(true);
    expect(viaSym.shadowRefusal).toEqual({ reason: 'too-large', files: 200_000 });

    // 反向：refusal 挂在 symlink 路径上，以 realRoot 查询也必须拦截
    const tracker2 = new ChangeTracker();
    changeTrackerSeam(tracker2).shadow.refusals.set(symRoot, { reason: 'too-large', files: 200_001 });
    const viaReal = await tracker2.inspectForIsolate('dual-key-real', realRoot);
    expect(viaReal.shadowUnavailable).toBe(true);
    expect(viaReal.shadowRefusal).toEqual({ reason: 'too-large', files: 200_001 });
  });

  it('propagates priorRootChangeRecorded across linked BFS and absorb()', async () => {
    const repoB = join(userData, 'repo-b-prop');
    mkdirSync(repoB, { recursive: true });
    const tracker = new ChangeTracker();

    // 1) linked 会话携带 priorRootChangeRecorded -> 宿主 inspectForIsolate 必须感知
    const linkedHost = 'prior-linked-host';
    const linkedChild = 'prior-linked-child';
    await tracker.onTurnStart(linkedHost, root);
    await tracker.scanTurnEnd(linkedHost, root);
    await tracker.onTurnStart(linkedChild, root);
    const childFile = join(root, 'linked-prior.ts');
    writeFileSync(childFile, 'export const lp = 1;\n');
    tracker.noteEdit(linkedChild, childFile, root, { toolCallId: 'lp-1' });
    await tracker.scanTurnEnd(linkedChild, root);
    await tracker.rebindRoot(linkedChild, repoB, false, { preserveIsolateHistory: true });
    tracker.link(linkedHost, linkedChild, repoB);

    const linkedRes = await tracker.inspectForIsolate(linkedHost, root, [repoB]);
    expect(linkedRes.priorRootChangeRecorded).toBe(true);

    // 2) absorb() 同样将子会话的 priorRootChangeRecorded 传递给宿主并持久化
    const absorbHost = 'prior-absorb-host';
    const absorbChild = 'prior-absorb-child';
    await tracker.onTurnStart(absorbHost, root);
    await tracker.scanTurnEnd(absorbHost, root);
    await tracker.onTurnStart(absorbChild, root);
    const absorbFile = join(root, 'absorb-prior.ts');
    writeFileSync(absorbFile, 'export const ap = 1;\n');
    tracker.noteEdit(absorbChild, absorbFile, root, { toolCallId: 'ap-1' });
    await tracker.scanTurnEnd(absorbChild, root);
    await tracker.rebindRoot(absorbChild, repoB, false, { preserveIsolateHistory: true });
    tracker.absorb(absorbHost, absorbChild, repoB);

    const absorbReloaded = await new ChangeTracker().inspectForIsolate(absorbHost, root, [repoB]);
    expect(absorbReloaded.priorRootChangeRecorded).toBe(true);
  }, 60000);

  it('R1 M1: preserveIsolateHistory retains linked edits, dirty open turn on old root, missing baseline, and corrupt absorb()', async () => {
    const repoB = join(userData, 'repo-b-m1');
    mkdirSync(repoB, { recursive: true });
    writeFileSync(join(repoB, 'b.ts'), 'export const b = 1;\n');
    const changesDir = join(userData, 'changes');
    mkdirSync(changesDir, { recursive: true });

    // 1) 宿主自身无 touched/accepted，但 linked 子会话改过 repoA -> 换根后仍须标 priorRootChangeRecorded=true
    const tLinked = new ChangeTracker();
    const m1Host = 'm1-linked-host';
    const m1Child = 'm1-linked-child';
    await tLinked.onTurnStart(m1Host, root);
    await tLinked.scanTurnEnd(m1Host, root);
    await tLinked.onTurnStart(m1Child, root);
    const cf = join(root, 'm1-child-edit.ts');
    writeFileSync(cf, 'export const m1c = 1;\n');
    tLinked.noteEdit(m1Child, cf, root, { toolCallId: 'm1-c1' });
    await tLinked.scanTurnEnd(m1Child, root);
    tLinked.link(m1Host, m1Child, root);
    await tLinked.rebindRoot(m1Host, repoB, false, { preserveIsolateHistory: true });
    expect((await new ChangeTracker().inspectForIsolate(m1Host, repoB, [root])).priorRootChangeRecorded).toBe(true);

    // 2) session_move（running=true）切到 repoB 时旧根开放回合有写证据 -> 必须标 unverifiedClosedTurn=true
    const tMove = new ChangeTracker();
    const m1Move = 'm1-open-move';
    await tMove.onTurnStart(m1Move, root);
    tMove.noteOpaqueWrite(m1Move);
    await tMove.rebindRoot(m1Move, repoB, true, { preserveIsolateHistory: true });
    expect((await new ChangeTracker().inspectForIsolate(m1Move, repoB, [root])).unverifiedClosedTurn).toBe(true);

    // 3) nextTurnSeq > 1 && baselineHash === null -> 换根后仍须保持 unverifiedClosedTurn=true
    const m1MissingBase = 'm1-missing-base';
    writeFileSync(
      join(changesDir, `${m1MissingBase}.json`),
      JSON.stringify({ baselineHash: null, touched: {}, accepted: {}, marks: [], turns: [], nextTurnSeq: 2 }),
    );
    const tBase = new ChangeTracker();
    await tBase.rebindRoot(m1MissingBase, repoB, false, { preserveIsolateHistory: true });
    expect((await new ChangeTracker().inspectForIsolate(m1MissingBase, repoB, [root])).unverifiedClosedTurn).toBe(true);

    // 4) absorb() 遇到损坏子台账时宿主必须标 priorRootChangeRecorded=true
    const m1CorruptChild = 'm1-corrupt-child';
    const m1CorruptHost = 'm1-corrupt-host';
    writeFileSync(join(changesDir, `${m1CorruptChild}.json`), '{broken-json');
    const tCorrupt = new ChangeTracker();
    await tCorrupt.onTurnStart(m1CorruptHost, root);
    await tCorrupt.scanTurnEnd(m1CorruptHost, root);
    tCorrupt.absorb(m1CorruptHost, m1CorruptChild, root);
    expect((await new ChangeTracker().inspectForIsolate(m1CorruptHost, repoB, [root])).priorRootChangeRecorded).toBe(
      true,
    );

    // 5) R2 Minor #2：preserveOpen 命中 repoB 但 pendingTurns 仍有旧根写证据 -> 仍须标 unverifiedClosedTurn=true
    const tPreserve = new ChangeTracker();
    const m2Preserve = 'm2-preserve-open-pending';
    await tPreserve.onTurnStart(m2Preserve, repoB);
    await tPreserve.scanTurnEnd(m2Preserve, repoB);
    const pInternal = changeTrackerSeam(tPreserve);
    pInternal.inFlightTurnStarts.set(m2Preserve, createInFlightTurnStart(repoB));
    pInternal.pendingTurns.set(m2Preserve, {
      hash: 'a'.repeat(40),
      ts: Date.now(),
      root,
      files: new Set(['dirty.ts']),
      allowUnattributed: false,
      seq: 2,
    });
    await tPreserve.rebindRoot(m2Preserve, repoB, true, { preserveIsolateHistory: true });
    expect((await new ChangeTracker().inspectForIsolate(m2Preserve, repoB, [root])).unverifiedClosedTurn).toBe(true);

    // 6) R2 Minor #3：linked 子会话仅在开放 pendingTurn 有写证据 -> 宿主换根后仍须标 unverifiedClosedTurn=true
    const tLinkedOpen = new ChangeTracker();
    const m2Host = 'm2-linked-open-host';
    const m2Child = 'm2-linked-open-child';
    await tLinkedOpen.onTurnStart(m2Host, root);
    await tLinkedOpen.scanTurnEnd(m2Host, root);
    await tLinkedOpen.onTurnStart(m2Child, root);
    tLinkedOpen.noteOpaqueWrite(m2Child);
    tLinkedOpen.link(m2Host, m2Child, root);
    await tLinkedOpen.rebindRoot(m2Host, repoB, false, { preserveIsolateHistory: true });
    expect((await new ChangeTracker().inspectForIsolate(m2Host, repoB, [root])).unverifiedClosedTurn).toBe(true);
  }, 60000);
});
