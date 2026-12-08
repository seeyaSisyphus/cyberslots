/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from '../store/remoteStore';
import { selectArchivedSessions } from './ArchivePage';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  useRemoteStore.setState({ archivedSessions: [] });
});

describe('ArchivePage selector stability', () => {
  it('uses a stable fallback and only rerenders for relevant changes', async () => {
    useRemoteStore.setState({ archivedSessions: undefined as never, deviceName: 'before' });
    let renders = 0;
    function Probe(): JSX.Element {
      const sessions = useRemoteStore(selectArchivedSessions);
      renders += 1;
      return <span>{sessions.length}</span>;
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    expect(renders).toBe(1);

    await act(async () => useRemoteStore.setState({ deviceName: 'after' }));
    expect(renders).toBe(1);
    await act(async () => useRemoteStore.setState({ archivedSessions: [{}] as never }));
    expect(renders).toBe(2);
  });
});
