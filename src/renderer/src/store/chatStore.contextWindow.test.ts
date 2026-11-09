// @vitest-environment jsdom
// 需要 jsdom：chatStore 的依赖链（logger.ts 等）模块级访问 window。

import { beforeEach, describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';

import { useChatStore } from './chatStore';
import { contextWindowForModel, syncUsageContextWindow } from './modelContextWindow';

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
    presets: [],
  },
  piModels: [
    { slug: 'anthropic/claude-sonnet-4', provider: 'anthropic', modelID: 'claude-sonnet-4', contextWindow: 200_000, efforts: ['off', 'high', 'max'], defaultEffort: 'max' },
  ],
  antigravityModels: [
    { slug: 'gemini-3.8-flash-low', displayName: 'Gemini 3.8 Flash (Low)', efforts: ['low', 'medium', 'high'] },
  ],
  qoderModels: [
    { slug: 'auto', displayName: 'Auto (default)', efforts: [] },
  ],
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

  it('resolves the pi catalog context window (and never falls back to codex)', () => {
    expect(contextWindowForModel(snap, 'pi', 'anthropic/claude-sonnet-4')).toBe(200_000);
    expect(contextWindowForModel(snap, 'pi', 'anthropic/nope')).toBeUndefined();
  });

  it('qoder defaults to the ACP 1M window (never falls back to codex)', () => {
    expect(contextWindowForModel(snap, 'qoder', 'auto')).toBe(1_000_000);
  });

  it('returns undefined for unknown models / engines without catalog info', () => {
    expect(contextWindowForModel(snap, 'codex', 'nope')).toBeUndefined();
    expect(contextWindowForModel(snap, 'claude', 'claude-sonnet-4-6')).toBeUndefined();
    expect(contextWindowForModel(snap, undefined, 'deepseek-v4')).toBeUndefined();
    expect(contextWindowForModel(snap, 'codex', '')).toBeUndefined();
    expect(contextWindowForModel({ ...snap, codexCatalog: [{ slug: 'sonnet', contextWindow: 123_000 }] }, 'claude', 'sonnet')).toBeUndefined();
    expect(contextWindowForModel(snap, 'retired-engine' as never, 'deepseek-v4')).toBeUndefined();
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
  // IPC 桥最小桩（announceSystem 走 sessionAppendNote；本文件用例不触达，仅防缺桥崩测试）。
  (window as unknown as { cyberslots?: Record<string, unknown> }).cyberslots = {
    sessionMessagesGet: async () => [],
    sessionAppendNote: async () => undefined,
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
  it('shrinks size on long-to-short switch (超窗警告已由主进程公告接管，渲染层不再插本地提示)', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');

    const ui = useChatStore.getState().ui[SID];
    expect(ui?.usage?.size).toBe(128_000);
    expect(ui?.usage?.used).toBe(200_000);
    expect(ui?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });

  it('grows size on short-to-long switch', () => {
    seedCodex({ used: 80_000, size: 128_000 }, 'short');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'long');

    const ui = useChatStore.getState().ui[SID];
    expect(ui?.usage?.size).toBe(1_000_000);
    expect(ui?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });

  it('is idempotent when invoked twice (size already synced)', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');
    syncUsageContextWindow(useChatStore.getState, set, SID, 'short');

    expect(useChatStore.getState().ui[SID]?.usage?.size).toBe(128_000);
  });

  it('keeps the size untouched when the catalog has no window for the target model', () => {
    seedCodex({ used: 200_000, size: 1_000_000 }, 'long');
    const set: Parameters<typeof syncUsageContextWindow>[1] = (fn) => useChatStore.setState(fn);

    syncUsageContextWindow(useChatStore.getState, set, SID, 'unknown');

    expect(useChatStore.getState().ui[SID]?.usage?.size).toBe(1_000_000);
    expect(useChatStore.getState().ui[SID]?.messages.filter((m) => m.kind === 'system')).toHaveLength(0);
  });
});
