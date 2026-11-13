/**
 * @vitest-environment jsdom
 *
 * 手机端会话列表「引擎启动态去金点降噪」（契约 79）。
 *
 * 用户决策：移动端没人关注底层引擎握手进度，`starting` 在列表里**静默呈现**、不绘制任何
 * 状态图标 —— 单独一个金点极易被误读成「未读消息」或「有任务在跑」。
 * 但降噪只针对 `starting`：`awaiting` / `error` / `interrupted` 这些真正需要用户注意的
 * 异常态必须继续出图标（否则「静默」会退化成「异常也不提示」）。
 *
 * 反例自检：把 `StatusBadge` 里 `starting` 分支改成返回一个金点（= 把桌面金点移植回移动端），
 * 「starting 不绘制任何状态图标」必红；反过来把 awaiting 分支删掉，同文件的「异常态仍出图标」必红。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { StatusBadge } from './StatusBadge';
import type { SessionStatus } from '../rpc/protocol';

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
});

async function render(status: SessionStatus, interrupted = false): Promise<HTMLElement> {
  await act(async () => {
    root.render(<StatusBadge status={status} interrupted={interrupted} />);
  });
  return host;
}

/** 任意状态指示器：svg（awaiting 问号）或彩色圆点。 */
const anyIndicator = (el: HTMLElement): Element | null =>
  el.querySelector('svg') ?? el.querySelector('span[class*="rounded-full"]');

describe('StatusBadge · 引擎启动态去金点（契约 79）', () => {
  it('★ starting：不绘制任何状态图标（金点降噪，且不得回退成 spinner）', async () => {
    const el = await render('starting');
    expect(el.innerHTML, '开始态在手机列表必须完全静默').toBe('');
    expect(el.querySelector('svg'), '不得画 svg 图标').toBeNull();
    expect(el.querySelector('span'), '不得画圆点').toBeNull();
  });

  it('starting 期间 interrupted 仍出琥珀点（中断 ≠ 握手进度，降噪不吞用户该知道的状态）', async () => {
    // 契约 79 的降噪对象是**引擎握手进度**那类金点；`interrupted`（上次被中断）是会话事实，
    // 与握手无关 —— 一并吞掉会变成「上次中断过也看不出」。此处如实钉住当前取舍。
    const el = await render('starting', true);
    expect(anyIndicator(el), 'interrupted 是会话事实，不属握手降噪面').toBeTruthy();
  });

  it('★ 对照：异常态照常出图标（降噪不得扩散成「异常也不提示」）', async () => {
    expect((await render('awaiting')).querySelector('svg'), 'awaiting 仍必须画问号').toBeTruthy();
    expect(anyIndicator(await render('error')), 'error 仍必须画红点').toBeTruthy();
    expect(anyIndicator(await render('idle', true)), 'interrupted 仍必须画琥珀点').toBeTruthy();
    expect(anyIndicator(await render('idle')), 'idle 本就无指示（不得虚报）').toBeNull();
    expect(anyIndicator(await render('closed')), 'closed 也无指示').toBeNull();
  });
});
