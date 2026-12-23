// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { refreshEngineSettingsCatalog, useEngineSettingsCatalog, useEngineSettingsCatalogState } from './useEngineSettingsCatalog';
import { useRemoteStore } from '../store/remoteStore';
import type { PublicSettings } from '../rpc/protocol';

const call = vi.hoisted(() => vi.fn());

vi.mock('../store/remoteStore', async (orig) => {
  const mod = await orig<typeof import('../store/remoteStore')>();
  return { ...mod, client: { call } };
});

function Probe(): JSX.Element {
  const catalog = useEngineSettingsCatalog(true);
  return <output>{JSON.stringify(catalog)}</output>;
}

function StateProbe(): JSX.Element {
  const state = useEngineSettingsCatalogState(true);
  return <output>{JSON.stringify(state)}</output>;
}

describe('useEngineSettingsCatalog', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    call.mockReset();
    useRemoteStore.setState({ settings: {} as PublicSettings });
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  it('notifies mounted consumers to retry through the aggregate refresh channel', async () => {
    call.mockResolvedValueOnce({ kimi: { models: [] } }).mockResolvedValueOnce({ kimi: { models: [{ value: 'new', label: 'New' }] } });
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });
    expect(call).toHaveBeenLastCalledWith('engine.settingsCatalog', { force: false }, 60_000);

    await act(async () => {
      refreshEngineSettingsCatalog();
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(call).toHaveBeenLastCalledWith('engine.settingsCatalog', { refresh: true }, 60_000);
    expect(host.textContent).toContain('new');
  });

  it('exposes loading and failure, then clears both on a successful retry', async () => {
    const pending = Promise.withResolvers<never>();
    call.mockReturnValueOnce(pending.promise);
    await act(async () => {
      root.render(<StateProbe />);
    });
    expect(host.textContent).toContain('"loading":true');
    await act(async () => {
      pending.reject(new Error('offline'));
      await Promise.resolve();
    });
    expect(host.textContent).toContain('"error":true');
    expect(host.textContent).toContain('"loading":false');
    await act(async () => {
      useRemoteStore.setState({ settings: { ...useRemoteStore.getState().settings!, themeMode: 'light' } });
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(1);

    call.mockResolvedValueOnce({ dsh: { models: [] } });
    await act(async () => {
      refreshEngineSettingsCatalog();
      await Promise.resolve();
    });
    expect(host.textContent).toContain('"error":false');
    expect(host.textContent).toContain('"loading":false');
    await act(async () => {
      useRemoteStore.setState({ settings: { ...useRemoteStore.getState().settings!, language: 'en' } });
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(2);
  });

  it('does not consume a retry that happened while the consumer was inactive', async () => {
    function InactiveProbe({ active }: { active: boolean }): null {
      useEngineSettingsCatalogState(active);
      return null;
    }
    call.mockResolvedValue({ codex: { models: [] } });
    await act(async () => root.render(<InactiveProbe active={false} />));
    await act(async () => refreshEngineSettingsCatalog());
    await act(async () => root.render(<InactiveProbe active />));
    expect(call).toHaveBeenCalledTimes(1);
    expect(call).toHaveBeenLastCalledWith('engine.settingsCatalog', { force: false }, 60_000);
  });

  it('retries a failed request when the hidden-model signature changes', async () => {
    call.mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ dsh: { models: [{ value: 'new', label: 'New' }] } });
    await act(async () => {
      root.render(<Probe />);
      await Promise.resolve();
    });
    expect(host.textContent).toBe('{}');

    await act(async () => {
      useRemoteStore.setState({ settings: { ...useRemoteStore.getState().settings!, dshHiddenModels: ['old'] } });
      await Promise.resolve();
    });
    expect(call).toHaveBeenCalledTimes(2);
    expect(host.textContent).toContain('new');
  });
});
