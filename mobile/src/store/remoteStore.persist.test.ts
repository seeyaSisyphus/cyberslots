/**
 * @vitest-environment jsdom
 *
 * remoteStore persist 语义定向回归（契约 20/35/308）：
 *  - partialize 恰好 10 键（连接凭据 6 项 + queues/drafts/draftFiles/locallyRead）；
 *  - queues 逐字段投影：imageDatas 剥离、imageCount 由 imageDatas.length 兜底、
 *    其余同步字段齐全；**text 原样不截断**（超长队列正文也不许砍）；
 *  - drafts 200000 边界：刚好保留、200001 整条跳过；内存始终全量（绝不 slice）；
 *  - draftFiles 空数组过滤 + slice(-10)，setDraftFiles 更新既有键须挪到末尾；
 *  - locallyRead 原样透传。
 *
 * 复用共享 RPC 替身（契约 204）；断言直接走 persist 的 partialize（与线上同一条
 * 路径），不另造一份投影实现。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { useRemoteStore, type QueuedMessage } from './remoteStore';

interface PersistedShape {
  relayUrl: string;
  relayCandidates: string[];
  hostId: string;
  deviceToken: string;
  deviceId: string;
  deviceName: string;
  queues: Record<string, Array<Record<string, unknown>>>;
  drafts: Record<string, string>;
  draftFiles: Record<string, Array<{ name: string; path: string }>>;
  locallyRead: Record<string, number>;
}

function partialize(): PersistedShape {
  const fn = useRemoteStore.persist.getOptions().partialize;
  expect(fn).toBeTruthy();
  return fn!(useRemoteStore.getState()) as unknown as PersistedShape;
}

beforeEach(() => {
  useRemoteStore.setState({
    relayUrl: '',
    relayCandidates: [],
    hostId: '',
    deviceToken: '',
    deviceId: '',
    deviceName: '',
    queues: {},
    drafts: {},
    draftFiles: {},
    locallyRead: {},
  });
});

describe('remoteStore persist —— 键集与连接凭据', () => {
  it('partialize 恰好 10 键（新增/丢失键都会红）', () => {
    const persisted = partialize();
    expect(Object.keys(persisted).sort()).toEqual([
      'deviceId',
      'deviceName',
      'deviceToken',
      'draftFiles',
      'drafts',
      'hostId',
      'locallyRead',
      'queues',
      'relayCandidates',
      'relayUrl',
    ]);
  });

  it('连接凭据与 locallyRead 原样透传', () => {
    useRemoteStore.setState({
      relayUrl: 'wss://relay.example',
      relayCandidates: ['wss://a', 'wss://b'],
      hostId: 'host-1',
      deviceToken: 'token-1',
      deviceId: 'device-1',
      deviceName: 'Phone',
      locallyRead: { s1: 123, s2: 456 },
    });

    const persisted = partialize();
    expect(persisted.relayUrl).toBe('wss://relay.example');
    expect(persisted.relayCandidates).toEqual(['wss://a', 'wss://b']);
    expect(persisted.hostId).toBe('host-1');
    expect(persisted.deviceToken).toBe('token-1');
    expect(persisted.deviceId).toBe('device-1');
    expect(persisted.deviceName).toBe('Phone');
    expect(persisted.locallyRead).toEqual({ s1: 123, s2: 456 });
  });
});

describe('remoteStore persist —— queues 投影', () => {
  it('imageDatas 剥离、imageCount 由附件数兜底，同步字段齐全且 text 不截断', () => {
    const longText = 'q'.repeat(200_001); // 超草稿上限也绝不截断队列正文（契约 308）
    const queued: QueuedMessage = {
      id: 'q1',
      text: longText,
      createdAt: 111,
      imageCount: 1,
      imageDatas: [
        { mime: 'image/png', dataBase64: 'AAA' },
        { mime: 'image/jpeg', dataBase64: 'BBB' },
      ],
      fileAttachments: ['/repo/a.ts'],
      synced: true,
      retryNonce: 'nonce-1',
      fallbackForClientId: 'client-1',
      steering: true,
      goal: true,
    };
    useRemoteStore.setState({ queues: { s1: [queued] } });

    const persisted = partialize();
    const item = persisted.queues.s1![0]!;

    expect(item.text).toBe(longText);
    expect(item.text).toHaveLength(200_001);
    expect(item.id).toBe('q1');
    expect(item.createdAt).toBe(111);
    // imageDatas.length 优先于旧 imageCount（保证重启后 📷 徽标数量正确）
    expect(item.imageCount).toBe(2);
    expect(item.fileAttachments).toEqual(['/repo/a.ts']);
    expect(item.synced).toBe(true);
    expect(item.retryNonce).toBe('nonce-1');
    expect(item.fallbackForClientId).toBe('client-1');
    // 大体积/瞬态字段绝不落盘
    expect('imageDatas' in item).toBe(false);
    expect('steering' in item).toBe(false);
    expect('goal' in item).toBe(false);
  });

  it('无 imageDatas 时保留原 imageCount', () => {
    useRemoteStore.setState({
      queues: { s1: [{ id: 'q1', text: 'hi', createdAt: 1, imageCount: 3 }] },
    });

    expect(partialize().queues.s1![0]!.imageCount).toBe(3);
  });
});

describe('remoteStore persist —— drafts 上限与键序', () => {
  it('200000 保留、200001 整条跳过；内存草稿始终全量', () => {
    const { setDraft } = useRemoteStore.getState();
    const withinLimit = 'a'.repeat(200_000);
    const tooLong = 'b'.repeat(200_001);
    setDraft('s-ok', withinLimit);
    setDraft('s-huge', tooLong);

    const persisted = partialize();
    expect(persisted.drafts['s-ok']).toBe(withinLimit);
    expect(persisted.drafts['s-ok']).toHaveLength(200_000);
    expect(persisted.drafts['s-huge']).toBeUndefined();
    // 关键：内存不被持久化上限影响
    expect(useRemoteStore.getState().drafts['s-huge']).toBe(tooLong);
  });

  it('空串/纯空白草稿不持久化', () => {
    useRemoteStore.setState({ drafts: { empty: '', blank: '   ' } });
    expect(partialize().drafts).toEqual({});
  });

  it('setDraft 更新既有键须挪到末尾，保证 slice(-10) 按最近写入保留', () => {
    const { setDraft } = useRemoteStore.getState();
    for (let i = 0; i < 11; i += 1) setDraft(`s-${i}`, `内容${i}`);
    setDraft('s-0', '更新后的内容');

    const persisted = partialize();
    expect(Object.keys(persisted.drafts)).toHaveLength(10);
    expect(persisted.drafts['s-0']).toBe('更新后的内容');
  });
});

describe('remoteStore persist —— draftFiles 口径', () => {
  it('空数组过滤 + 只留最近 10 个会话', () => {
    const draftFiles: Record<string, Array<{ name: string; path: string }>> = {};
    for (let i = 0; i < 12; i += 1) {
      draftFiles[`s-${i}`] = i === 0 ? [] : [{ name: `f${i}`, path: `/p/${i}` }];
    }
    useRemoteStore.setState({ draftFiles });

    const persisted = partialize();
    expect(Object.keys(persisted.draftFiles)).toEqual([
      's-2',
      's-3',
      's-4',
      's-5',
      's-6',
      's-7',
      's-8',
      's-9',
      's-10',
      's-11',
    ]);
  });

  it('setDraftFiles 更新既有键须挪到末尾，否则会被 slice(-10) 挤出', () => {
    const { setDraftFiles } = useRemoteStore.getState();
    for (let i = 0; i < 11; i += 1) setDraftFiles(`s-${i}`, [{ name: `f${i}`, path: `/p/${i}` }]);
    setDraftFiles('s-0', [{ name: 'f0-new', path: '/p/0' }]);

    const persisted = partialize();
    expect(Object.keys(persisted.draftFiles)).toHaveLength(10);
    expect(persisted.draftFiles['s-0']).toEqual([{ name: 'f0-new', path: '/p/0' }]);
  });
});

describe('remoteStore persist —— queues retryAt 口径', () => {
  it('retryAt 有值时按原值落盘，未设置时不写 undefined 键', () => {
    const withRetry: QueuedMessage = {
      id: 'q-retry',
      text: '重试消息',
      createdAt: 1_700_000_000_000,
      retryNonce: 'nonce-1',
      retryAt: 1_700_000_005_000,
    };
    const withoutRetry: QueuedMessage = {
      id: 'q-plain',
      text: '普通消息',
      createdAt: 1_700_000_001_000,
      synced: true,
    };
    useRemoteStore.setState({ queues: { 's-retry': [withRetry, withoutRetry] } });

    const persisted = partialize();
    const list = persisted.queues['s-retry'];
    expect(list).toHaveLength(2);
    expect(list[0].retryAt).toBe(1_700_000_005_000);
    expect('retryAt' in list[1]).toBe(false);
  });
});

