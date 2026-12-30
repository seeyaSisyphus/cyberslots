/**
 * 桌面 → 手机推送事件契约表（`src/shared/remoteEventContracts.ts`）单测。
 *
 * 契约表是 RemoteService / 恢复重放 / 手机 RpcClient / 线协议守卫的唯一真源：
 * 31 条事件各自的投递面、payload 语义、消费方、重放策略、dedupe 键与宿主同步车道
 * 一旦漂移，就会出现「重放重复上屏」「迟到推送覆盖新状态」「手机不知道按哪个 key
 * 对账」这类跨端事故。这里逐项钉住表内容与派生函数的所有出口。
 */
import { describe, expect, it } from 'vitest';

import type { RemoteSyncLane } from './remoteSync';
import {
  buildSyncEntityKey,
  dedupeKeyForRemoteEvent,
  extractResumeStreamSessionId,
  getRemoteEventContract,
  HIDDEN_TASK_PROGRESS_MAX_CHARS,
  isCompactHiddenTaskProgress,
  isResumeIgnoredMethod,
  isResumeStreamFoldedMethod,
  isTerminalTaskProgressEvent,
  isTerminalTaskProgressStatus,
  REMOTE_EVENT_CONTRACTS,
  REMOTE_EVENT_METHODS,
  resolveSyncTargetForRemoteEvent,
  stripTaskProgressTranscriptForResume,
  taskProgressEntityKey,
  taskProgressReplayDedupeKey,
  type RemoteConsumerKind,
  type RemoteDeliveryKind,
  type RemotePayloadKind,
} from './remoteEventContracts';

interface ExpectedContract {
  delivery: RemoteDeliveryKind;
  payloadKind: RemotePayloadKind;
  consumer: RemoteConsumerKind;
  replayKind:
    | 'ignore'
    | 'append'
    | 'global-idempotent'
    | 'stream-fold'
    | 'entity-latest'
    | 'entity-latest-unless';
  sync?: { lane: RemoteSyncLane; keyFields: readonly string[]; authoritative?: boolean };
}

/** 31 条事件的完整期望态：任何一条被误改都会在下面的逐项断言里红。 */
const EXPECTED: Record<string, ExpectedContract> = {
  'antigravity.accountsUpdated': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
  },
  'antigravity.warmup': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'antigravityWarmup', keyFields: [], authoritative: true },
  },
  'archive.deleteFlow': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
  },
  'approval.new': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'approvals', keyFields: ['sessionId', 'requestId'] },
  },
  'approval.resolved': {
    delivery: 'broadcast',
    payloadKind: 'entity-delete',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'approvals', keyFields: ['sessionId', 'requestId'] },
  },
  'cron.runsUpdated': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'cronRuns', keyFields: [], authoritative: true },
  },
  'cron.updated': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'crons', keyFields: [], authoritative: true },
  },
  'device.metrics': {
    delivery: 'both',
    payloadKind: 'ephemeral',
    consumer: 'store',
    replayKind: 'ignore',
  },
  'device.revoked': {
    delivery: 'unicast',
    payloadKind: 'lifecycle',
    consumer: 'client-lifecycle',
    replayKind: 'ignore',
  },
  'notification.updated': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'notifications', keyFields: [], authoritative: true },
  },
  'race.updated': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
  },
  'race.distill': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
  },
  'screencast.frame': {
    delivery: 'unicast',
    payloadKind: 'ephemeral',
    consumer: 'overlay',
    replayKind: 'ignore',
  },
  'screencast.state': {
    delivery: 'unicast',
    payloadKind: 'snapshot',
    consumer: 'overlay',
    replayKind: 'ignore',
  },
  'session.changesInvalidated': {
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    replayKind: 'entity-latest',
  },
  'session.dispatchAborted': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'append',
  },
  'session.dispatching': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
  },
  'session.invalidate': {
    delivery: 'both',
    payloadKind: 'invalidation',
    consumer: 'store',
    replayKind: 'entity-latest-unless',
  },
  'session.listChanged': {
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    replayKind: 'global-idempotent',
  },
  'session.queueConsumed': {
    delivery: 'broadcast',
    payloadKind: 'edge-event',
    consumer: 'store',
    replayKind: 'append',
  },
  'session.queued': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'queues', keyFields: ['sessionId'] },
  },
  'session.runtime': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'append',
  },
  'session.steerCancelled': {
    delivery: 'broadcast',
    payloadKind: 'edge-event',
    consumer: 'store',
    replayKind: 'append',
  },
  'session.stream': {
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    replayKind: 'stream-fold',
  },
  'session.taskProgress': {
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    replayKind: 'stream-fold',
  },
  'session.thinking': {
    delivery: 'both',
    payloadKind: 'stream',
    consumer: 'store',
    replayKind: 'stream-fold',
  },
  'session.toolActivity': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'toolActivity', keyFields: ['sessionId', 'kind'] },
  },
  'session.turnEnded': {
    delivery: 'both',
    payloadKind: 'edge-event',
    consumer: 'store',
    replayKind: 'append',
  },
  'session.updated': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'sessions', keyFields: ['id'] },
  },
  'settings.updated': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'settings', keyFields: [], authoritative: true },
  },
  'subagent.applyStatus': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'subagentApply', keyFields: ['engine'] },
  },
  'terminal.data': {
    delivery: 'broadcast',
    payloadKind: 'ephemeral',
    consumer: 'overlay',
    replayKind: 'ignore',
  },
  'usage.update': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'append',
  },
  'xagent.askReturnReady': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'xagent', keyFields: ['parentSessionId'] },
  },
  'xagent.tasksChanged': {
    delivery: 'broadcast',
    payloadKind: 'entity',
    consumer: 'store',
    replayKind: 'entity-latest',
    sync: { lane: 'xagent', keyFields: ['parentSessionId'] },
  },
  'sessionLink.changed': {
    delivery: 'broadcast',
    payloadKind: 'snapshot',
    consumer: 'store',
    replayKind: 'global-idempotent',
    sync: { lane: 'sessionLinks', keyFields: [], authoritative: true },
  },
  'prompts.changed': {
    delivery: 'broadcast',
    payloadKind: 'invalidation',
    consumer: 'store',
    replayKind: 'global-idempotent',
  },
};

const ALL_METHODS = Object.keys(EXPECTED);

describe('REMOTE_EVENT_CONTRACTS · 全量契约表', () => {
  it('恰好 37 条事件，方法与期望表一一对应且列表冻结', () => {
    expect(REMOTE_EVENT_METHODS).toHaveLength(37);
    expect(ALL_METHODS).toHaveLength(37);
    expect(new Set(REMOTE_EVENT_METHODS).size).toBe(37);
    expect(Object.isFrozen(REMOTE_EVENT_METHODS)).toBe(true);
    expect([...REMOTE_EVENT_METHODS].sort()).toEqual([...ALL_METHODS].sort());
    expect(Object.keys(REMOTE_EVENT_CONTRACTS).sort()).toEqual([...ALL_METHODS].sort());
  });

  it('每条契约的 method / 投递面 / payload / 消费方 / 重放策略 / sync 车道与期望一致', () => {
    for (const method of REMOTE_EVENT_METHODS) {
      const contract = getRemoteEventContract(method);
      expect(contract).toBeDefined();
      const expected = EXPECTED[method]!;

      expect(contract!.method).toBe(method);
      expect(contract!.delivery).toBe(expected.delivery);
      expect(contract!.payloadKind).toBe(expected.payloadKind);
      expect(contract!.consumer).toBe(expected.consumer);
      expect(contract!.replay.kind).toBe(expected.replayKind);

      if (expected.sync) {
        expect(contract!.sync).toMatchObject(expected.sync);
        expect(Array.isArray(contract!.sync!.keyFields)).toBe(true);
        expect(typeof contract!.sync!.lane).toBe('string');
      } else {
        expect(contract!.sync).toBeUndefined();
      }
    }
  });

  it('每条推送显式声明背压与载荷档位，既有丢弃语义仅覆盖遥测和画面帧', () => {
    for (const method of REMOTE_EVENT_METHODS) {
      const contract = getRemoteEventContract(method)!;
      const expectedBackpressure = method === 'device.metrics'
        ? 'shed-ephemeral'
        : method === 'screencast.frame'
          ? 'drop-frame'
          : 'reliable-ordered';
      expect(contract.backpressure, method).toBe(expectedBackpressure);
      expect(['tiny', 'standard', 'large-stream']).toContain(contract.maxPayloadTier);
    }
    expect(getRemoteEventContract('session.stream')!.maxPayloadTier).toBe('large-stream');
    expect(getRemoteEventContract('terminal.data')!.maxPayloadTier).toBe('large-stream');
    expect(getRemoteEventContract('terminal.data')!.rateLimit).toBe('exempt');
    expect(getRemoteEventContract('screencast.frame')!.rateLimit).toBe('exempt');
    expect(getRemoteEventContract('device.metrics')!.rateLimit).toBeUndefined();
  });

  it('keyFields / sessionField 等元数据形状有效（可供 dedupe 与恢复折叠消费）', () => {
    for (const method of REMOTE_EVENT_METHODS) {
      const replay = getRemoteEventContract(method)!.replay;
      if (replay.kind === 'entity-latest') {
        expect(replay.keyFields.length).toBeGreaterThan(0);
        for (const field of replay.keyFields) expect(typeof field).toBe('string');
      } else if (replay.kind === 'entity-latest-unless') {
        expect(replay.keyFields.length).toBeGreaterThan(0);
        expect(typeof replay.unlessField).toBe('string');
        expect(typeof replay.unlessEquals).toBe('string');
      } else if (replay.kind === 'stream-fold') {
        expect(typeof replay.sessionField).toBe('string');
        expect(replay.sessionField.length).toBeGreaterThan(0);
      }
    }
    // 待审批的两条事件共享 dedupe 命名空间（new/resolved 必须互相去重）。
    expect(getRemoteEventContract('approval.new')!.replay).toMatchObject({ entityFamily: 'approval' });
    expect(getRemoteEventContract('approval.resolved')!.replay).toMatchObject({ entityFamily: 'approval' });
    expect(getRemoteEventContract('session.invalidate')!.replay).toMatchObject({
      unlessField: 'reason',
      unlessEquals: 'undo',
    });
  });

  it('未知方法返回 undefined，不臆造默认契约', () => {
    expect(getRemoteEventContract('session.unknown')).toBeUndefined();
    expect(getRemoteEventContract('')).toBeUndefined();
    expect(getRemoteEventContract('toString')).toBeUndefined();
  });
});

describe('isResumeIgnoredMethod / isResumeStreamFoldedMethod', () => {
  it('仅瞬时/生命周期/客户端处理事件在恢复时被忽略', () => {
    for (const method of [
      'device.metrics',
      'device.revoked',
      'screencast.frame',
      'screencast.state',
      'terminal.data',
    ]) {
      expect(isResumeIgnoredMethod(method)).toBe(true);
    }
    for (const method of [
      'approval.new',
      'session.stream',
      'session.thinking',
      'session.taskProgress',
      'session.updated',
      'unknown.method',
    ]) {
      expect(isResumeIgnoredMethod(method)).toBe(false);
    }
  });

  it('仅 session.stream / session.thinking / session.taskProgress 走流折叠', () => {
    expect(isResumeStreamFoldedMethod('session.stream')).toBe(true);
    expect(isResumeStreamFoldedMethod('session.thinking')).toBe(true);
    expect(isResumeStreamFoldedMethod('session.taskProgress')).toBe(true);
    expect(isResumeStreamFoldedMethod('session.runtime')).toBe(false);
    expect(isResumeStreamFoldedMethod('usage.update')).toBe(false);
    expect(isResumeStreamFoldedMethod('unknown.method')).toBe(false);
  });
});

describe('extractResumeStreamSessionId', () => {
  it('按契约 sessionField 取出会话 id', () => {
    expect(extractResumeStreamSessionId('session.stream', { sessionId: 's1', turnId: 1, append: 'x' })).toBe('s1');
    expect(extractResumeStreamSessionId('session.thinking', { sessionId: 's3', turnId: 1, append: 'y' })).toBe('s3');
    expect(extractResumeStreamSessionId('session.taskProgress', { sessionId: 's2' })).toBe('s2');
  });

  it('缺字段/空串/非对象/非流折叠方法一律 null', () => {
    expect(extractResumeStreamSessionId('session.stream', {})).toBeNull();
    expect(extractResumeStreamSessionId('session.stream', { sessionId: '' })).toBeNull();
    expect(extractResumeStreamSessionId('session.stream', { sessionId: 42 })).toBeNull();
    expect(extractResumeStreamSessionId('session.stream', null)).toBeNull();
    expect(extractResumeStreamSessionId('session.stream', [])).toBeNull();
    expect(extractResumeStreamSessionId('session.runtime', { sessionId: 's1' })).toBeNull();
    expect(extractResumeStreamSessionId('unknown.method', { sessionId: 's1' })).toBeNull();
  });
});

describe('dedupeKeyForRemoteEvent', () => {
  it('global-idempotent：方法级全局键（与 params 无关）', () => {
    for (const method of [
      'antigravity.accountsUpdated',
      'antigravity.warmup',
      'cron.runsUpdated',
      'cron.updated',
      'notification.updated',
      'session.listChanged',
      'settings.updated',
    ]) {
      expect(dedupeKeyForRemoteEvent(method, { anything: 1 })).toBe(`global:${method}`);
    }
  });

  it('approval.new / approval.resolved 共享 entityFamily=approval，按 sessionId\\nrequestId 配对', () => {
    const newKey = dedupeKeyForRemoteEvent('approval.new', { sessionId: 's1', requestId: 'r1' });
    const resolvedKey = dedupeKeyForRemoteEvent('approval.resolved', { sessionId: 's1', requestId: 'r1' });
    expect(newKey).toBe('approval:s1\nr1');
    expect(resolvedKey).toBe(newKey);
    expect(dedupeKeyForRemoteEvent('approval.new', { sessionId: 's1', requestId: 'r2' })).not.toBe(newKey);
    expect(dedupeKeyForRemoteEvent('approval.new', { sessionId: 's2', requestId: 'r1' })).not.toBe(newKey);
    expect(dedupeKeyForRemoteEvent('approval.new', { sessionId: 's1' })).toBeNull();
    expect(dedupeKeyForRemoteEvent('approval.resolved', { requestId: 'r1' })).toBeNull();
    expect(dedupeKeyForRemoteEvent('approval.new', null)).toBeNull();
  });

  it('XAgent 按 parentSessionId 分键（两条事件各自独立命名空间）', () => {
    expect(dedupeKeyForRemoteEvent('xagent.tasksChanged', { parentSessionId: 'p1' })).toBe(
      'xagent.tasksChanged:p1',
    );
    expect(dedupeKeyForRemoteEvent('xagent.askReturnReady', { parentSessionId: 'p1' })).toBe(
      'xagent.askReturnReady:p1',
    );
    expect(dedupeKeyForRemoteEvent('xagent.tasksChanged', { parentSessionId: 'p2' })).toBe(
      'xagent.tasksChanged:p2',
    );
    expect(dedupeKeyForRemoteEvent('xagent.tasksChanged', {})).toBeNull();
  });

  it('toolActivity 按 sessionId\\nkind 分键（browser / computer 互不覆盖）', () => {
    expect(dedupeKeyForRemoteEvent('session.toolActivity', { sessionId: 's1', kind: 'browser' })).toBe(
      'session.toolActivity:s1\nbrowser',
    );
    expect(dedupeKeyForRemoteEvent('session.toolActivity', { sessionId: 's1', kind: 'computer' })).toBe(
      'session.toolActivity:s1\ncomputer',
    );
    expect(dedupeKeyForRemoteEvent('session.toolActivity', { sessionId: 's1' })).toBeNull();
    expect(dedupeKeyForRemoteEvent('session.toolActivity', { kind: 'browser' })).toBeNull();
  });

  it('session.invalidate 的 undo 不参与去重（其余 reason 仍按 sessionId 去重）', () => {
    expect(dedupeKeyForRemoteEvent('session.invalidate', { sessionId: 's1' })).toBe(
      'session.invalidate:s1',
    );
    expect(
      dedupeKeyForRemoteEvent('session.invalidate', { sessionId: 's1', reason: 'undo' }),
    ).toBeNull();
    expect(
      dedupeKeyForRemoteEvent('session.invalidate', { sessionId: 's1', reason: 'archive' }),
    ).toBe('session.invalidate:s1');
  });

  it('其余 entity-latest 事件按自身 keyFields 派生', () => {
    expect(dedupeKeyForRemoteEvent('race.updated', { raceId: 'r1' })).toBe('race.updated:r1');
    expect(dedupeKeyForRemoteEvent('session.dispatching', { sessionId: 's1' })).toBe(
      'session.dispatching:s1',
    );
    expect(dedupeKeyForRemoteEvent('session.queued', { sessionId: 's1' })).toBe('session.queued:s1');
    expect(dedupeKeyForRemoteEvent('session.updated', { id: 's1' })).toBe('session.updated:s1');
    expect(dedupeKeyForRemoteEvent('subagent.applyStatus', { engine: 'claude' })).toBe(
      'subagent.applyStatus:claude',
    );
  });

  it('append / stream / ignore / 未知方法不参与去重', () => {
    for (const method of [
      'session.dispatchAborted',
      'session.queueConsumed',
      'session.runtime',
      'session.stream',
      'session.thinking',
      'session.taskProgress',
      'session.turnEnded',
      'usage.update',
      'device.metrics',
      'device.revoked',
      'screencast.frame',
      'screencast.state',
      'terminal.data',
      'unknown.method',
    ]) {
      expect(dedupeKeyForRemoteEvent(method, { sessionId: 's1', id: 'x' })).toBeNull();
    }
  });

  it('params 形状异常时安全返回 null', () => {
    expect(dedupeKeyForRemoteEvent('session.updated', null)).toBeNull();
    expect(dedupeKeyForRemoteEvent('session.updated', [])).toBeNull();
    expect(dedupeKeyForRemoteEvent('session.updated', {})).toBeNull();
    expect(dedupeKeyForRemoteEvent('session.updated', { id: '' })).toBeNull();
    expect(dedupeKeyForRemoteEvent('settings.updated', null)).toBe('global:settings.updated');
  });
});

describe('resolveSyncTargetForRemoteEvent', () => {
  it('未登记 sync 的事件返回 null（不参与宿主版本对账）', () => {
    for (const method of [
      'antigravity.accountsUpdated',
      'device.metrics',
      'race.updated',
      'session.stream',
      'session.thinking',
      'session.runtime',
      'usage.update',
      'unknown.method',
    ]) {
      expect(resolveSyncTargetForRemoteEvent(method, { sessionId: 's1' })).toBeNull();
    }
  });

  it('整表快照车道：key 固定 "*" 且 authoritative=true', () => {
    expect(resolveSyncTargetForRemoteEvent('antigravity.warmup', {})).toEqual({
      lane: 'antigravityWarmup',
      key: '*',
      authoritative: true,
    });
    expect(resolveSyncTargetForRemoteEvent('cron.updated', { items: [] })).toEqual({
      lane: 'crons',
      key: '*',
      authoritative: true,
    });
    expect(resolveSyncTargetForRemoteEvent('cron.runsUpdated', { runs: [] })).toEqual({
      lane: 'cronRuns',
      key: '*',
      authoritative: true,
    });
    expect(resolveSyncTargetForRemoteEvent('notification.updated', { items: [] })).toEqual({
      lane: 'notifications',
      key: '*',
      authoritative: true,
    });
    expect(resolveSyncTargetForRemoteEvent('settings.updated', { language: 'zh' })).toEqual({
      lane: 'settings',
      key: '*',
      authoritative: true,
    });
  });

  it('实体车道：按 keyFields 拼复合 key 且 authoritative=false', () => {
    expect(resolveSyncTargetForRemoteEvent('approval.new', { sessionId: 's1', requestId: 'r1' })).toEqual({
      lane: 'approvals',
      key: 's1\nr1',
      authoritative: false,
    });
    expect(
      resolveSyncTargetForRemoteEvent('approval.resolved', { sessionId: 's1', requestId: 'r1' }),
    ).toEqual({ lane: 'approvals', key: 's1\nr1', authoritative: false });
    expect(resolveSyncTargetForRemoteEvent('session.queued', { sessionId: 's1' })).toEqual({
      lane: 'queues',
      key: 's1',
      authoritative: false,
    });
    expect(
      resolveSyncTargetForRemoteEvent('session.toolActivity', { sessionId: 's1', kind: 'computer' }),
    ).toEqual({ lane: 'toolActivity', key: 's1\ncomputer', authoritative: false });
    expect(resolveSyncTargetForRemoteEvent('session.updated', { id: 's1' })).toEqual({
      lane: 'sessions',
      key: 's1',
      authoritative: false,
    });
    expect(resolveSyncTargetForRemoteEvent('subagent.applyStatus', { engine: 'claude' })).toEqual({
      lane: 'subagentApply',
      key: 'claude',
      authoritative: false,
    });
    expect(resolveSyncTargetForRemoteEvent('xagent.tasksChanged', { parentSessionId: 'p1' })).toEqual({
      lane: 'xagent',
      key: 'p1',
      authoritative: false,
    });
    expect(resolveSyncTargetForRemoteEvent('xagent.askReturnReady', { parentSessionId: 'p1' })).toEqual({
      lane: 'xagent',
      key: 'p1',
      authoritative: false,
    });
  });

  it('keyFields 缺任一字段 / params 非对象时返回 null（不制造不完整 key）', () => {
    expect(resolveSyncTargetForRemoteEvent('approval.new', { sessionId: 's1' })).toBeNull();
    expect(resolveSyncTargetForRemoteEvent('approval.new', { requestId: 'r1' })).toBeNull();
    expect(
      resolveSyncTargetForRemoteEvent('session.toolActivity', { sessionId: 's1', kind: '' }),
    ).toBeNull();
    expect(resolveSyncTargetForRemoteEvent('session.updated', null)).toBeNull();
    expect(resolveSyncTargetForRemoteEvent('xagent.tasksChanged', [])).toBeNull();
    expect(resolveSyncTargetForRemoteEvent('xagent.tasksChanged', 'p1')).toBeNull();
  });

  it('buildSyncEntityKey 与契约使用的复合键分隔符一致', () => {
    expect(buildSyncEntityKey('s1', 'browser')).toBe('s1\nbrowser');
    expect(buildSyncEntityKey('s1', 'r1')).toBe(
      resolveSyncTargetForRemoteEvent('approval.new', { sessionId: 's1', requestId: 'r1' })!.key,
    );
  });
});

describe('session.taskProgress 终态白名单、回放瘦身与隐藏放行判据', () => {
  it('显式终态白名单仅放行 completed/failed/canceled，绝不误判 running 或缺省 status', () => {
    expect(isTerminalTaskProgressStatus('completed')).toBe(true);
    expect(isTerminalTaskProgressStatus('failed')).toBe(true);
    expect(isTerminalTaskProgressStatus('canceled')).toBe(true);
    for (const nonTerm of ['pending', 'in_progress', 'running', '', undefined, null, 1]) {
      expect(isTerminalTaskProgressStatus(nonTerm)).toBe(false);
    }

    expect(isTerminalTaskProgressEvent('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'completed' })).toBe(true);
    expect(isTerminalTaskProgressEvent('session.taskProgress', { sessionId: 's1', messageId: 'm1', status: 'running' })).toBe(false);
    expect(isTerminalTaskProgressEvent('session.taskProgress', { sessionId: 's1', messageId: 'm1' })).toBe(false);
    expect(isTerminalTaskProgressEvent('session.stream', { sessionId: 's1', status: 'completed' })).toBe(false);
  });

  it('taskProgressEntityKey / taskProgressReplayDedupeKey 语义边界清晰且保持 dedupeKeyForRemoteEvent 不变', () => {
    const term = { sessionId: 's1', messageId: 'm1', status: 'completed' };
    const live = { sessionId: 's1', messageId: 'm1', status: 'in_progress' };
    expect(dedupeKeyForRemoteEvent('session.taskProgress', term)).toBeNull();
    expect(taskProgressEntityKey('session.taskProgress', live)).toBe('taskProgress:s1\nm1');
    expect(taskProgressEntityKey('session.stream', live)).toBeNull();
    expect(taskProgressReplayDedupeKey('session.taskProgress', term)).toBe('taskProgress:s1\nm1');
    expect(taskProgressReplayDedupeKey('session.taskProgress', live)).toBeNull();
    expect(taskProgressReplayDedupeKey('session.taskProgress', { sessionId: 's1', status: 'completed' })).toBeNull();
  });

  it('stripTaskProgressTranscriptForResume 整字段剥离 transcript 且完整保留元信息（契约 642）', () => {
    const raw = {
      sessionId: 's1',
      messageId: 'm1',
      status: 'completed',
      durationMs: 12_345,
      line: 'finished',
      bgFallbackSettled: false,
      subagent: { name: 'Auditor', stats: { totalToolUseCount: 115 } },
      transcript: [{ seq: 1, kind: 'text', text: 'x'.repeat(200_000), ts: 1 }],
    };
    const compact = stripTaskProgressTranscriptForResume(raw);
    expect(compact).toEqual({
      sessionId: 's1',
      messageId: 'm1',
      status: 'completed',
      durationMs: 12_345,
      line: 'finished',
      bgFallbackSettled: false,
      subagent: { name: 'Auditor', stats: { totalToolUseCount: 115 } },
    });
    expect('transcript' in (compact ?? {})).toBe(false);
    expect(stripTaskProgressTranscriptForResume(null)).toBeNull();
  });

  it('isCompactHiddenTaskProgress 同时按 16 KiB 守住 transcript 与大型 workflow 终态帧', () => {
    expect(isCompactHiddenTaskProgress({ sessionId: 's1', status: 'completed' })).toBe(true);
    expect(
      isCompactHiddenTaskProgress({
        sessionId: 's1',
        status: 'completed',
        transcript: [{ seq: 1, kind: 'text', text: 'a'.repeat(HIDDEN_TASK_PROGRESS_MAX_CHARS), ts: 1 }],
      }),
    ).toBe(true);
    expect(
      isCompactHiddenTaskProgress({
        sessionId: 's1',
        status: 'completed',
        transcript: [{ seq: 1, kind: 'text', text: 'a'.repeat(HIDDEN_TASK_PROGRESS_MAX_CHARS + 1), ts: 1 }],
      }),
    ).toBe(false);
    // 大型终态 workflow 同样受控，不得绕过隐藏连接流控
    expect(
      isCompactHiddenTaskProgress({
        sessionId: 's1',
        status: 'completed',
        workflow: {
          name: 'wf',
          status: 'completed',
          phases: [{ title: 'p', agents: [{ id: 'a', label: 'A', state: 'done', summary: 'w'.repeat(HIDDEN_TASK_PROGRESS_MAX_CHARS + 100) }] }],
        },
      }),
    ).toBe(false);
  });
});
