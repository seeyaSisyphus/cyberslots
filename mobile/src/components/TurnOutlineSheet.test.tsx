/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

// vi.mock 被 Vitest 提升到顶层静态 import 之前，此处必须通过动态 import 载入共享替身（见 @test/rpcClientMock）
vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';
import { client } from '../store/remoteStore';
import { TurnOutlineSheet } from './TurnOutlineSheet';

const callMock = vi.spyOn(client, 'call');

function makeTurns(count: number, startIdx = 1): RemoteMessage[] {
  const out: RemoteMessage[] = [];
  for (let i = 0; i < count; i++) {
    const n = startIdx + i;
    out.push({ id: `u-${n}`, turnId: n, kind: 'user', text: `第 ${n} 轮提问内容`, createdAt: n * 10 });
    out.push({
      id: `t-${n}`,
      turnId: n,
      kind: 'text',
      text: `## 标题 ${n}\n第 ${n} 轮回答摘要正文`,
      streaming: false,
      createdAt: n * 10 + 1,
    });
  }
  return out;
}

describe('TurnOutlineSheet · 移动端回合目录抽屉', () => {
  let host: HTMLDivElement;
  let scroller: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    host = document.createElement('div');
    scroller = document.createElement('div');
    document.body.appendChild(host);
    document.body.appendChild(scroller);
    root = createRoot(host);
    callMock.mockReset();
  });

  afterEach(async () => {
    await act(async () => {
      root.unmount();
    });
    host.remove();
    scroller.remove();
  });

  it('< 8 轮不渲染搜索框；当前视口轮次仅点亮左侧金圆点且行无彩色底；点击行触发跳转并关抽屉', async () => {
    const msgs = makeTurns(3);
    // 构造滚动几何：u-1 在 0，u-2 在 100，u-3 在 500；视口 scrollTop=120, clientHeight=300 → 阅读线 225 命中 u-2
    Object.defineProperty(scroller, 'scrollTop', { value: 120, configurable: true });
    Object.defineProperty(scroller, 'clientHeight', { value: 300, configurable: true });
    Object.defineProperty(scroller, 'scrollHeight', { value: 900, configurable: true });
    for (const [id, top] of [
      ['u-1', 0],
      ['u-2', 100],
      ['u-3', 500],
    ] as const) {
      const node = document.createElement('div');
      node.setAttribute('data-msg-id', id);
      Object.defineProperty(node, 'offsetTop', { value: top, configurable: true });
      scroller.appendChild(node);
    }

    const onClose = vi.fn();
    const onJump = vi.fn();
    const scrollRef = { current: scroller };

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={onClose}
          sessionId="s-outline-1"
          localMessages={msgs}
          hasOlder={false}
          scrollRef={scrollRef}
          onJump={onJump}
        />,
      );
    });

    // 本地历史完整（hasOlder=false）时不发多余 RPC
    expect(callMock).not.toHaveBeenCalledWith('session.getTurnOutline', expect.anything());
    // < 8 轮不挂载搜索框
    expect(document.body.querySelector('input[placeholder*="筛选"]')).toBeNull();

    const rows = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rows.map((r) => r.getAttribute('data-turn-outline-row'))).toEqual(['u-1', 'u-2', 'u-3']);

    // u-2 为当前轮：左侧有金色圆点，且按钮自身无彩色行底（契约 149）
    const activeRow = rows[1]!;
    expect(activeRow.getAttribute('data-turn-active')).toBe('1');
    expect(activeRow.querySelector('[data-turn-active-dot]')).not.toBeNull();
    expect(activeRow.className).not.toMatch(/\bbg-accent/);
    expect(rows[0]!.querySelector('[data-turn-active-dot]')).toBeNull();

    // 点击第 1 轮 → 回调 onJump('u-1') 并关闭抽屉
    await act(async () => {
      rows[0]!.click();
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onJump).toHaveBeenCalledWith('u-1');
  });

  it('>= 8 轮显示同心圆角搜索框（无 autoFocus），支持正倒序切换与关键词筛选，未加载完历史时拉 RPC 合并全量目录', async () => {
    // 本地只加载了最后 2 轮（第 8、9 轮），hasOlder=true → 通过 RPC 补齐全部 9 轮
    const allMsgs = makeTurns(9);
    const tailMsgs = allMsgs.slice(-4);
    callMock.mockImplementation((method: string) => {
      if (method === 'session.getTurnOutline') {
        return Promise.resolve({
          totalMessages: 18,
          items: Array.from({ length: 9 }, (_, i) => ({
            id: `u-${i + 1}`,
            turnIndex: i,
            msgIndex: i * 2,
            question: `第 ${i + 1} 轮提问内容`,
            heading: `标题 ${i + 1}`,
            snippet: `第 ${i + 1} 轮回答摘要正文`,
          })),
        });
      }
      return Promise.resolve({});
    });

    const scrollRef = { current: scroller };

    await act(async () => {
      root.render(
        <TurnOutlineSheet
          open
          onClose={() => undefined}
          sessionId="s-outline-long"
          localMessages={tailMsgs}
          hasOlder
          scrollRef={scrollRef}
          onJump={() => undefined}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    expect(callMock).toHaveBeenCalledWith('session.getTurnOutline', { sessionId: 's-outline-long' });

    const rowsAsc = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rowsAsc).toHaveLength(9);
    expect(rowsAsc[0]!.getAttribute('data-turn-outline-row')).toBe('u-1');
    expect(rowsAsc[8]!.getAttribute('data-turn-outline-row')).toBe('u-9');

    // >= 8 轮出现搜索框，采用 rounded-[14px] 同心圆角且未自动夺焦弹软键盘
    const searchInput = document.body.querySelector<HTMLInputElement>('input[placeholder*="筛选"]');
    expect(searchInput).not.toBeNull();
    expect(searchInput!.className).toContain('rounded-[14px]');
    expect(document.activeElement).not.toBe(searchInput);

    // 切换倒序 → #9 排第一
    const orderBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label*="正序"]');
    expect(orderBtn).not.toBeNull();
    await act(async () => {
      orderBtn!.click();
    });
    const rowsDesc = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(rowsDesc[0]!.getAttribute('data-turn-outline-row')).toBe('u-9');

    // 输入筛选词命中唯一一轮
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
    await act(async () => {
      setter?.call(searchInput, '标题 4');
      searchInput!.dispatchEvent(new Event('input', { bubbles: true }));
    });
    const filtered = Array.from(document.body.querySelectorAll<HTMLButtonElement>('[data-turn-outline-row]'));
    expect(filtered.map((r) => r.getAttribute('data-turn-outline-row'))).toEqual(['u-4']);
  });
});
