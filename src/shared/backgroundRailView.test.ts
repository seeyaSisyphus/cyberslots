import { describe, expect, it } from 'vitest';

import {
  backgroundKindLabelKey,
  backgroundRailItemSignature,
  isActiveBackgroundItem,
  isHostCancellableXAgentTask,
  mergeAskReturnSignature,
  normalizeDerivedBackgroundItem,
  normalizeNativeBackgroundItem,
  resolveBackgroundCountsState,
  resolveBackgroundRailViewState,
  selectPrimaryBackgroundItem,
  type BackgroundDerivedTaskLike,
  type BackgroundNativeTaskLike,
  type BackgroundRailItem,
  type BackgroundRailKind,
  type BackgroundRailLabelKey,
  type BackgroundRailTaskStatus,
} from './backgroundRailView';

function makeItem(
  key: string,
  status: BackgroundRailTaskStatus = 'running',
  over: Partial<BackgroundRailItem> = {},
): BackgroundRailItem {
  return { key, kind: 'shell', status, title: key, ...over };
}

describe('backgroundRailView 类型标签与 host 取消判定', () => {
  it.each<[BackgroundRailKind, BackgroundRailLabelKey]>([
    ['monitor', 'bgRailMonitor'],
    ['subagent', 'bgRailSubagent'],
    ['command', 'bgRailCommand'],
    ['shell', 'bgRailCommand'],
    ['terminal', 'bgRailCommand'],
    ['workflow', 'bgRailOther'],
    ['agent-team', 'bgRailOther'],
    ['service', 'bgRailOther'],
    ['job', 'bgRailOther'],
    ['other', 'bgRailOther'],
  ])('backgroundKindLabelKey(%s) 返回 %s', (kind, expected) => {
    expect(backgroundKindLabelKey(kind)).toBe(expected);
  });

  it('仅 host-owned、cancellable 且带 xagent: 前缀的任务可取消', () => {
    expect(isHostCancellableXAgentTask({ id: 'xagent:task-1', owner: 'host', cancellable: true })).toBe(true);
    expect(isHostCancellableXAgentTask({ id: 'xagent:task-1', owner: 'engine', cancellable: true })).toBe(false);
    expect(isHostCancellableXAgentTask({ id: 'xagent:task-1', owner: 'host', cancellable: false })).toBe(false);
    expect(isHostCancellableXAgentTask({ id: 'native:task-1', owner: 'host', cancellable: true })).toBe(false);
    expect(isHostCancellableXAgentTask({ id: 'xagent:task-1', cancellable: true })).toBe(false);
  });
});

describe('backgroundRailView 原生与派生归一化', () => {
  it('原生任务映射展示字段、调用端注入的计时与 hostCancelId', () => {
    const task: BackgroundNativeTaskLike = {
      id: 'xagent:task-1',
      kind: 'subagent',
      status: 'running',
      title: 'claude: review',
      progressText: '2/5',
      error: 'previous failure',
      eventCount: 7,
      elapsedMs: 1000,
      messageId: 'msg-1',
      owner: 'host',
      cancellable: true,
    };
    expect(normalizeNativeBackgroundItem(task, { elapsedMs: 9000, settledAt: 12_000 })).toEqual({
      key: 'native:xagent:task-1',
      kind: 'subagent',
      status: 'running',
      title: 'claude: review',
      progressText: '2/5',
      error: 'previous failure',
      eventCount: 7,
      elapsedMs: 9000,
      settledAt: 12_000,
      messageId: 'msg-1',
      hostCancelId: 'xagent:task-1',
    });
  });

  it('原生任务未注入耗时时沿用源值，非 host 任务不伪造取消 id', () => {
    const item = normalizeNativeBackgroundItem({
      id: 'task-1',
      kind: 'shell',
      status: 'completed',
      title: 'build',
      elapsedMs: 5000,
      owner: 'engine',
      cancellable: true,
    });
    expect(item.elapsedMs).toBe(5000);
    expect(item.settledAt).toBeUndefined();
    expect(item).not.toHaveProperty('hostCancelId');
    expect(item).not.toHaveProperty('error');
  });

  it('派生任务保留 command kind、ToolCallStatus、详情与消息锚点', () => {
    const task: BackgroundDerivedTaskLike = {
      messageId: 'msg-derived',
      kind: 'command',
      status: 'in_progress',
      title: 'npm test',
      detail: 'running tests',
      eventCount: 3,
      elapsedTimeMs: 4000,
    };
    expect(normalizeDerivedBackgroundItem(task)).toEqual({
      key: 'derived:msg-derived',
      kind: 'command',
      status: 'in_progress',
      title: 'npm test',
      progressText: 'running tests',
      eventCount: 3,
      elapsedMs: 4000,
      messageId: 'msg-derived',
    });
  });
});

describe('backgroundRailView 活跃判定与主项选择', () => {
  it('ToolCallStatus 进行态与 BackgroundTaskStatus 非终态都视为活跃', () => {
    expect(isActiveBackgroundItem(makeItem('pending-tool', 'pending'))).toBe(true);
    expect(isActiveBackgroundItem(makeItem('running-tool', 'in_progress'))).toBe(true);
    expect(isActiveBackgroundItem(makeItem('waiting', 'waiting'))).toBe(true);
    expect(isActiveBackgroundItem(makeItem('stopping', 'stopping'))).toBe(true);
    expect(isActiveBackgroundItem(makeItem('done', 'completed'))).toBe(false);
    expect(isActiveBackgroundItem(makeItem('failed', 'failed'))).toBe(false);
    expect(isActiveBackgroundItem(makeItem('canceled', 'canceled'))).toBe(false);
    expect(isActiveBackgroundItem(makeItem('timed-out', 'timed_out'))).toBe(false);
    expect(isActiveBackgroundItem(makeItem('lost', 'lost'))).toBe(false);
  });

  it('优先选最后一个活跃项，即使列表尾部还有终态项', () => {
    const first = makeItem('first', 'running');
    const latestActive = makeItem('latest-active', 'waiting');
    const terminal = makeItem('terminal', 'completed');
    expect(selectPrimaryBackgroundItem([first, latestActive, terminal])).toBe(latestActive);
  });

  it('没有活跃项时回落最后一个终态项，空列表返回 undefined', () => {
    const first = makeItem('first', 'failed');
    const last = makeItem('last', 'completed');
    expect(selectPrimaryBackgroundItem([first, last])).toBe(last);
    expect(selectPrimaryBackgroundItem([])).toBeUndefined();
  });
});

describe('backgroundRailView 计数兜底、Ask-Return 与签名', () => {
  it('无任务台账且无可见明细时合成 countsOnly，并叠加 Ask-Return 数量', () => {
    const state = resolveBackgroundRailViewState({
      allItems: [],
      visibleItemCount: 0,
      counts: { alive: 2, pending: 1 },
      hasTaskLedger: false,
      askReturnCount: 2,
    });
    expect(state).toMatchObject({
      countsTotal: 3,
      countsOnly: true,
      countsSignature: 'bgPending:2:1',
      askCount: 2,
      hasAskReturn: true,
      active: true,
      signature: 'bgPending:2:1|ask:2',
    });
  });

  it('已有可见明细时计数不得抢占任务签名或重复制造 countsOnly 行', () => {
    const running = makeItem('native:live', 'running');
    const state = resolveBackgroundRailViewState({
      allItems: [running],
      visibleItemCount: 1,
      counts: { alive: 2, pending: 1 },
      hasTaskLedger: false,
    });
    expect(state).toMatchObject({
      countsOnly: false,
      countsSignature: '',
      active: true,
      signature: 'native:live:shell:running',
    });
  });

  it('权威台账存在时计数不制造重复行，只有 Ask-Return 仍可独立显示', () => {
    expect(
      resolveBackgroundCountsState({
        counts: { alive: 2, pending: 1 },
        hasTaskLedger: true,
        visibleItemCount: 0,
      }),
    ).toMatchObject({ countsOnly: false, active: false, countsSignature: '' });

    const askOnly = resolveBackgroundRailViewState({
      allItems: [],
      visibleItemCount: 0,
      counts: { alive: 2, pending: 1 },
      hasTaskLedger: true,
      askReturnCount: 2,
    });
    expect(askOnly).toMatchObject({ countsOnly: false, active: true, signature: 'xagent|ask:2' });
  });

  it('Ask-Return 数量为负时按零处理，基础签名为空仍保留桌面既有合并边界', () => {
    expect(resolveBackgroundCountsState({ hasTaskLedger: false, visibleItemCount: 0, askReturnCount: -2 })).toMatchObject({
      askCount: 0,
      hasAskReturn: false,
      active: false,
    });
    expect(mergeAskReturnSignature(null, 'task-1,task-2')).toBe('xagent|ask:task-1,task-2');
    expect(mergeAskReturnSignature('', 'task-1')).toBe('|ask:task-1');
    expect(mergeAskReturnSignature(null, null)).toBe('');
  });

  it('签名只含活跃项身份/类型/状态，与输入顺序、进度和耗时无关', () => {
    const runningA = makeItem('native:a', 'running', { progressText: '1/3', elapsedMs: 1000 });
    const waitingB = makeItem('native:b', 'waiting', { kind: 'subagent' });
    const terminal = makeItem('native:done', 'completed');
    const changed = [
      makeItem('native:done', 'failed'),
      makeItem('native:b', 'waiting', { kind: 'subagent', progressText: '9/9', elapsedMs: 9999 }),
      makeItem('native:a', 'running'),
    ];
    expect(backgroundRailItemSignature([runningA, terminal, waitingB])).toBe(
      'native:a:shell:running|native:b:subagent:waiting',
    );
    expect(backgroundRailItemSignature(changed)).toBe(backgroundRailItemSignature([runningA, terminal, waitingB]));
  });

  it('终态退场不改变全量签名，新的 Ask-Return 数量会改变签名', () => {
    const running = makeItem('native:live', 'running');
    const withTerminal = [makeItem('native:done', 'completed'), running];
    const base = {
      counts: undefined,
      hasTaskLedger: true,
      visibleItemCount: 1,
      askReturnCount: 1,
    };
    const before = resolveBackgroundRailViewState({ ...base, allItems: withTerminal });
    const after = resolveBackgroundRailViewState({ ...base, allItems: [running] });
    const newAsk = resolveBackgroundRailViewState({ ...base, allItems: [running], askReturnCount: 2 });
    expect(after.signature).toBe(before.signature);
    expect(newAsk.signature).not.toBe(before.signature);
  });

  it('终态保留窗内仍有非空可隐藏签名，Ask-Return 同数量换 id 也会改变签名', () => {
    const terminal = makeItem('native:done', 'completed');
    const terminalState = resolveBackgroundRailViewState({
      allItems: [terminal],
      visibleItemCount: 1,
      hasTaskLedger: true,
    });
    expect(terminalState.active).toBe(true);
    expect(terminalState.signature).toBe('native:done:shell:completed');

    const base = { allItems: [] as BackgroundRailItem[], visibleItemCount: 0, hasTaskLedger: false, askReturnCount: 2 };
    const ab = resolveBackgroundRailViewState({ ...base, askReturnKey: 'task-a,task-b' });
    const cd = resolveBackgroundRailViewState({ ...base, askReturnKey: 'task-c,task-d' });
    expect(ab.signature).not.toBe(cd.signature);
    expect(ab.signature).toBe('xagent|ask:task-a,task-b');
  });

  it('终态-only 只跟最新终态：旧条目被主进程剪枝不会让已隐藏行条误复活', () => {
    const older = makeItem('native:older', 'completed', { settledAt: 1000 });
    const latest = makeItem('native:latest', 'failed', { settledAt: 2000 });
    const before = resolveBackgroundRailViewState({ allItems: [older, latest], visibleItemCount: 2, hasTaskLedger: true });
    const after = resolveBackgroundRailViewState({ allItems: [latest], visibleItemCount: 1, hasTaskLedger: true });
    expect(before.signature).toBe('native:latest:shell:failed');
    expect(after.signature).toBe(before.signature);
  });
});
