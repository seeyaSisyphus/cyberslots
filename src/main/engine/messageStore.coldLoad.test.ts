import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));
vi.mock('../log/logger', () => ({
  log: { debug: vi.fn(), info: vi.fn(), warn, error: vi.fn() },
}));

import { MessageStore } from './messageStore';

const roots: string[] = [];
afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  warn.mockReset();
});

function largeMessage(): UnifiedMessage {
  return {
    id: 'm-large',
    kind: 'text',
    turnId: 1,
    createdAt: 1,
    text: 'x'.repeat(4 * 1024 * 1024 + 32),
  } as UnifiedMessage;
}

describe('MessageStore cold-load telemetry', () => {
  it('counts a real cold load once and warns on bytes without logging content', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-message-cold-'));
    roots.push(root);
    const first = new MessageStore(() => root);
    first.replaceAll('s1', [largeMessage()]);
    await first.snapshot('s1', { awaitFresh: true });

    const cold = new MessageStore(() => root);
    const loaded = await cold.getAsync('s1');
    await cold.getAsync('s1');
    expect(loaded).toHaveLength(1);
    expect(cold.coldLoadStats().coldLoads).toBe(1);
    expect(cold.coldLoadStats().totalBytes).toBeGreaterThan(4 * 1024 * 1024);
    expect(warn).toHaveBeenCalledWith('perf.store', 'cold load slow', expect.objectContaining({
      sessionId: 's1',
      bytes: expect.any(Number),
      sidecarOffloaded: false,
    }));
    expect(JSON.stringify(warn.mock.calls)).not.toContain('xxxxxxxxxx');
    const data = warn.mock.calls[0]?.[2] as Record<string, unknown>;
    expect(Object.keys(data).sort()).toEqual(['asyncOnly', 'bytes', 'ms', 'sessionId', 'sidecarOffloaded'].sort());
  });

  it('uses the same single-flight accounting for desktop hydration', async () => {
    const root = mkdtempSync(join(tmpdir(), 'cs-message-cold-desktop-'));
    roots.push(root);
    const first = new MessageStore(() => root);
    first.replaceAll('s1', [largeMessage()]);
    await first.snapshot('s1', { awaitFresh: true });

    const cold = new MessageStore(() => root);
    await Promise.all([cold.getForDesktopAsync('s1'), cold.getForDesktopAsync('s1')]);
    expect(cold.coldLoadStats().coldLoads).toBe(1);
  });
});
