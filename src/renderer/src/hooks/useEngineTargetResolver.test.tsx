// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { useChatStore } from '../store/chatStore';
import {
  createDesktopTargetResolver,
  useEngineTargetResolver,
  type DesktopCatalogReader,
  type UseEngineTargetResolverResult,
} from './useEngineTargetResolver';

describe('createDesktopTargetResolver', () => {
  const fullReader: DesktopCatalogReader = {
    modelOptions: (engine) =>
      engine === 'codex'
        ? [
            { value: 'gpt-5', label: 'GPT-5' },
            { value: 'gpt-5-mini', label: 'GPT-5 Mini' },
            { value: 'no-think', label: 'No Think' },
          ]
        : [],
    defaultModel: (engine) => (engine === 'codex' ? 'gpt-5' : ''),
    effortOptions: (engine, id) => {
      if (engine !== 'codex') return [];
      if (id === 'gpt-5') return ['low', 'medium', 'high', 'xhigh'];
      if (id === 'gpt-5-mini') return ['low', 'medium', 'high'];
      return [];
    },
    defaultEffort: (engine, id) => (engine === 'codex' && id !== 'no-think' ? 'medium' : undefined),
    catalogKnown: (engine) => engine === 'codex',
  };

  it('prefers settings.engineDefaults, clamps effort, and clears unsupported efforts when catalog is known', () => {
    const resolve = createDesktopTargetResolver(fullReader, {
      codex: { modelId: 'gpt-5-mini', effort: 'xhigh', agentPreset: 'minimal' },
    });

    const defaulted = resolve('codex');
    expect(defaulted).toEqual({
      defaultModelId: 'gpt-5-mini',
      effectiveModelId: 'gpt-5-mini',
      efforts: ['low', 'medium', 'high'],
      defaultEffort: 'high',
      effectiveEffort: 'high',
      defaultAgentPreset: 'minimal',
      effectiveAgentPreset: 'minimal',
    });

    // Known non-reasoning model clears stale effort under strict fallback
    const cleared = resolve(
      'codex',
      { modelId: 'no-think', effort: 'high' },
      { unknownEffortPolicy: 'fallback' },
    );
    expect(cleared).toEqual({
      defaultModelId: 'gpt-5-mini',
      effectiveModelId: 'no-think',
      efforts: [],
      defaultAgentPreset: 'minimal',
      effectiveAgentPreset: 'minimal',
    });

    // Out-of-catalog ghost model preserves saved effort even when catalogKnown is true
    const ghostPreserved = resolve(
      'codex',
      { modelId: 'ghost-removed-model', effort: 'high' },
      { unknownEffortPolicy: 'clear-when-no-efforts' },
    );
    expect(ghostPreserved.effectiveEffort).toBe('high');
  });

  it('tolerates partial catalog mocks omitting catalogKnown/defaultEffort and forwards dshPresets', () => {
    const partialReader: DesktopCatalogReader = {
      modelOptions: () => [{ value: 'dsh-chat', label: 'DSH Chat' }],
      defaultModel: () => 'dsh-chat',
      effortOptions: () => ['low', 'high'],
    };
    const resolve = createDesktopTargetResolver(partialReader, {});
    const resolved = resolve(
      'dsh',
      {},
      { dshPresets: [{ id: 'standard', isDefault: true }, { id: 'minimal' }] },
    );
    expect(resolved).toEqual({
      defaultModelId: 'dsh-chat',
      effectiveModelId: 'dsh-chat',
      efforts: ['low', 'high'],
      defaultEffort: 'high',
      effectiveEffort: 'high',
      defaultAgentPreset: 'standard',
      effectiveAgentPreset: 'standard',
    });
  });
});

describe('useEngineTargetResolver reference stability', () => {
  let host: HTMLDivElement;
  let root: Root;

  afterEach(async () => {
    if (root) {
      await act(async () => root.unmount());
    }
    host?.remove();
    document.body.innerHTML = '';
    useChatStore.setState({ settings: { ...useChatStore.getState().settings, engineDefaults: {} } as never });
  });

  it('keeps resolveTarget and return object referentially stable across unrelated re-renders', async () => {
    useChatStore.setState({
      settings: { ...useChatStore.getState().settings, engineDefaults: { codex: { modelId: 'gpt-5', effort: 'low' } } } as never,
    });
    const seen: UseEngineTargetResolverResult[] = [];
    const onSeen = vi.fn((val: UseEngineTargetResolverResult) => {
      seen.push(val);
    });

    function Probe({ tick }: { tick: number }) {
      const value = useEngineTargetResolver(false);
      useEffect(() => {
        onSeen(value);
      }, [value, tick]);
      return null;
    }

    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);

    await act(async () => root.render(<Probe tick={1} />));
    await act(async () => root.render(<Probe tick={2} />));

    expect(seen.length).toBe(2);
    expect(seen[1]).toBe(seen[0]);
    expect(seen[1]!.resolveTarget).toBe(seen[0]!.resolveTarget);
    expect(seen[1]!.catalogs).toBe(seen[0]!.catalogs);
  });
});
