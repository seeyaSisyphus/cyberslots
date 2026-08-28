/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { useHaptic } from './useHaptic';
import { haptics } from '../services/haptics';

function TestHapticConsumer({ onMount }: { onMount: (api: ReturnType<typeof useHaptic>) => void }) {
  const api = useHaptic();
  onMount(api);
  return <div data-testid="haptic-status">{api.enabled ? 'enabled' : 'disabled'}</div>;
}

describe('useHaptic Hook', () => {
  let vibrateMock: Mock;
  let host: HTMLDivElement;

  beforeEach(() => {
    vibrateMock = vi.fn().mockReturnValue(true);
    Object.defineProperty(globalThis, 'navigator', {
      value: { vibrate: vibrateMock },
      configurable: true,
      writable: true,
    });
    localStorage.clear();
    haptics.setEnabled(true);
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    host.remove();
  });

  it('provides haptic action methods and reactive enabled state', async () => {
    let hookApi!: ReturnType<typeof useHaptic>;
    const root = createRoot(host);

    await act(async () => {
      root.render(<TestHapticConsumer onMount={(api) => { hookApi = api; }} />);
    });

    expect(hookApi.enabled).toBe(true);
    expect(host.textContent).toBe('enabled');

    // Test convenience methods
    hookApi.tick();
    expect(vibrateMock).toHaveBeenLastCalledWith(8);

    hookApi.light();
    expect(vibrateMock).toHaveBeenLastCalledWith(15);

    hookApi.medium();
    expect(vibrateMock).toHaveBeenLastCalledWith(28);

    hookApi.heavy();
    expect(vibrateMock).toHaveBeenLastCalledWith(45);

    hookApi.rigid();
    expect(vibrateMock).toHaveBeenLastCalledWith(45);

    hookApi.success();
    expect(vibrateMock).toHaveBeenLastCalledWith([12, 50, 22]);

    hookApi.warning();
    expect(vibrateMock).toHaveBeenLastCalledWith([25, 60, 25]);

    hookApi.error();
    expect(vibrateMock).toHaveBeenLastCalledWith([35, 45, 35, 45, 35]);

    // Test reactivity on setEnabled
    await act(async () => {
      hookApi.setEnabled(false);
    });

    expect(hookApi.enabled).toBe(false);
    expect(host.textContent).toBe('disabled');

    await act(async () => root.unmount());
  });
});
