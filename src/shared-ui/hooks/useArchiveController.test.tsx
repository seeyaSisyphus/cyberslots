/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useArchiveController, type ArchiveSessionLike } from './useArchiveController';

type Api = ReturnType<typeof useArchiveController<ArchiveSessionLike>>;

function Harness({
  sessions,
  preserveOutsideScope,
  onReady,
}: {
  sessions: readonly ArchiveSessionLike[];
  preserveOutsideScope?: boolean;
  onReady: (api: Api) => void;
}) {
  const api = useArchiveController({ sessions, preserveOutsideScope });
  useEffect(() => {
    onReady(api);
  });
  return null;
}

describe('useArchiveController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
  });

  it('tracks cleanup matches, preview, tri-state, and scoped/global selection mutations', async () => {
    const now = Date.now();
    const sessions: ArchiveSessionLike[] = [
      { id: 'old1', updatedAt: now - 40 * 86_400_000 },
      { id: 'new1', updatedAt: now - 2 * 86_400_000 },
    ];
    let api!: Api;
    await act(async () => {
      root.render(<Harness sessions={sessions} preserveOutsideScope onReady={(a) => (api = a)} />);
    });

    expect(api.cleanupDays).toBe(30);
    expect(api.cutoff).toBeGreaterThan(0);
    expect(api.cleanupMatches.map((s) => s.id)).toEqual(['old1']);
    expect(api.matchCount).toBe(1);

    await act(async () => {
      api.setCleanupDays(60);
      api.setPreview(true);
      api.setBatchMode(true);
    });
    expect(api.preview).toBe(true);
    expect(api.batchMode).toBe(true);
    expect(api.matchCount).toBe(0);

    expect(api.triStateOf(['old1', 'new1'])).toBe('unchecked');
    await act(async () => {
      api.toggleSelectOne('old1');
    });
    expect(api.triStateOf(['old1', 'new1'])).toBe('indeterminate');
    await act(async () => {
      api.toggleSelectOne('old1');
    });
    expect(api.triStateOf(['old1', 'new1'])).toBe('unchecked');

    await act(async () => {
      api.selectMultiple(['old1', 'outside'], true);
    });
    expect(api.selectedIds.has('outside')).toBe(true);
    await act(async () => {
      api.selectMultiple(['outside'], false);
    });
    expect(api.selectedIds.has('outside')).toBe(false);

    await act(async () => {
      api.toggleSelectAll(['old1', 'new1']);
    });
    expect(api.triStateOf(['old1', 'new1'])).toBe('checked');

    await act(async () => {
      api.clearSelection();
    });
    expect(api.selectedIds.size).toBe(0);

    await act(async () => {
      api.toggleSelectOne('old1');
      api.exitBatchMode();
    });
    expect(api.batchMode).toBe(false);
    expect(api.selectedIds.size).toBe(0);
  });
});
