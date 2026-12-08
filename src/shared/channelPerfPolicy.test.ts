import { describe, expect, it } from 'vitest';

import {
  CHANNEL_PAYLOAD_MAX_NODES,
  channelPerfPolicyFor,
  checkChannelPayload,
  ipcBudgetFor,
  PerfBudgetViolationError,
  perfStrictEnabled,
  samplePayloadBytes,
} from './channelPerfPolicy';

describe('channelPerfPolicy', () => {
  it('保留旧 IPC 默认与长通道预算', () => {
    expect(ipcBudgetFor('session:list').budgetMs).toBe(150);
    for (const channel of ['session:create', 'worktree:merge', 'engine-cli:update', 'session:export-logs', 'remote:export-lan-cert']) {
      expect(ipcBudgetFor(channel).budgetMs).toBe(2000);
    }
  });

  it('RPC 默认保留 1000ms，长任务与大载荷显式分档', () => {
    expect(channelPerfPolicyFor('rpc', 'session.list').warnMs).toBe(1000);
    expect(channelPerfPolicyFor('rpc', 'worktree.pendingSummary').warnMs).toBe(1000);
    expect(channelPerfPolicyFor('rpc', 'session.messageBody').profile).toBe('bulk-transfer');
    expect(channelPerfPolicyFor('rpc', 'session.messageBody').responseWarnBytes).toBe(Number.POSITIVE_INFINITY);
  });

  it('标量直接读取长度，普通对象采样有深度与节点上限', () => {
    expect(samplePayloadBytes(new Uint8Array(1024)).bytes).toBe(1024);
    let deep: Record<string, unknown> = { value: 'x'.repeat(2 * 1024 * 1024) };
    for (let index = 0; index < 20; index += 1) deep = { nested: deep };
    const sample = samplePayloadBytes(deep);
    expect(sample.nodes).toBeLessThanOrEqual(CHANNEL_PAYLOAD_MAX_NODES);
    expect(sample.truncated).toBe(true);
    expect(samplePayloadBytes(Array.from({ length: 1000 }, () => null)).nodes).toBeLessThanOrEqual(CHANNEL_PAYLOAD_MAX_NODES);
    expect(samplePayloadBytes(Array.from({ length: 1000 }, () => null)).truncated).toBe(true);
  });

  it('严格态对非 bulk-transfer 超体积响应抛专用异常，生产态只返回告警事实', () => {
    const value = 'x'.repeat(300 * 1024);
    expect(() => checkChannelPayload('ipc', 'session:list', value, { CS_PERF_STRICT: '1', NODE_ENV: 'development' })).toThrow(
      PerfBudgetViolationError,
    );
    const production = checkChannelPayload('ipc', 'session:list', value, { CS_PERF_STRICT: '1', NODE_ENV: 'production' });
    expect(production.violation).toBeInstanceOf(PerfBudgetViolationError);
    expect(production.sample.bytes).toBeGreaterThan(512 * 1024);
    expect(() => checkChannelPayload('ipc', 'session:list', value, { CS_PERF_STRICT: '1' }, true)).not.toThrow();
    expect(checkChannelPayload('ipc', 'session:messages-get', value, { CS_PERF_STRICT: '1' }).violation).toBeUndefined();
  });

  it('严格开关只在显式开发/测试环境启用', () => {
    expect(perfStrictEnabled({ CS_PERF_STRICT: '1', NODE_ENV: 'development' }, false)).toBe(true);
    expect(perfStrictEnabled({ CS_PERF_STRICT: '1', NODE_ENV: 'production' }, false)).toBe(false);
    expect(perfStrictEnabled({ CS_PERF_STRICT: '1', CS_PERF_PRODUCTION: '1' }, false)).toBe(false);
    expect(perfStrictEnabled({}, false)).toBe(false);
  });
});
