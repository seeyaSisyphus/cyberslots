/**
 * @vitest-environment jsdom
 *
 * 移动端切换引擎分割线防溢出与交接详情弹层的测试：
 *  ① 带 detail 的新消息渲染紧凑标题，并在右侧提供 ⓘ 图标，点击弹出明细 ConfirmDialog；
 *  ② 未带 detail 的历史长分割线自愈提取出模式短标，消除视口横向溢出，并在点击 ⓘ 时展示历史统计；
 *  ③ 无附加统计的短分割线仅渲染标题，不渲染 ⓘ 按钮。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { MessageBubble } from './MessageBubble';
import type { RemoteMessage } from '../rpc/protocol';
import { useI18nStore } from '../i18n';

let host: HTMLDivElement;
let root: Root;

async function render(msg: RemoteMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageBubble msg={msg} />);
  });
  return host;
}

beforeEach(() => {
  useI18nStore.getState().setLocale('zh');
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => {
    root.unmount();
  });
  host.remove();
});

describe('MessageBubble 移动端切换引擎分割线与交接详情', () => {
  it('带 detail 的新消息渲染紧凑标题与 ⓘ 图标，点击弹出明细 ConfirmDialog', async () => {
    const msg: RemoteMessage = {
      kind: 'system',
      id: 'sys-switch-new',
      turnId: -1,
      text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留',
      detail: '全部 39 轮都在场，较早 13 条工具输出精简。',
      createdAt: 1000,
    };

    const el = await render(msg);
    expect(el.textContent).toContain('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
    const infoBtn = el.querySelector('button[data-action="handover-detail"]') as HTMLButtonElement | null;
    expect(infoBtn).not.toBeNull();

    // 点击 ⓘ 按钮
    await act(async () => {
      infoBtn!.click();
    });

    // 弹出 ConfirmDialog：通过 portal 挂载到 document.body 顶层（契约 55），不被父级 mask-image/overflow 限制
    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(dialog!.parentElement).toBe(document.body);
    expect(host.contains(dialog)).toBe(false);
    expect(dialog!.textContent).toContain('交接详情');
    expect(dialog!.textContent).toContain('全部 39 轮都在场，较早 13 条工具输出精简。');
  });

  it('历史长消息自动自愈提炼模式短标防溢出，点击 ⓘ 可查看提取出的统计数据', async () => {
    const msg: RemoteMessage = {
      kind: 'system',
      id: 'sys-switch-legacy',
      turnId: -1,
      text: '⇄ 已切换引擎 Codex → Claude Code · 正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）',
      createdAt: 1000,
    };

    const el = await render(msg);
    // 标题被提炼为紧凑短标，消除长统计文本避免撑破视口
    expect(el.textContent).toContain('⇄ 已切换引擎 Codex → Claude Code · 正文全留');
    expect(el.textContent).not.toContain('正文全留 39 轮');
    const infoBtn = el.querySelector('button[data-action="handover-detail"]') as HTMLButtonElement | null;
    expect(infoBtn).not.toBeNull();

    // 点击 ⓘ 按钮查看老数据解析出的详情
    await act(async () => {
      infoBtn!.click();
    });

    const dialog = document.body.querySelector('[role="dialog"]') as HTMLElement | null;
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('正文全留 39 轮，工具输出保留最近 417 条（丢弃 13 条）');
  });

  it('简短切换消息无额外统计时只展示居中标题，不渲染 ⓘ 按钮', async () => {
    const msg: RemoteMessage = {
      kind: 'system',
      id: 'sys-switch-simple',
      turnId: -1,
      text: '⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续',
      createdAt: 1000,
    };

    const el = await render(msg);
    expect(el.textContent).toContain('⇄ 已切换引擎 DeepSeek Harness → Oh My Pi，上下文已接续');
    const infoBtn = el.querySelector('button[data-action="handover-detail"]');
    expect(infoBtn).toBeNull();
  });
});
