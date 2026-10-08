/**
 * @vitest-environment jsdom
 *
 * 移动端提问气泡边距排版与实体块间距契约单测：
 *  ① 纯文本提问：无实体块，气泡外框采用 px-3 py-2.5（12px/10px），彻底消除旧版 px-4 导致的 16px 偏心失衡；
 *  ② 纯图片提问（previews 存在，无文字）：采用 p-2.5 四向等宽环带，图片容器不带 mb，四向 10px 绝对等距；
 *  ③ 图片 + 文字提问（previews 存在 + text 存在，核心用户场景）：采用 p-2.5，图片容器挂载 mb-2 留出呼吸间隔，下方文字与上方图片左缘垂直贯通；
 *  ④ 纯图片骨架（imageCount > 0，无文字）：采用 p-2.5，骨架容器不带 mb；
 *  ⑤ 图片骨架 + 文字提问：采用 p-2.5，骨架容器挂载 mb-2。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';

const roots: Root[] = [];

function userMsg(text = '', extra: Partial<Extract<RemoteMessage, { kind: 'user' }>> = {}): RemoteMessage {
  return {
    kind: 'user',
    id: 'u-test-1',
    turnId: 1,
    text,
    createdAt: Date.now(),
    ...extra,
  };
}

async function renderBubble(msg: RemoteMessage, previews?: string[]): Promise<HTMLElement> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  roots.push(root);
  await act(async () => {
    root.render(<MessageBubble msg={msg} previews={previews} />);
  });
  return host;
}

describe('移动端提问气泡边距与实体排版契约', () => {
  afterEach(() => {
    for (const root of roots.splice(0)) act(() => { root.unmount(); });
    document.body.innerHTML = '';
  });

  it('纯文本提问：无实体块，采用 px-3 py-2.5，严禁使用过宽的 px-4 或 p-2.5', async () => {
    const host = await renderBubble(userMsg('桌面端引擎启动中选择模型时是有loading效果的，手机端没有'));
    const bubble = host.querySelector('.rounded-\\[22px\\]');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('px-3')).toBe(true);
    expect(bubble?.classList.contains('py-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
    expect(bubble?.classList.contains('p-2.5')).toBe(false);
  });

  it('纯图片提问（previews 存在，无文字）：采用 p-2.5 四向等宽，图片容器不带 mb-1 或 mb-2', async () => {
    const host = await renderBubble(userMsg(''), ['blob:http://localhost/photo1']);
    const bubble = host.querySelector('.rounded-\\[22px\\]');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);
    expect(bubble?.classList.contains('px-3')).toBe(false);

    const imgContainer = bubble?.querySelector('.flex.flex-wrap');
    expect(imgContainer).not.toBeNull();
    expect(imgContainer?.classList.contains('mb-1')).toBe(false);
    expect(imgContainer?.classList.contains('mb-2')).toBe(false);
  });

  it('图片 + 文字提问（核心场景）：采用 p-2.5，图片容器挂载 mb-2 留出呼吸间隔', async () => {
    const host = await renderBubble(
      userMsg('桌面端引擎启动中选择模型时是有loading效果的，手机端没有'),
      ['blob:http://localhost/photo1'],
    );
    const bubble = host.querySelector('.rounded-\\[22px\\]');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('p-2.5')).toBe(true);
    expect(bubble?.classList.contains('px-4')).toBe(false);

    const imgContainer = bubble?.querySelector('.flex.flex-wrap');
    expect(imgContainer).not.toBeNull();
    expect(imgContainer?.classList.contains('mb-2')).toBe(true);
    expect(imgContainer?.classList.contains('mb-1')).toBe(false);
  });

  it('纯图片骨架（imageCount > 0，无文字）：采用 p-2.5，骨架容器不带 mb-2', async () => {
    const host = await renderBubble(userMsg('', { imageCount: 1 }));
    const bubble = host.querySelector('.rounded-\\[22px\\]');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('p-2.5')).toBe(true);

    const skeletonContainer = bubble?.querySelector('.flex.flex-wrap');
    expect(skeletonContainer).not.toBeNull();
    expect(skeletonContainer?.classList.contains('mb-2')).toBe(false);
  });

  it('图片骨架 + 文字提问：采用 p-2.5，骨架容器挂载 mb-2', async () => {
    const host = await renderBubble(userMsg('图片加载中', { imageCount: 1 }));
    const bubble = host.querySelector('.rounded-\\[22px\\]');
    expect(bubble).not.toBeNull();
    expect(bubble?.classList.contains('p-2.5')).toBe(true);

    const skeletonContainer = bubble?.querySelector('.flex.flex-wrap');
    expect(skeletonContainer).not.toBeNull();
    expect(skeletonContainer?.classList.contains('mb-2')).toBe(true);
  });
});
