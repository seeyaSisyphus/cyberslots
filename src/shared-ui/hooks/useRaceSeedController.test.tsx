/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SeedSourceMessage } from '@shared/raceSeed';
import { useRaceSeedController } from './useRaceSeedController';

type Api = ReturnType<typeof useRaceSeedController>;

function Harness(props: Parameters<typeof useRaceSeedController>[0] & { onReady: (a: Api) => void }) {
  const api = useRaceSeedController(props);
  useEffect(() => { props.onReady(api); });
  return null;
}

const msg = (id: string, text: string, withReply = true): SeedSourceMessage[] => [
  { id: `${id}-u`, kind: 'user', text },
  ...(withReply ? [{ id: `${id}-a`, kind: 'text' as const, text: 'assistant answer' }] : []),
];

describe('useRaceSeedController', () => {
  let host: HTMLElement;
  let root: Root;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    await act(async () => { root.unmount(); });
    host.remove();
  });

  it('manages open reset, incremental merge, edits, toggles, and conversation fallback', async () => {
    let api!: Api;
    const render = (open: boolean, sourceMessages: SeedSourceMessage[], prompt = '') =>
      act(async () => {
        root.render(
          <Harness
            open={open}
            sourceMessages={sourceMessages}
            lang="zh"
            prompt={prompt}
            onReady={(a) => (api = a)}
          />,
        );
      });

    await render(false, msg('1', 'Build feature A'));
    await render(true, msg('1', 'Build feature A'));
    expect(api.withContext).toBe(true);
    expect(api.seedMode).toBe('user-only');
    expect(api.seedItems).toHaveLength(1);
    const id1 = api.seedItems[0]!.id;

    // Toggle / edit / switch to conversation mode
    await act(async () => {
      api.onEditSeedItem(id1, 'Edited feature A');
      api.onToggleSeedItem(id1);
      api.onToggleSeedAssistant(id1);
      api.setSeedMode('conversation');
    });
    expect(api.seedMode).toBe('conversation');

    // Incremental merge keeps edited item while adding second item
    await render(true, [...msg('1', 'Build feature A'), ...msg('2', 'Build feature B')]);
    expect(api.seedItems).toHaveLength(2);
    expect(api.seedItems[0]!.text).toBe('Edited feature A');

    // Prompt change reclassifies untouched entries & toggleAll touches all
    await render(true, [...msg('1', 'Build feature A'), ...msg('2', 'Build feature B')], 'Build feature B');
    await act(async () => {
      api.onToggleAllSeedItems(false);
    });
    expect(api.seedItems.every((x) => !x.checked)).toBe(true);

    // Losing assistant output reverts mode from 'conversation' back to 'user-only'
    await render(true, msg('3', 'User only', false));
    expect(api.seedMode).toBe('user-only');

    // Closing resets seedOpened for next open
    await render(false, []);
  });
});
