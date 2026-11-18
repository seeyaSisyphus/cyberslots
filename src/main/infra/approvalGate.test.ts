import { describe, expect, it } from 'vitest';
import {
  GrantMemory,
  createBrowserDecideGate,
  decideGate,
  grantKey,
  hostMatchesWhitelist,
  isAutoApproveMode,
} from './approvalGate';

describe('approvalGate', () => {
  it('GrantMemory FIFO 上限与按会话前缀清理', () => {
    const mem = new GrantMemory();
    mem.add('s1|tool:click');
    mem.add('s2|tool:type');
    expect(mem.has('s1|tool:click')).toBe(true);
    expect(mem.deleteSession('s1')).toBe(1);
    expect(mem.has('s1|tool:click')).toBe(false);
    expect(mem.has('s2|tool:type')).toBe(true);
  });

  it('isAutoApproveMode 与 hostMatchesWhitelist 口径正确', () => {
    expect(isAutoApproveMode('auto', false)).toBe(true);
    expect(isAutoApproveMode('yolo', true)).toBe(false);
    expect(hostMatchesWhitelist('api.example.com', ['*.example.com'])).toBe(true);
    expect(hostMatchesWhitelist('example.com', ['*.example.com'])).toBe(true);
    expect(hostMatchesWhitelist('evil.com', ['*.example.com'])).toBe(false);
  });

  it('decideGate / grantKey 覆盖 computer 与 browser 双域', () => {
    expect(decideGate({ name: 'screenshot', tier: 'read' }, true)).toEqual({ decision: 'allow' });
    expect(decideGate({ name: 'click', tier: 'write' }, true).decision).toBe('deny');
    expect(decideGate({ name: 'click', tier: 'write' }, false).decision).toBe('approve');

    expect(grantKey('s1', { name: 'click', tier: 'write' })).toBe('s1|tool:click');
    expect(grantKey('s1', { name: 'screenshot', tier: 'read' })).toBeUndefined();

    expect(grantKey('s1', { name: 'mock_route', tier: 'write' }, { urlPattern: '*' })).toBeUndefined();
    expect(grantKey('s1', { name: 'navigate_page', tier: 'navigate' }, { url: 'https://Example.COM/a' })).toBe(
      's1|nav:example.com',
    );
    expect(
      grantKey('s1', { name: 'get_network', tier: 'inspect' }, { includeBody: true }, 'Api.Example.COM'),
    ).toBe('s1|inspect:get_network_body:api.example.com');

    const browserGate = createBrowserDecideGate({
      requiresPerCallApproval: (def, args) => def.name === 'get_storage' && args.values === true,
      mockRouteGateReason: () => 'mock reason',
      storageLabel: (t) => t,
      parseStorageType: (raw) => String(raw ?? 'local'),
    });
    expect(browserGate({ name: 'navigate_page', tier: 'navigate' }, { url: 'https://a.example.com' }, ['*.example.com'])).toEqual({
      decision: 'allow',
    });
    expect(browserGate({ name: 'get_storage', tier: 'inspect' }, { values: true }, [], 'yolo').decision).toBe('approve');
  });
});
