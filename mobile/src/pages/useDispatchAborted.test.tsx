// @vitest-environment jsdom

import { act, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { RemoteMessage } from '../rpc/protocol';
import { normalizeDispatchAborted, useDispatchAbortedEffect, type DispatchAbortedNotice } from '../store/dispatchAborted';

const user = (id: string): RemoteMessage => ({ kind: 'user', id, turnId: -1, text: id, createdAt: 1 });

interface Snapshot {
  pending: RemoteMessage[];
  previews: Record<string, string[]>;
}

function Hook({ notice, onState }: { notice?: DispatchAbortedNotice; onState: (state: Snapshot) => void }) {
  const [pending, setPending] = useState<RemoteMessage[]>([user('m1'), user('m2')]);
  const [previews, setPreviews] = useState<Record<string, string[]>>({ m1: ['blob:one'], m2: ['blob:two'] });
  useDispatchAbortedEffect(notice, setPending, setPreviews);
  onState({ pending, previews });
  return null;
}

describe('手机端投递中止的 pending 收敛', () => {
  let host: HTMLDivElement | undefined;
  let root: Root | undefined;

  beforeEach(() => {
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(async () => {
    if (root) await act(async () => root?.unmount());
    host?.remove();
    host = undefined;
    root = undefined;
  });

  it('按 messageId 清 pending 与图片预览，保留其他消息', async () => {
    let state!: Snapshot;
    const onState = (next: Snapshot): void => {
      state = next;
    };
    await act(async () => root?.render(<Hook onState={onState} />));
    expect(state.pending.map((message) => message.id)).toEqual(['m1', 'm2']);

    await act(async () => root?.render(
      <Hook notice={normalizeDispatchAborted({ messageId: 'm1', origin: 'user' })} onState={onState} />,
    ));

    expect(state.pending).toEqual([user('m2')]);
    expect(state.previews).toEqual({ m2: ['blob:two'] });
  });
});
