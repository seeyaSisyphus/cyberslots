// @vitest-environment jsdom

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { SessionMeta } from '@shared/types';
import { useChatStore, type SessionUiState } from '../../store/chatStore';
import SessionCard from './SessionCard';

const roots: Root[] = [];
const initialState = useChatStore.getState();

const mockMeta = (overrides: Partial<SessionMeta> = {}): SessionMeta => ({
  id: 's-activity-1',
  engine: 'kimi',
  title: '活动文本测试',
  createdAt: 1000,
  updatedAt: 2000,
  status: 'running',
  cwd: '/mock/path',
  chatMode: 'work',
  modelId: 'kimi-k1.5',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  ...overrides,
});

async function mountCard(
  meta: SessionMeta,
  activity?: string,
): Promise<HTMLDivElement> {
  useChatStore.setState({
    ui: { [meta.id]: { hydrated: true, messages: [] } as unknown as SessionUiState },
    lastActivity: activity ? { [meta.id]: activity } : {},
  });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<SessionCard meta={meta} column="running" selected={false} hydrate={true} />);
  });
  return container;
}

describe('SessionCard 实时活动行 Emoji 独立渲染契约', () => {
  beforeEach(() => {
    useChatStore.setState({
      ...initialState,
      settings: initialState.settings ? { ...initialState.settings, language: 'zh' } : null,
      ui: {},
      sending: {},
      dispatching: {},
      goals: {},
      lastActivity: {},
      queues: {},
      cancelling: {},
    });
  });

  afterEach(async () => {
    for (const root of roots) await act(async () => root.unmount());
    roots.length = 0;
    document.body.innerHTML = '';
    useChatStore.setState(initialState, true);
  });

  it('带前缀 ✅ 时：emoji 渲染在独立 span，不含 activity-text，后续文本独立流光', async () => {
    const container = await mountCard(mockMeta(), '✅ 6/6 tests passed');

    // 找到包含 activity 文本的容器
    const streamSpan = container.querySelector<HTMLSpanElement>('.activity-text');
    expect(streamSpan).not.toBeNull();
    // 流光层的 data-text 严禁包含 emoji，防止 ::after 遮罩层涂黑彩色 emoji
    expect(streamSpan!.getAttribute('data-text')).toBe('6/6 tests passed');
    expect(streamSpan!.textContent).toBe('6/6 tests passed');

    // emoji 必须在独立同级 span 中，不可有 activity-text
    const emojiSpan = streamSpan!.previousElementSibling as HTMLSpanElement | null;
    expect(emojiSpan).not.toBeNull();
    expect(emojiSpan!.textContent).toBe('✅');
    expect(emojiSpan!.classList.contains('activity-text')).toBe(false);
  });

  it('无前缀 emoji 时：直接渲染正文流光，不产生冗余 emoji span', async () => {
    const container = await mountCard(mockMeta(), 'echo "chatStore hydrate"');

    const streamSpan = container.querySelector<HTMLSpanElement>('.activity-text');
    expect(streamSpan).not.toBeNull();
    expect(streamSpan!.getAttribute('data-text')).toBe('echo "chatStore hydrate"');
    expect(streamSpan!.textContent).toBe('echo "chatStore hydrate"');

    // 无独立 emoji span
    expect(streamSpan!.previousElementSibling).toBeNull();
  });

  it('纯 emoji 时：emoji 独立渲染且正文流光内容为空', async () => {
    const container = await mountCard(mockMeta(), '✅');

    const streamSpan = container.querySelector<HTMLSpanElement>('.activity-text');
    expect(streamSpan).not.toBeNull();
    expect(streamSpan!.getAttribute('data-text')).toBe('');

    const emojiSpan = streamSpan!.previousElementSibling as HTMLSpanElement | null;
    expect(emojiSpan).not.toBeNull();
    expect(emojiSpan!.textContent).toBe('✅');
  });

  it('awaiting 状态下：文字不挂载 activity-text，但 emoji 依然保持独立结构', async () => {
    const container = await mountCard(mockMeta({ status: 'awaiting' }), '⚠️ 请确认执行');

    const textSpan = container.querySelector<HTMLSpanElement>('span[data-text]');
    expect(textSpan).not.toBeNull();
    expect(textSpan!.textContent).toBe('请确认执行');
    expect(textSpan!.classList.contains('text-ink-soft')).toBe(true);

    const emojiSpan = textSpan!.previousElementSibling as HTMLSpanElement | null;
    expect(emojiSpan).not.toBeNull();
    expect(emojiSpan!.textContent).toBe('⚠️');
  });
});
