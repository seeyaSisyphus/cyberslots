/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore } from '../../store/remoteStore';
import { selectCronRunsState, selectCronTasksState } from './InterruptedCronCard';

let root: Root | undefined;
let container: HTMLDivElement | undefined;

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container?.remove();
  container = undefined;
  useRemoteStore.setState({ cronRuns: [], crons: [] });
});

describe('InterruptedCronCard selector stability', () => {
  it('does not rerender on unrelated updates but does rerender when cron data changes', async () => {
    useRemoteStore.setState({ cronRuns: undefined as never, crons: undefined as never, deviceName: 'before' });
    let renders = 0;
    function Probe(): JSX.Element {
      const runs = useRemoteStore(selectCronRunsState);
      const crons = useRemoteStore(selectCronTasksState);
      renders += 1;
      return <span>{runs.length + crons.length}</span>;
    }
    container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root!.render(<Probe />));
    expect(renders).toBe(1);

    await act(async () => useRemoteStore.setState({ deviceName: 'after' }));
    expect(renders).toBe(1);
    await act(async () => useRemoteStore.setState({ cronRuns: [{}] as never, crons: [{}] as never }));
    expect(renders).toBe(2);
  });
});
