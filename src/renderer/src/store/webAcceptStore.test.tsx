// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import WebAcceptCompareDialog from '../components/WebAcceptCompareDialog';
import { useWebAcceptStore } from './webAcceptStore';

let container: HTMLDivElement;
let root: Root;

const flush = async (): Promise<void> => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });
};

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
  useWebAcceptStore.setState({ batches: {}, compare: null });
  vi.restoreAllMocks();
});

describe('webAcceptStore & WebAcceptCompareDialog 像素级复验', () => {
  it('openCompare 携带 baselineDataUrl 调用 webRecapture 并保存 diff 结果，支持开关热力图', async () => {
    const webRecapture = vi.fn().mockResolvedValue({
      ok: true,
      dataUrl: 'data:image/png;base64,CUR',
      diffStatus: 'different',
      diffRatio: 0.125,
      diffPixels: 10,
      totalPixels: 80,
      diffDataUrl: 'data:image/png;base64,DIFF',
    });
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      webRecapture,
      attachmentDataUrl: vi.fn().mockResolvedValue('data:image/png;base64,DISK'),
      sessionChangesList: vi.fn().mockResolvedValue([]),
    };

    useWebAcceptStore.setState({
      batches: {
        s1: [
          {
            id: 'b1',
            sessionId: 's1',
            createdAt: 1,
            kind: 'annotations',
            url: 'https://example.com',
            title: 'Home',
            ownership: 'local',
            pending: true,
            items: [
              {
                id: 'i1',
                selector: '#hero-btn',
                region: false,
                box: { x: 10, y: 20, width: 100, height: 40 },
                instruction: 'Change color',
                thumbDataUrl: 'data:image/png;base64,BASE',
              },
            ],
          },
        ],
      },
      compare: null,
    });

    await act(async () => {
      root.render(<WebAcceptCompareDialog />);
    });

    await act(async () => {
      useWebAcceptStore.getState().openCompare('s1', 'b1', 'i1');
    });
    await flush();

    expect(webRecapture).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 's1',
        selector: '#hero-btn',
        baselineDataUrl: 'data:image/png;base64,BASE',
      }),
    );

    const compare = useWebAcceptStore.getState().compare;
    expect(compare?.phase).toBe('ok');
    expect(compare?.diffStatus).toBe('different');
    expect(compare?.diffPixels).toBe(10);
    expect(compare?.diffDataUrl).toBe('data:image/png;base64,DIFF');

    const badge = document.body.querySelector('[data-accept-diff-badge]');
    expect(badge?.textContent).toContain('12.5%');
    expect(badge?.textContent).toContain('10 px');
    expect(document.body.querySelectorAll('img')).toHaveLength(3);

    const toggleBtn = [...document.body.querySelectorAll('button')].find((b) =>
      b.textContent?.includes('隐藏热力图') || b.textContent?.includes('Hide diff heatmap'),
    );
    expect(toggleBtn).toBeDefined();
    await act(async () => {
      toggleBtn!.click();
    });
    expect(document.body.querySelectorAll('img')).toHaveLength(2);
  });
});
