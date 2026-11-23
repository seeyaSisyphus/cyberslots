// @vitest-environment jsdom
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { MAX_XAGENT_DISPATCH_TARGETS, type XAgentDispatchSpec } from '@shared/xagentDispatch';
import { useXAgentDraftController } from './useXAgentDraftController';

type Api = ReturnType<typeof useXAgentDraftController>;

function Harness({
  spec,
  onChange,
  onReady,
  friendly = false,
}: {
  spec?: XAgentDispatchSpec;
  onChange: (next?: XAgentDispatchSpec) => void;
  onReady: (api: Api) => void;
  friendly?: boolean;
}): null {
  const api = useXAgentDraftController({
    spec,
    onChange,
    engineLabel: (engine) => engine.toUpperCase(),
    ...(friendly ? {
      modelLabel: (target) => target.modelId ? `Friendly ${target.modelId}` : undefined,
      effortLabel: (effort) => effort.toUpperCase(),
    } : {}),
  });
  useEffect(() => {
    onReady(api);
  });
  return null;
}

describe('useXAgentDraftController', () => {
  let host: HTMLDivElement;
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

  async function renderControlled(initial?: XAgentDispatchSpec, friendly = false) {
    let current = initial;
    let api!: Api;
    const render = async (): Promise<void> => {
      await act(async () => {
        root.render(
          <Harness
            spec={current}
            friendly={friendly}
            onChange={(next) => {
              current = next;
            }}
            onReady={(a) => {
              api = a;
            }}
          />,
        );
      });
    };
    await render();
    const apply = async (fn: () => void): Promise<void> => {
      await act(async () => {
        fn();
      });
      await render();
    };
    return { getApi: () => api, getCurrent: () => current, apply };
  }

  it('requires a concrete engine and cleans legacy automatic targets', async () => {
    const { getApi, getCurrent, apply } = await renderControlled({ targets: [{}] } as unknown as XAgentDispatchSpec);
    expect(getApi().active).toBe(false);
    expect(getApi().chips).toEqual([]);
    expect(getApi().canAdd).toBe(true);

    await apply(() => getApi().toggleEngine('claude'));
    expect(getCurrent()).toEqual({ version: 1, targets: [{ engine: 'claude' }] });
    expect(getApi().chips).toEqual([{ key: 'claude', engine: 'claude', label: 'CLAUDE' }]);

    await apply(() => getApi().toggleEngine('claude'));
    expect(getCurrent()).toBeUndefined();
    expect(getApi().active).toBe(false);
  });

  it('adds concrete targets, updates overrides, and caps at MAX_XAGENT_DISPATCH_TARGETS', async () => {
    const { getApi, getCurrent, apply } = await renderControlled(undefined, true);
    await apply(() => getApi().toggleEngine('claude'));
    await apply(() => getApi().updateTarget('claude', { modelId: 'sonnet', effort: 'max', agentPreset: 'minimal' }));
    expect(getCurrent()).toEqual({
      version: 1,
      targets: [{ engine: 'claude', modelId: 'sonnet', effort: 'max' }],
    });
    expect(getApi().chips[0]).toMatchObject({
      key: 'claude',
      engine: 'claude',
      label: 'CLAUDE',
      override: 'Friendly sonnet · MAX',
    });

    await apply(() => getApi().toggleEngine('dsh'));
    await apply(() => getApi().updateTarget('dsh', { agentPreset: 'minimal' }));
    expect(getCurrent()?.targets[1]).toEqual({ engine: 'dsh', agentPreset: 'minimal' });

    for (const extra of ['codex', 'omp', 'antigravity', 'pi', 'opencode'] as const) {
      await apply(() => getApi().toggleEngine(extra));
    }
    expect(getCurrent()?.targets).toHaveLength(MAX_XAGENT_DISPATCH_TARGETS);
    expect(getApi().canAdd).toBe(false);

    await apply(() => getApi().removeTarget('claude'));
    expect(getCurrent()?.targets.some((target) => target.engine === 'claude')).toBe(false);
    await apply(() => getApi().clear());
    expect(getCurrent()).toBeUndefined();
  });

  it('ignores adding an engine when toggling off removes the last target', async () => {
    const onChange = vi.fn();
    let api!: Api;
    await act(async () => {
      root.render(
        <Harness
          spec={{ version: 1, targets: [{ engine: 'codex' }] }}
          onChange={onChange}
          onReady={(next) => {
            api = next;
          }}
        />,
      );
    });
    await act(async () => {
      api.toggleEngine('codex');
    });
    expect(onChange).toHaveBeenCalledWith(undefined);
  });
});
