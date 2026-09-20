/**
 * @vitest-environment jsdom
 *
 * 后台任务完成公告（notice.type='bgDone'）在手机端按**本机 locale** 渲染：
 * 手机语言独立于桌面（桌面落盘的 text 是合成那一刻的定型文案），若直接渲染
 * text，英文用户会看到中文公告 —— 这条回归锁死「notice 优先、text 仅回退」。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, describe, expect, it } from 'vitest';

import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

const sysMsg = (notice?: { type: 'bgDone'; names: string[]; count: number }): RemoteMessage =>
  ({
    kind: 'system',
    id: 'sys-1',
    turnId: -1,
    // 桌面语言（zh）合成时落盘的定型文案 —— notice 存在时不该被采用。
    text: '后台任务已完成：跑全量测试（共 2 个），结果将在本轮结束后自动接续。',
    createdAt: Date.now(),
    ...(notice ? { notice } : {}),
  }) as RemoteMessage;

/** 渲染并取回**渲染期**的文本（先卸载会清空 DOM，故在卸载前读取）。 */
async function renderText(msg: RemoteMessage): Promise<string> {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  await act(async () => {
    root.render(<MessageBubble msg={msg} />);
  });
  const text = host.textContent ?? '';
  await act(async () => root.unmount());
  host.remove();
  return text;
}

afterEach(() => {
  useI18nStore.setState({ locale: 'zh' });
});

describe('手机端后台任务公告的语言', () => {
  it('手机英文 + notice → 渲染英文（不跟随桌面中文定型文案）', async () => {
    useI18nStore.setState({ locale: 'en' });
    const text = await renderText(sysMsg({ type: 'bgDone', names: ['run full suite', 'review frame'], count: 2 }));
    expect(text).toContain('Background tasks finished: run full suite, review frame (2 total)');
    expect(text).not.toContain('后台任务已完成');
  });

  it('手机中文 + notice → 中文合并文案（顿号分隔 + 计数）', async () => {
    useI18nStore.setState({ locale: 'zh' });
    const text = await renderText(sysMsg({ type: 'bgDone', names: ['跑全量测试', 'Review WS'], count: 2 }));
    expect(text).toContain('后台任务已完成：跑全量测试、Review WS（共 2 个）');
  });

  it('无 notice 的老记录 → 回退落盘 text（不出现空白占位）', async () => {
    useI18nStore.setState({ locale: 'en' });
    const text = await renderText(sysMsg());
    expect(text).toContain('后台任务已完成：跑全量测试（共 2 个）');
  });
});
