// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { contextWindowForModel, syncUsageContextWindow, useChatStore } from './chatStore';

const snap = {
  codexCatalog: [
    { slug: 'deepseek-v4-flash', displayName: 'DeepSeek V4 Flash', contextWindow: 128_000 },
    { slug: 'deepseek-v4', displayName: 'DeepSeek V4', contextWindow: 1_000_000 },
  ],
  kimiModels: [{ alias: 'kimi-k3', model: 'kimi-k3', maxContextSize: 256_000 }],
  opencodeCatalog: {
    models: [
      {
        slug: 'openai/gpt-5',
        providerID: 'openai',
        providerName: 'OpenAI',
        modelID: 'gpt-5',
        contextWindow: 400_000,
      },
    ],
    defaults: {},
  },
  ompCatalog: {
    models: [
      { slug: 'deepseek/deepseek-v4', provider: 'deepseek', modelID: 'deepseek-v4', contextWindow: 1_000_000 },
    ],
  },
  dshCatalog: {
    models: [
      { slug: 'deepseek/deepseek-chat', provider: 'deepseek', model: 'deepseek-chat', contextWindow: 128_000 },
    ],
  },
};

describe('contextWindowForModel', () => {
  it('resolves the codex catalog context window', () => {
    expect(contextWindowForModel(snap, 'codex', 'deepseek-v4-flash')).toBe(128_000);
    expect(contextWindowForModel(snap, 'codex', 'deepseek-v4')).toBe(1_000_000);
  });

  it('resolves the kimi config max context size', () => {
    expect(contextWindowForModel(snap, 'kimi', 'kimi-k3')).toBe(256_000);
  });

  it('resolves the omp catalog context window', () => {
    expect(contextWindowForModel(snap, 'omp', 'deepseek/deepseek-v4')).toBe(1_000_000);
  });

  it('resolves the opencode catalog context window', () => {
    expect(contextWindowForModel(snap, 'opencode', 'openai/gpt-5')).toBe(400_000);
  });

  it('resolves the dsh catalog context window', () => {
    expect(contextWindowForModel(snap, 'dsh', 'deepseek/deepseek-chat')).toBe(128_000);
    expect(contextWindowForModel(snap, 'dsh', 'deepseek/nope')).toBeUndefined();
  });

  it('returns undefined for unknown models / engines without catalog info', () => {
    expect(contextWindowForModel(snap, 'codex', 'nope')).toBeUndefined();
    expect(contextWindowForModel(snap, 'claude', 'claude-sonnet-4-6')).toBeUndefined();
    expect(contextWindowForModel(snap, 'antigravity', 'gemini-3.1-pro-high')).toBeUndefined();
    expect(contextWindowForModel(snap, undefined, 'deepseek-v4')).toBeUndefined();
    expect(contextWindowForModel(snap, 'codex', '')).toBeUndefined();
  });

  it('returns undefined when the matched catalog entry has no window declared', () => {
    expect(
      contextWindowForModel(
        { ...snap, codexCatalog: [{ slug: 'no-window', displayName: 'No window' }] },
        'codex',
        'no-window',
      ),
    ).toBeUndefined();
  });
});

const SID = 's1';

beforeEach(() => {
  // announceSystem → schedulePersist 会访问 IPC 桥；stub 掉避免 hydrate/persist 崩测试。
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionMessagesSave: async () => undefined,
  };
});

const meta = (engine: 'codex' | 'kimi', modelId: string): SessionMeta => ({
  id: SID,
  engine,
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId,
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

function seedCodex(usage: { used: number; size: number }, current: string) {
  useChatStore.setState({
    sessions: [meta('codex', current)],
    ui: {
      [SID]: {
        messages: [],
        models: { current, available: [current] },
        modes: { current: 'default', available: ['default'], planMode: false },
        commands: [],
        usage,
      },
    },
    codexCatalog: [
      { slug: 'short', contextWindow: 128_000 },
      { slug: 'long', contextWindow: 1_000_000 },
    ],
  });
}

describe('syncUsageContextWindow', () => {
  it('shrinks size on long-to-short switch and warns when used exceeds the new window', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');

    const ui = useChatStore.getState().ui[SID];
    expect(ui?.usage?.size).toBe(128_000);
    expect(ui?.usage?.used).toBe(200_000);
    const system = ui?.messages.filter((m) => m.kind === 'system');
    expect(system).toHaveLength(1);
    expect(system![0]!.text).toContain('已超过新模型窗口');
  });

  it('grows size on short-to-long switch without warning when used fits', () => {
    seedCodex({ used: 80_000, size: 128_000 }, 'short');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'long');

    const ui = useChatStore.getState().ui[SID];
    expect(ui?.usage?.size).toBe(1_000_000);
    expect(ui?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });

  it('does not duplicate the warning when invoked twice (idempotent after size sync)', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');
    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');

    expect(useChatStore.getState().ui[SID]?.messages.filter((m) => m.kind === 'system')).toHaveLength(1);
  });

  it('skips the warning when notify is disabled (auto-fallback path)', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'short', { notify: false });

    const ui = useChatStore.getState().ui[SID];
    expect(ui?.usage?.size).toBe(128_000);
    expect(ui?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });

  it('keeps the size untouched when the catalog has no window for the target model', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'unknown');

    expect(useChatStore.getState().ui[SID]?.usage?.size).toBe(1_000_000);
    expect(useChatStore.getState().ui[SID]?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });
});
