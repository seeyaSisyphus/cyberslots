/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useAutoUpdate, type VersionInfo } from './useAutoUpdate';

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
(globalThis as { __BUILD_AT__?: string }).__BUILD_AT__ = '2026-09-01T00:00:00.000Z';
function Harness({ onInfo }: { onInfo: (info: VersionInfo) => void }): JSX.Element {
  const info = useAutoUpdate();
  onInfo(info);
  return (
    <div>
      <span data-testid="has-update">{info.hasUpdate ? 'yes' : 'no'}</span>
      <button data-testid="check" onClick={() => void info.checkNow()}>check</button>
      <button data-testid="apply" onClick={info.applyUpdate}>apply</button>
      <button data-testid="dismiss" onClick={info.dismissUpdate}>dismiss</button>
    </div>
  );
}

describe('useAutoUpdate', () => {
  let reloadMock: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    vi.useFakeTimers();
    reloadMock = vi.fn();
    Object.defineProperty(window, 'location', {
      value: { reload: reloadMock },
      writable: true,
      configurable: true,
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    document.body.innerHTML = '';
    vi.restoreAllMocks();
  });

  it('detects update without violently triggering window.location.reload', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ buildAt: '2026-09-05T12:00:00.000Z' }),
    } as Response);

    let latestInfo!: VersionInfo;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness onInfo={(info) => { latestInfo = info; }} />);
    });

    // 触发 checkNow
    await act(async () => {
      await latestInfo.checkNow();
    });

    // 必须检测到新版本
    expect(latestInfo.hasUpdate).toBe(true);
    // 关键红线：绝对不得自动调用 reload 强刷页面
    expect(reloadMock).not.toHaveBeenCalled();

    // 用户主动调用 applyUpdate 时才触发 reload
    await act(async () => {
      latestInfo.applyUpdate();
      vi.advanceTimersByTime(100);
    });
    expect(reloadMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      root.unmount();
    });
  });

  it('allows dismissing update prompt without reload', async () => {
    vi.spyOn(globalThis, 'fetch').mockResolvedValue({
      ok: true,
      json: async () => ({ buildAt: '2026-09-05T12:00:00.000Z' }),
    } as Response);

    let latestInfo!: VersionInfo;
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(<Harness onInfo={(info) => { latestInfo = info; }} />);
    });

    await act(async () => {
      await latestInfo.checkNow();
    });
    expect(latestInfo.hasUpdate).toBe(true);

    // 用户点击稍后关闭
    await act(async () => {
      latestInfo.dismissUpdate();
    });
    expect(latestInfo.hasUpdate).toBe(false);
    expect(reloadMock).not.toHaveBeenCalled();

    await act(async () => {
      root.unmount();
    });
  });
});
