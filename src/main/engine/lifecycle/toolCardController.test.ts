import { describe, expect, it, vi } from 'vitest';
import type { ToolCallContent } from '@shared/types';
import { SettledTools, type ToolUpsertEvent } from '../toolCard';
import {
  ToolCardController,
  changedToolContent,
  declaredToolContent,
  lostToolContentKeys,
  toolCardFrameFromState,
} from './toolCardController';
import { ToolCardRegistry } from './toolCardRegistry';

describe('toolCardController helpers', () => {
  it('changedToolContent filters unchanged keys, ignores undefined, and treats nested key order equally', () => {
    const prev: ToolCallContent = Object.assign(
      { text: 'ok', exitCode: 0, diff: { path: 'a.ts', newText: 'hi', oldText: 'lo' } },
      { locations: undefined },
    );

    const sameNext: ToolCallContent = Object.assign(
      { text: 'ok', exitCode: 0, diff: { oldText: 'lo', path: 'a.ts', newText: 'hi' } },
      { locations: undefined },
    );
    expect(changedToolContent(prev, sameNext)).toBeUndefined();

    const changedNext: ToolCallContent = {
      text: 'ok',
      exitCode: 0,
      command: 'npm test',
      diff: { path: 'a.ts', oldText: 'lo', newText: 'updated' },
    };
    expect(changedToolContent(prev, changedNext)).toEqual({
      command: 'npm test',
      diff: { path: 'a.ts', oldText: 'lo', newText: 'updated' },
    });
    expect(changedToolContent(undefined, undefined)).toBeUndefined();
  });

  it('declaredToolContent projects only keys explicitly declared in frame', () => {
    const merged: ToolCallContent = {
      command: 'ls -la',
      text: 'done',
      diff: { path: 'x.ts', oldText: 'a', newText: 'b' },
    };
    const declared: ToolCallContent = { text: 'done', diff: undefined };
    expect(declaredToolContent(merged, declared)).toEqual({ text: 'done' });
    expect(declaredToolContent(merged, undefined)).toBeUndefined();
    expect(declaredToolContent(undefined, declared)).toBeUndefined();
  });

  it('lostToolContentKeys reports keys present before settlement that vanished afterwards', () => {
    expect(lostToolContentKeys(undefined, { text: 'a' })).toEqual([]);
    expect(
      lostToolContentKeys(
        { command: 'echo 1', diff: { path: 'a', newText: 'x' }, text: undefined },
        { text: '1', diff: { path: 'a', newText: 'x' } },
      ),
    ).toEqual(['command']);
  });

  it('toolCardFrameFromState projects defined state fields onto given turnId', () => {
    const frame = toolCardFrameFromState(
      {
        toolCallId: 'tc-1',
        turnId: 1,
        toolName: 'edit',
        toolKind: 'edit',
        title: 'Edit a.ts',
        status: 'completed',
        content: { text: 'ok' },
        terminal: true,
      },
      4,
    );
    expect(frame).toEqual({
      turnId: 4,
      toolCallId: 'tc-1',
      toolName: 'edit',
      toolKind: 'edit',
      title: 'Edit a.ts',
      status: 'completed',
      content: { text: 'ok' },
    });
    expect('locations' in frame).toBe(false);
  });
});

describe('ToolCardController', () => {
  it('supports frame mode patch vs snapshot on open, dynamic cwd, execute-only title clean, and empty toolCallId', () => {
    let cwd = '/repo/work';
    const ctrl = new ToolCardController({
      getCwd: () => cwd,
      cleanTitle: 'execute-only',
    });

    expect(ctrl.open({ turnId: 1, toolCallId: '', title: 'bad' })).toBeUndefined();

    const first = ctrl.open({
      turnId: 1,
      toolCallId: 't1',
      mode: 'patch',
      toolKind: 'edit',
      title: 'Edit file',
      content: { diff: { path: 'a.ts', oldText: 'a', newText: 'b' } },
    });
    expect(first?.content).toEqual({ diff: { path: 'a.ts', oldText: 'a', newText: 'b' } });

    const second = ctrl.open({
      turnId: 1,
      toolCallId: 't1',
      mode: 'patch',
      content: { text: 'applying' },
    });
    expect(second?.content).toEqual({ text: 'applying' });
    expect(ctrl.get('t1')?.content).toEqual({
      diff: { path: 'a.ts', oldText: 'a', newText: 'b' },
      text: 'applying',
    });

    ctrl.open({
      turnId: 1,
      toolCallId: 'f1',
      mode: 'snapshot',
      toolKind: 'edit',
      title: 'Edit',
      content: { diff: { path: 'b.ts', oldText: '1', newText: '2' } },
    });
    const f2 = ctrl.open({ turnId: 1, toolCallId: 'f1', mode: 'snapshot', content: { text: 'done' } });
    expect(f2?.content).toEqual({
      diff: { path: 'b.ts', oldText: '1', newText: '2' },
      text: 'done',
    });
    cwd = '/repo/next';
    expect(ctrl.open({ turnId: 1, toolCallId: 'cmd1', toolKind: 'execute', title: `cd ${cwd}; npm test` })?.title).toBe('npm test');
  });

  it('patch updates registry silently while preserving opening metadata and turnId', () => {
    const events: ToolUpsertEvent[] = [];
    const ctrl = new ToolCardController({ emit: (ev) => events.push(ev) });
    ctrl.emitOpen({
      turnId: 1,
      toolCallId: 'p1',
      toolKind: 'execute',
      title: 'Run tests',
      status: 'in_progress',
      content: { command: 'npm test' },
      locations: ['a.ts'],
    });
    const patched = ctrl.patch('p1', 2, { elapsedMs: 120 });
    expect(patched?.turnId).toBe(1);
    expect(events).toHaveLength(1);

    const done = ctrl.emitSettle({
      turnId: 2,
      toolCallId: 'p1',
      status: 'completed',
      content: { text: 'passed' },
    });
    expect(done?.turnId).toBe(1 + 1);
    expect(ctrl.get('p1')?.turnId).toBe(1);
    expect(done?.content).toEqual({ command: 'npm test', elapsedMs: 120, text: 'passed' });
    expect(done?.locations).toEqual(['a.ts']);
  });

  it('mode=patch emits patch-shaped terminal frames while merging into registry', () => {
    const ctrl = new ToolCardController();
    ctrl.open({
      turnId: 1,
      toolCallId: 'p2',
      mode: 'snapshot',
      toolKind: 'edit',
      title: 'Edit p2',
      status: 'in_progress',
      content: { diff: { path: 'p.ts', oldText: '0', newText: '1' } },
    });
    const ev = ctrl.settle({
      turnId: 1,
      toolCallId: 'p2',
      mode: 'patch',
      status: 'completed',
      content: { text: 'saved' },
    });
    expect(ev?.content).toEqual({ text: 'saved' });
    expect(ctrl.get('p2')?.content).toEqual({
      diff: { path: 'p.ts', oldText: '0', newText: '1' },
      text: 'saved',
    });
  });

  it('supports settleSingle, non-terminal settle routing, upsert, emit helpers, onLostContent, and settledGuard', () => {
    const events: ToolUpsertEvent[] = [];
    const lostReports: Array<{ toolCallId: string; lostKeys: string[] }> = [];
    const ctrl = new ToolCardController({
      emit: (ev) => events.push(ev),
      settledGuard: true,
      onLostContent: (info) => lostReports.push(info),
    });

    ctrl.emitSingle({
      turnId: 1,
      toolCallId: 'compact-1',
      toolKind: 'compact',
      title: 'Compacted',
      status: 'completed',
      content: { text: 'done' },
    });
    expect(events).toHaveLength(1);
    expect(ctrl.get('compact-1')?.terminal).toBe(true);

    // Late non-terminal frame is blocked from reverting status
    const late = ctrl.emitUpsert({
      turnId: 1,
      toolCallId: 'compact-1',
      status: 'in_progress',
      content: { text: 'stale' },
    });
    expect(late?.status).toBe('completed');

    // Terminal -> terminal correction allowed
    const corrected = ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'compact-1',
      status: 'failed',
      content: { text: 'boom' },
    });
    expect(corrected?.status).toBe('failed');

    // Non-terminal passed to settle routes to open
    ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'open-1',
      status: 'in_progress',
      content: { command: 'ls' },
    });
    expect(ctrl.get('open-1')?.terminal).toBe(false);

    // suppress emit via emit: false
    ctrl.emitOpen({ turnId: 1, toolCallId: 'quiet', status: 'in_progress' }, { emit: false });
    expect(events.some((e) => e.toolCallId === 'quiet')).toBe(false);

    // sweepOpen marks swept cards in SettledTools
    const swept = ctrl.sweepOpen('cancel');
    expect(swept.map((c) => c.toolCallId)).toEqual(['open-1', 'quiet']);
    const afterSweep = ctrl.open({ turnId: 1, toolCallId: 'open-1', status: 'in_progress' });
    expect(afterSweep?.status).toBe('canceled');

    // clear with keepSettled preserves SettledTools guard
    ctrl.clear({ keepSettled: true });
    expect(ctrl.snapshot()).toEqual([]);
    expect(ctrl.open({ turnId: 2, toolCallId: 'open-1', status: 'in_progress' })?.status).toBe('canceled');

    ctrl.clear();
    expect(ctrl.open({ turnId: 2, toolCallId: 'open-1', status: 'in_progress' })?.status).toBe('in_progress');

    // onLostContent fires when registry settle unexpectedly drops content keys
    const spy = vi.spyOn(ToolCardRegistry.prototype, 'settle').mockReturnValueOnce({
      toolCallId: 'open-1',
      turnId: 2,
      status: 'completed',
      terminal: true,
      content: { text: 'only' },
    });
    ctrl.settle({ turnId: 2, toolCallId: 'open-1', status: 'in_progress', content: { command: 'a' } });
    ctrl.open({ turnId: 2, toolCallId: 'loss-test', status: 'in_progress', content: { command: 'pwd' } });
    ctrl.settle({ turnId: 2, toolCallId: 'loss-test', status: 'completed', content: { text: 'ok' } });
    expect(lostReports).toEqual([{ toolCallId: 'loss-test', lostKeys: ['command'] }]);
    spy.mockRestore();
  });

  it('mode=patch 遇到 settle 丢键时会把丢失的开卡 content 补回终态帧，并支持注入外部 SettledTools', () => {
    const events: ToolUpsertEvent[] = [];
    const lostReports: Array<{ toolCallId: string; lostKeys: string[] }> = [];
    const sharedSettled = new SettledTools();
    sharedSettled.mark('pre-settled', 'canceled');

    const ctrl = new ToolCardController({
      emit: (ev) => events.push(ev),
      settledGuard: true,
      settled: sharedSettled,
      onLostContent: (info) => lostReports.push(info),
    });

    // External SettledTools guard drops stale open frame
    const blocked = ctrl.open({
      turnId: 1,
      toolCallId: 'pre-settled',
      status: 'in_progress',
    });
    expect(blocked?.status).toBe('canceled');

    ctrl.open({
      turnId: 1,
      toolCallId: 'patch-loss',
      toolName: 'Bash',
      status: 'in_progress',
      content: { command: 'echo hi' },
    });
    const spy = vi.spyOn(ToolCardRegistry.prototype, 'settle').mockReturnValueOnce({
      toolCallId: 'patch-loss',
      turnId: 1,
      status: 'completed',
      terminal: true,
      content: { text: 'hi' },
    });
    const settledFrame = ctrl.emitSettle(
      {
        turnId: 1,
        toolCallId: 'patch-loss',
        status: 'completed',
        content: { text: 'hi' },
      },
      { mode: 'patch' },
    );
    expect(lostReports).toEqual([{ toolCallId: 'patch-loss', lostKeys: ['command'] }]);
    expect(settledFrame?.content?.command).toBe('echo hi');
    expect(settledFrame?.content?.text).toBe('hi');
    spy.mockRestore();
  });

  it('每帧显式 mode 控制 patch vs snapshot 投影语义', () => {
    const emitted: ToolUpsertEvent[] = [];
    const ctrl = new ToolCardController({ emit: (e) => emitted.push(e) });

    // 1. patch open + snapshot settle
    const openEvt = ctrl.emitUpsert({
      turnId: 1,
      toolCallId: 'f1',
      mode: 'patch',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
      content: { command: 'ls -la' },
      locations: ['/repo/a.ts'],
    });
    expect(openEvt?.content).toEqual({ command: 'ls -la' });

    const snapSettle = ctrl.emitUpsert({
      turnId: 1,
      toolCallId: 'f1',
      mode: 'snapshot',
      status: 'completed',
      content: { text: 'ok' },
    });
    expect(snapSettle?.content).toEqual({ command: 'ls -la', text: 'ok' });
    expect(snapSettle?.locations).toEqual(['/repo/a.ts']);

    // 2. snapshot open + patch settle（修复失落的 command 键）
    const snapOpen = ctrl.emitUpsert({
      turnId: 2,
      toolCallId: 'f2',
      mode: 'snapshot',
      toolName: 'bash',
      toolKind: 'execute',
      status: 'in_progress',
      content: { command: 'pwd' },
    });
    expect(snapOpen?.content).toEqual({ command: 'pwd' });

    ctrl.patch('f2', 2, { text: 'patched-out' });
    const patchSettle = ctrl.emitUpsert({
      turnId: 2,
      toolCallId: 'f2',
      mode: 'patch',
      status: 'completed',
      content: { text: 'done' },
    });
    expect(patchSettle?.content).toEqual({ text: 'done' });
    expect(emitted).toHaveLength(4);
  });

  it('原卡复醒 wave 递增：解锁终态与 SettledTools、清旧 text，且中途取消不再复活 Wave 1 摘要', () => {
    const emitted: ToolUpsertEvent[] = [];
    const ctrl = new ToolCardController({
      settledGuard: true,
      emit: (e) => emitted.push(e),
    });

    ctrl.emitOpen({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'in_progress',
      mode: 'patch',
      content: { receipt: true, subagent: { transcriptIds: ['c1'] } },
    });
    ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'completed',
      mode: 'patch',
      content: { receipt: false, text: 'Wave 1 完整报告', subagent: { transcriptIds: ['c1'] } },
    });

    // Wave 2 重开：解锁 terminal，删旧 SettledTools 锁与旧 text
    const reopened = ctrl.emitOpen({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'in_progress',
      mode: 'snapshot',
      content: { receipt: false, subagent: { transcriptIds: ['c1'], wave: 2 } },
    });
    expect(reopened?.status).toBe('in_progress');
    expect(reopened?.content?.text).toBeUndefined();
    expect(reopened?.content?.subagent?.wave).toBe(2);

    // 不传 bypass SettledTools，后续 Wave 2 progress 不得被 SettledTools 钳回 completed
    const prog = ctrl.emitOpen({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'in_progress',
      mode: 'patch',
      content: { subagent: { transcriptIds: ['c1'], wave: 2 }, progress: { line: 'Working wave 2' } },
    });
    expect(prog?.status).toBe('in_progress');

    // Wave 2 中途取消（snapshot & patch 均不得复活 Wave 1 报告）
    const canceled = ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'canceled',
      mode: 'snapshot',
      content: { subagent: { transcriptIds: ['c1'], wave: 2 } },
    });
    expect(canceled?.status).toBe('canceled');
    expect(canceled?.content?.text).toBeUndefined();

    // 同波次内直跳 Wave 3 settle（patch 模式未带 text）同样不通过 lostToolContentKeys 复活旧 text
    ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'completed',
      mode: 'patch',
      content: { text: 'Wave 2 result', subagent: { transcriptIds: ['c1'], wave: 2 } },
    });
    const canceledW3 = ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'canceled',
      mode: 'patch',
      content: { subagent: { transcriptIds: ['c1'], wave: 3 } },
    });
    expect(canceledW3?.status).toBe('canceled');
    expect(canceledW3?.content?.text).toBeUndefined();

    // 即使跳过 emitOpen 直接在 mode: 'snapshot' 上以 wave=4 settle 且不带 content.text，也不得复活 Wave 2 报告
    ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'completed',
      mode: 'snapshot',
      content: { text: 'Wave 3 result', subagent: { transcriptIds: ['c1'], wave: 3 } },
    });
    const failedW4Snapshot = ctrl.emitSettle({
      turnId: 1,
      toolCallId: 'sub-wave',
      toolKind: 'task',
      status: 'failed',
      mode: 'snapshot',
      content: { subagent: { transcriptIds: ['c1'], wave: 4 } },
    });
    expect(failedW4Snapshot?.status).toBe('failed');
    expect(failedW4Snapshot?.content?.text).toBeUndefined();
  });
});
