/**
 * @vitest-environment jsdom
 */
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { HapticsManager, haptics } from './haptics';

describe('HapticsManager', () => {
  let vibrateMock: Mock;
  let manager: HapticsManager;

  beforeEach(() => {
    vibrateMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, 'navigator', {
      value: { vibrate: vibrateMock },
      configurable: true,
      writable: true,
    });
    localStorage.clear();
    manager = new HapticsManager();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('triggers light impact vibration by default', () => {
    const result = manager.impact('light');
    expect(result).toBe(true);
    expect(vibrateMock).toHaveBeenCalledWith(15);
  });

  it('triggers all 5 tiers of impact patterns', () => {
    manager.impact('tick');
    expect(vibrateMock).toHaveBeenLastCalledWith(8);

    manager.impact('light');
    expect(vibrateMock).toHaveBeenLastCalledWith(15);

    manager.impact('medium');
    expect(vibrateMock).toHaveBeenLastCalledWith(28);

    manager.impact('heavy');
    expect(vibrateMock).toHaveBeenLastCalledWith(45);

    manager.impact('rigid');
    expect(vibrateMock).toHaveBeenLastCalledWith(45);
  });

  it('triggers compound notification patterns', () => {
    manager.notification('success');
    expect(vibrateMock).toHaveBeenLastCalledWith([12, 50, 22]);

    manager.notification('warning');
    expect(vibrateMock).toHaveBeenLastCalledWith([25, 60, 25]);

    manager.notification('error');
    expect(vibrateMock).toHaveBeenLastCalledWith([35, 45, 35, 45, 35]);
  });

  it('throttles rapid selection calls to prevent motor clogging', () => {
    const now = 1000;
    vi.spyOn(Date, 'now').mockReturnValue(now);

    const first = manager.selection();
    expect(first).toBe(true);
    expect(vibrateMock).toHaveBeenCalledTimes(1);

    // Call 20ms later (within 40ms throttle window)
    vi.spyOn(Date, 'now').mockReturnValue(now + 20);
    const second = manager.selection();
    expect(second).toBe(false);
    expect(vibrateMock).toHaveBeenCalledTimes(1);

    // Call 50ms later (outside 40ms throttle window)
    vi.spyOn(Date, 'now').mockReturnValue(now + 50);
    const third = manager.selection();
    expect(third).toBe(true);
    expect(vibrateMock).toHaveBeenCalledTimes(2);
  });

  it('respects enabled/disabled state and notifies subscribers', () => {
    const subscriber = vi.fn();
    const unsubscribe = manager.subscribe(subscriber);

    expect(manager.isEnabled()).toBe(true);

    manager.setEnabled(false);
    expect(manager.isEnabled()).toBe(false);
    expect(subscriber).toHaveBeenCalledWith(false);
    expect(localStorage.getItem('cs_mobile_haptics')).toBe('false');

    // Vibrations should be no-ops when disabled
    const impactRes = manager.impact('medium');
    const notifRes = manager.notification('success');
    const selectRes = manager.selection();

    expect(impactRes).toBe(false);
    expect(notifRes).toBe(false);
    expect(selectRes).toBe(false);
    expect(vibrateMock).not.toHaveBeenCalled();

    unsubscribe();
    manager.setEnabled(true);
    expect(subscriber).toHaveBeenCalledTimes(1); // not called again after unsubscribe
  });

  it('handles environment with no vibrate support or runtime exceptions gracefully', () => {
    Object.defineProperty(globalThis, 'navigator', {
      value: {},
      configurable: true,
      writable: true,
    });

    expect(() => manager.impact('light')).not.toThrow();
    expect(manager.impact('light')).toBe(false);

    // When vibrate throws (e.g., SecurityError)
    Object.defineProperty(globalThis, 'navigator', {
      value: {
        vibrate: () => {
          throw new Error('Blocked by security policy');
        },
      },
      configurable: true,
      writable: true,
    });

    expect(() => manager.impact('heavy')).not.toThrow();
    expect(manager.impact('heavy')).toBe(false);
  });

  it('singleton export is available and initialized', () => {
    expect(haptics).toBeInstanceOf(HapticsManager);
    expect(typeof haptics.impact).toBe('function');
  });
});
