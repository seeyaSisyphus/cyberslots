// @vitest-environment jsdom
/**
 * Composer · Pi 冷目录键盘回归（Ctrl+M / Ctrl+E）。
 *
 * 回归点：快捷键必须与 ModelPicker 共用同一目录 fallback（R2 P2），不能复制
 * 第二份 piModels 解析；Ctrl+E 必须把 piModels 传给 resolveEffectiveEffort。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore, type SessionUiState } from '../store/chatStore';
import { resetPiCatalogLoaderForTest } from '../store/piCatalogLoader';
import Composer from './Composer';

const SID = 's-pi-keyboard';

const PI_MODELS = [
  {
    slug: 'anthropic/faux-a',
    provider: 'anthropic',
    modelID: 'faux-a',
    displayName: 'Faux A',
    efforts: ['off', 'high', 'max'],
    defaultEffort: 'max',
  },
  {
    slug: 'anthropic/faux-b',
    provider: 'anthropic',
    modelID: 'faux-b',
    displayName: 'Faux B',
    efforts: ['off', 'high', 'max'],
    defaultEffort: 'max',
  },
];

const meta = (): SessionMeta => ({
  id: SID,
  engine: 'pi',
  title: 't',
  cwd: '',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  status: 'idle',
  createdAt: 0,
  updatedAt: 0,
  pinned: false,
});

const emptyUi = (): SessionUiState => ({
  messages: [],
  models: { current: '', available: [] },
  modes: { current: 'default', available: [], planMode: false },
  commands: [],
});

let container: HTMLDivElement;
let root: Root;

function press(key: 'm' | 'e'): void {
  act(() => {
    window.dispatchEvent(new KeyboardEvent('keydown', { key, ctrlKey: true, bubbles: true }));
  });
}

beforeEach(async () => {
  window.matchMedia = ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as never;
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(
    { piCatalogGet: vi.fn(async () => ({ models: [] })), sessionChangesList: vi.fn(async () => []) },
    {
      get: (target, key) =>
        key in target
          ? (target as Record<PropertyKey, unknown>)[key]
          : () => Promise.resolve(undefined),
    },
  );
  useChatStore.setState({
    sessions: [meta()],
    activeSessionId: SID,
    ui: { [SID]: emptyUi() },
    settings: {
      language: 'zh',
      browserUse: { enabled: false },
      computerUse: false,
      sendKey: 'enter',
      engineOrder: ['pi'],
    } as never,
    drafts: { [SID]: '' },
    draftAttachments: {},
    draftSegments: {},
    selections: {},
    goals: {},
    composerDrafts: {},
    pendingComposerFiles: {},
    codexCatalog: [],
    kimiModels: [],
    claudeModelLabels: {},
    ompCatalog: null,
    opencodeCatalog: null,
    dshCatalog: null,
    piModels: PI_MODELS as never,
    efforts: {},
    sending: {},
    cancelling: {},
    dispatching: {},
    undoing: {},
    queues: {},
    planDismissed: {},
    dismissedChanges: {},
    changesRefreshTick: {},
  } as never);
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  await act(async () => {
    root.render(<Composer key={SID} sessionId={SID} />);
  });
  await act(async () => {
    await Promise.resolve();
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.body.innerHTML = '';
  resetPiCatalogLoaderForTest();
  useChatStore.setState({ sessions: [], ui: {}, efforts: {}, piModels: [], activeSessionId: null });
  vi.restoreAllMocks();
});

describe('Composer · Pi 冷目录键盘', () => {
  it('★ Ctrl+M 在两个 piModels 间循环（空 runtime + modelId 空）', () => {
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('');
    press('m');
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('anthropic/faux-a');
    press('m');
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('anthropic/faux-b');
    press('m');
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('anthropic/faux-a');
  });

  it('★ 冷目录首次直接 Ctrl+E（不先按 M）：目录默认 max → off', () => {
    expect(useChatStore.getState().efforts[SID]).toBeUndefined();
    press('e');
    expect(useChatStore.getState().efforts[SID]).toBe('off');
  });

  it('★ Ctrl+E 用同一份 piModels 解析档位：默认 max → off', () => {
    press('m');
    expect(useChatStore.getState().ui[SID]!.models.current).toBe('anthropic/faux-a');
    // 默认档 = 目录声明的 max；Ctrl+E 正向循环回卷到 off。
    press('e');
    expect(useChatStore.getState().efforts[SID]).toBe('off');
  });
});
