/**
 * @vitest-environment jsdom
 */
import { act, useEffect } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { useSignatureIdSet } from './useSignatureIdSet';

function Harness({
  sigs,
  onReady,
}: {
  sigs: readonly (string | null | undefined)[];
  onReady: (ids: ReadonlySet<string>) => void;
}) {
  const ids = useSignatureIdSet(...sigs);
  useEffect(() => {
    onReady(ids);
  });
  return null;
}

describe('useSignatureIdSet', () => {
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

  it('parses, deduplicates, ignores empties, and preserves identity when signatures do not change', async () => {
    let latest!: ReadonlySet<string>;
    await act(async () => {
      root.render(<Harness sigs={[undefined, null, '']} onReady={(s) => (latest = s)} />);
    });
    expect(latest.size).toBe(0);
    const emptyRef = latest;

    await act(async () => {
      root.render(<Harness sigs={['', undefined]} onReady={(s) => (latest = s)} />);
    });
    expect(latest).toBe(emptyRef);

    await act(async () => {
      root.render(<Harness sigs={['a,,b', 'b,c']} onReady={(s) => (latest = s)} />);
    });
    expect([...latest]).toEqual(['a', 'b', 'c']);
    const populatedRef = latest;

    await act(async () => {
      root.render(<Harness sigs={['a,,b', 'b,c']} onReady={(s) => (latest = s)} />);
    });
    expect(latest).toBe(populatedRef);
  });
});
