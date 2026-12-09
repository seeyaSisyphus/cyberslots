/**
 * @vitest-environment jsdom
 *
 * 桌面吸顶提问胶囊的**判据接线**（此前桌面端零覆盖 —— 手机端有 4 个用例文件，
 * 判据唯一真源 @shared/questionPin 也有纯函数用例，但桌面壳这一层没有）：
 * 桌面此前只按 `kind === 'user'` 过滤，会钉住赛马结果消息（点进去跳错位置）；
 * 判据收口后本端跟着修正，回归时本文件负责拦截。
 *  ① 赛马结果消息（user 形态但非提问）不成为钉点；
 *  ② 纯图片提问（无文字）算一问，摘要显示占位文案而不是空白胶囊；
 *  ③ 无文字无附件的 user 消息不算提问；
 *  ④ 回跳按钮的 title 走 i18n。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { UnifiedMessage } from '@shared/types';

import QuestionPin from './QuestionPin';
import { useChatStore } from '../store/chatStore';

let host: HTMLDivElement;
let root: Root;
let scroller: HTMLDivElement;
let content: HTMLDivElement;

function userMsg(id: string, text: string, extra?: Record<string, unknown>): UnifiedMessage {
  return { kind: 'user', id, turnId: 1, text, createdAt: 1, ...extra } as UnifiedMessage;
}

/** 造一个已滚出视口顶缘的消息节点（offsetTop + offsetHeight < scrollTop + 8）。 */
function scrolledOutMsg(id: string): void {
  const el = document.createElement('div');
  el.setAttribute('data-msg-id', id);
  Object.defineProperty(el, 'offsetTop', { value: 10, configurable: true });
  Object.defineProperty(el, 'offsetHeight', { value: 40, configurable: true });
  content.appendChild(el);
}

/** 挂载并冲干净 rAF（钉住状态由 rAF 节流后的 update 计算）。 */
async function renderPin(messages: UnifiedMessage[]): Promise<void> {
  useChatStore.setState({ ui: { 's-1': { messages } } } as never);
  await act(async () => {
    root.render(<QuestionPin sessionId="s-1" scrollRef={{ current: scroller }} />);
  });
  await act(async () => {
    vi.advanceTimersByTime(200);
  });
}

function pinText(): string | null {
  return host.querySelector('button')?.textContent ?? null;
}

beforeEach(() => {
  vi.useFakeTimers();
  useChatStore.setState({ settings: { language: 'zh' } } as never);
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);

  scroller = document.createElement('div');
  content = document.createElement('div');
  scroller.appendChild(content);
  document.body.appendChild(scroller);
  // 视口已滚到 100px → 上面 offsetTop=10/height=40 的节点全部滚出。
  scroller.scrollTop = 100;
  scroller.scrollTo = vi.fn() as unknown as typeof scroller.scrollTo;
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  scroller.remove();
  vi.useRealTimers();
});

describe('桌面吸顶提问胶囊判据', () => {
  it('赛马结果消息不成为钉点（且有文字也不钉）', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([
      userMsg('u-1', '第一问：关于缓存'),
      userMsg('u-2', '赛马结果汇报', { raceResult: { winnerId: 'a' } }),
    ]);
    expect(pinText()).toBe('第一问：关于缓存');
  });

  it('纯图片提问算一问：摘要显示 [图片] 而非空白胶囊', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([
      userMsg('u-1', '上一条文字提问'),
      userMsg('u-2', '', { attachments: ['C:\\ws\\shot.png'] }),
    ]);
    expect(pinText()).toBe('[图片]');
  });

  it('无文字无附件的 user 消息不算提问', async () => {
    scrolledOutMsg('u-1');
    scrolledOutMsg('u-2');
    await renderPin([userMsg('u-1', '真正的提问'), userMsg('u-2', '   ')]);
    expect(pinText()).toBe('真正的提问');
  });

  it('回跳按钮的 title 走 i18n（中文设置）', async () => {
    scrolledOutMsg('u-1');
    await renderPin([userMsg('u-1', '第一问')]);
    expect(host.querySelector('button')?.getAttribute('title')).toBe('回到这条提问');
  });

  it('吸顶胶囊展开行内 ⟦SL:id⟧ 胶囊（不暴露裸标记）并摘要仅元信息 sessionLinks', async () => {
    scrolledOutMsg('u-sl');
    await renderPin([
      userMsg('u-sl', 'Compare ⟦SL:sl_1⟧ and ⟦SL:orphan⟧', {
        sessionLinks: [
          { id: 'sl_1', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      }),
    ]);
    expect(pinText()).toBe('Compare [📖 Auth] and');

    // 移动端直传 standalone sessionLinks（正文不含 ⟦SL:id⟧）：胶囊仍展示目标引用标题
    await renderPin([
      userMsg('u-sl', 'Check this', {
        sessionLinks: [
          { id: 'sl_mob', targetSessionId: 's-auth', targetTitle: 'Auth', mode: 'read', readScope: 'recent_3' },
        ],
      }),
    ]);
    expect(pinText()).toBe('📖 Auth Check this');
  });

  it('严格 <session_link_return> 自动回传消息不成为吸顶提问，保留前面真实提问', async () => {
    scrolledOutMsg('u-real');
    scrolledOutMsg('u-ret');
    await renderPin([
      userMsg('u-real', '帮我修复登录'),
      userMsg(
        'u-ret',
        '<session_link_return link_id="sl_1" from_session="B" from_title="Worker">\n已完成。\n</session_link_return>',
      ),
    ]);
    expect(pinText()).toBe('帮我修复登录');
  });
});
