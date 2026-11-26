// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';
import MessageItem from './MessageItem';
import { MdRender } from './MdRender';
import QuestionPin from './QuestionPin';
import {
  UserAttachments,
  attachmentDataUrlCacheStatsForTest,
  clearAttachmentDataUrlCacheForTest,
} from './UserAttachments';
import { useChatStore } from '../store/chatStore';

describe('streaming rendering performance invariants', () => {
  let host: HTMLDivElement;
  let root: Root;
  let origCyberslots: unknown;

  beforeEach(() => {
    origCyberslots = (window as unknown as { cyberslots?: unknown }).cyberslots;
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
    clearAttachmentDataUrlCacheForTest();
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 20, htmlPreviewEnabled: true },
      ui: {},
      computer: {},
    } as never);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    host.remove();
    clearAttachmentDataUrlCacheForTest();
    (window as unknown as { cyberslots?: unknown }).cyberslots = origCyberslots;
    vi.useRealTimers();
  });

  it('MessageItem preserves inline code & link DOM nodes across streaming text updates (no 60Hz unmount/remount)', async () => {
    const base: Extract<UnifiedMessage, { kind: 'text' }> = {
      id: 'm-stream',
      kind: 'text',
      turnId: 1,
      text: 'Inspect `alpha` and [doc](https://example.com) first.',
      streaming: true,
      createdAt: 1000,
    };
    await act(async () => {
      root.render(<MessageItem msg={base} sessionId="s-perf" />);
    });
    const codeBefore = host.querySelector('code');
    const linkBefore = host.querySelector('a');
    expect(codeBefore).not.toBeNull();
    expect(linkBefore).not.toBeNull();

    // Streaming finalization (or subsequent throttled tick) must keep the exact DOM nodes mounted.
    const next: Extract<UnifiedMessage, { kind: 'text' }> = {
      ...base,
      text: `${base.text}\n\nMore text appended.`,
      streaming: false,
    };
    await act(async () => {
      root.render(<MessageItem msg={next} sessionId="s-perf" />);
    });
    expect(host.querySelector('code')).toBe(codeBefore);
    expect(host.querySelector('a')).toBe(linkBefore);
  });

  it('MdRender skips ReactMarkdown reparses inside 64ms window, flushes trailing frame, avoids double parse on static/finish, and avoids stale flash on false->true', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-26T00:00:00.000Z'));

    let pRenders = 0;
    const pComp = ({ children }: { children?: React.ReactNode }) => {
      pRenders += 1;
      return <p>{children}</p>;
    };

    // 1) Mount with streaming=true: 1 parse.
    await act(async () => {
      root.render(<MdRender text="chunk-0" streaming p={pComp} />);
    });
    expect(host.textContent).toContain('chunk-0');
    expect(pRenders).toBe(1);

    // 2) Rapid 16ms bursts inside 64ms window: ReactMarkdown MUST NOT re-invoke pComp!
    await act(async () => {
      vi.advanceTimersByTime(16);
      root.render(<MdRender text="chunk-0 chunk-1" streaming p={pComp} />);
    });
    await act(async () => {
      vi.advanceTimersByTime(16);
      root.render(<MdRender text="chunk-0 chunk-1 chunk-2" streaming p={pComp} />);
    });
    expect(host.textContent).not.toContain('chunk-1');
    expect(pRenders).toBe(1);

    // 3) Trailing timer fires at 64ms: 1 parse with latest text.
    await act(async () => {
      vi.advanceTimersByTime(40);
    });
    expect(host.textContent).toContain('chunk-2');
    expect(pRenders).toBe(2);

    // 4) Finalizing streaming=false flushes synchronously in 1 parse (no double parse).
    await act(async () => {
      root.render(<MdRender text="chunk-0 chunk-1 chunk-2 final" streaming={false} p={pComp} />);
    });
    expect(host.textContent).toContain('final');
    expect(pRenders).toBe(3);

    // 5) Static update (streaming=false -> false): exactly 1 parse (no useEffect double render).
    await act(async () => {
      root.render(<MdRender text="static-next" streaming={false} p={pComp} />);
    });
    expect(host.textContent).toContain('static-next');
    expect(pRenders).toBe(4);

    // 6) Reuse instance with streaming=false -> true + new text: renders new text immediately without flashing stale text.
    await act(async () => {
      root.render(<MdRender text="fresh-stream" streaming p={pComp} />);
    });
    expect(host.textContent).toContain('fresh-stream');
    expect(host.textContent).not.toContain('static-next');
  });

  it('QuestionPin does not rescan DOM on assistant streaming text deltas', async () => {
    vi.useFakeTimers();
    const scroller = document.createElement('div');
    const content = document.createElement('div');
    const userNode = document.createElement('div');
    userNode.setAttribute('data-msg-id', 'u-1');
    Object.defineProperty(userNode, 'offsetTop', { value: 10, configurable: true });
    Object.defineProperty(userNode, 'offsetHeight', { value: 40, configurable: true });
    content.appendChild(userNode);
    scroller.appendChild(content);
    scroller.scrollTop = 100;
    document.body.appendChild(scroller);
    const querySpy = vi.spyOn(scroller, 'querySelector');

    try {
      const userMsg: UnifiedMessage = {
        id: 'u-1',
        kind: 'user',
        turnId: 1,
        text: 'User question',
        createdAt: 1,
      };
      useChatStore.setState({
        ui: {
          's-pin': {
            messages: [
              userMsg,
              { id: 'a-1', kind: 'text', role: 'assistant', turnId: 1, text: 'A', streaming: true, createdAt: 2 },
            ],
          },
        },
      } as never);

      await act(async () => {
        root.render(<QuestionPin sessionId="s-pin" scrollRef={{ current: scroller }} />);
      });
      await act(async () => {
        vi.advanceTimersByTime(100);
      });
      const callsAfterMount = querySpy.mock.calls.length;

      // Push 10 assistant streaming deltas: QuestionPin must not re-run synchronous DOM queries.
      for (let i = 0; i < 10; i += 1) {
        await act(async () => {
          useChatStore.setState({
            ui: {
              's-pin': {
                messages: [
                  userMsg,
                  {
                    id: 'a-1',
                    kind: 'text',
                    role: 'assistant',
                    turnId: 1,
                    text: 'A'.repeat(i + 2),
                    streaming: true,
                    createdAt: 2,
                  },
                ],
              },
            },
          } as never);
        });
      }
      expect(querySpy.mock.calls.length).toBe(callsAfterMount);
    } finally {
      querySpy.mockRestore();
      scroller.remove();
    }
  });

  it('UserAttachments bounds data URL LRU cache to 64 entries', async () => {
    const paths = Array.from({ length: 70 }, (_, i) => `/tmp/shot-${i}.png`);
    (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
      attachmentDataUrl: vi.fn(async (p: string) => `data:image/png;base64,${p}`),
      openIn: vi.fn(),
    };

    await act(async () => {
      root.render(<UserAttachments attachments={paths} />);
      await Promise.resolve();
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(attachmentDataUrlCacheStatsForTest().entries).toBeLessThanOrEqual(64);
  });
});
