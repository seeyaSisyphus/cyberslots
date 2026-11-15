import { describe, expect, it, vi } from 'vitest';
import { PermissionRouter } from './permissionRouter';

describe('PermissionRouter', () => {
  it('routes matching requestId prefix to registered handler and returns false when unmatched', () => {
    const router = new PermissionRouter();
    const browser = vi.fn().mockReturnValue(true);
    const computer = vi.fn().mockReturnValue(false);
    const xagent = vi.fn().mockReturnValue(true);

    router.register('browser:', browser);
    router.register('computer:', computer);
    router.register('xagent:', xagent);

    expect(router.dispatch('browser:req-1', 'allow')).toBe(true);
    expect(browser).toHaveBeenCalledWith('browser:req-1', 'allow');

    expect(router.dispatch('computer:req-2', 'allow')).toBe(false);
    expect(computer).toHaveBeenCalledWith('computer:req-2', 'allow');

    expect(router.dispatch('xagent:task1:req-3', 'allow_once')).toBe(true);
    expect(xagent).toHaveBeenCalledWith('xagent:task1:req-3', 'allow_once');

    expect(router.dispatch('engine-native-req', 'allow')).toBe(false);
  });

  it('unregister only removes matching handler instance', () => {
    const router = new PermissionRouter();
    const first = vi.fn().mockReturnValue(true);
    const second = vi.fn().mockReturnValue(true);

    const disposeFirst = router.register('xagent:', first);
    router.register('xagent:', second);

    disposeFirst();
    expect(router.dispatch('xagent:1', 'allow')).toBe(true);
    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledTimes(1);
  });
});
