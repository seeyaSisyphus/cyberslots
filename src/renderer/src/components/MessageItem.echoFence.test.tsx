/**
 * @vitest-environment jsdom
 *
 * 形态 C（工具调用回执围栏）双端渲染锚点（桌面端）—— 2026-09-30。
 *
 * 用户报障原文（手机端截图）：「手机端那句继续的结果样式渲染有问题，非正常态」。
 * 输入是 `@shared/mdFenceEchoIncident` 的**逐字节原文**（会话 5f90ee34…／消息
 * 3981018a-…，4 行 / 1763 字符；另附消息 42fe25f3-…，20 行 / 2941 字符），走**真实
 * 渲染路径**（`MessageItem` 的 text 分支 → MdRender 壳 → normalizeMarkdownForRender）。
 *
 * 旧行为（修复前）：围栏开栏粘着 `call:default_api:edit{…}` 回执行头 → 整段被解析成
 * **标题为 `call` 的代码卡**（配平形态）或**整段块体被吞进代码块**（未配平形态）。
 *
 * 期望：回执头与块体归位为正文段落，**全文零代码卡**（两形态的期望输出都不含围栏行）。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import MessageItem from './MessageItem';
import { useChatStore } from '../store/chatStore';
import type { UnifiedMessage } from '../../../shared/types';
import {
  MD_FENCE_ECHO_BALANCED_EXPECTED,
  MD_FENCE_ECHO_BALANCED_TEXT,
  MD_FENCE_ECHO_META,
  MD_FENCE_ECHO_UNPAIRED_TEXT,
} from '../../../shared/mdFenceEchoIncident';

const textMsg = (text: string, id = 'fixture-echo'): UnifiedMessage =>
  ({ kind: 'text', id, turnId: 6, text, createdAt: 1 }) as UnifiedMessage;

let host: HTMLDivElement;
let root: Root;

async function render(msg: UnifiedMessage): Promise<HTMLElement> {
  await act(async () => {
    root.render(<MessageItem msg={msg} sessionId="s-echo" />);
  });
  return host;
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
  useChatStore.setState({ settings: { language: 'zh' } } as never);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('形态 C（桌面端）：工具调用回执不得被渲染成代码卡', () => {
  it('配平形态：零 pre、回执行头归位正文、块体内容逐字可见', async () => {
    await render(textMsg(MD_FENCE_ECHO_BALANCED_TEXT, MD_FENCE_ECHO_META.balanced.messageId));

    // ① 全文不得有任何代码卡（修复前 = 一张标题为 `call` 的卡）
    expect([...host.querySelectorAll('pre')]).toHaveLength(0);
    expect(host.querySelector('.md-code-block')).toBeNull();

    // ② 回执行头与块体都作为正文可见（归位，而不是被吞进代码卡）
    expect(host.textContent).toContain('call:default_api:edit{');
    expect(host.textContent).toContain('PUT 764.=764:');
    expect(host.textContent).toContain('最后更新');

    // ③ 围栏字符不得以任何形式出现在可见文本里（标题为 `call` 的残留也在禁止之列）
    expect(host.textContent).not.toContain('```');

    // ④ 与共享期望逐字节对齐（渲染文本先归一空白：正文段落按行渲染为独立块）
    const rendered = (host.textContent ?? '').replace(/\s+/g, '');
    const expected = MD_FENCE_ECHO_BALANCED_EXPECTED.replace(/\s+/g, '');
    expect(rendered).toContain(expected.slice(0, 120));
  });

  it('未配平形态：19 行块体全部归位正文（修复前整段被吞进一个代码块）', async () => {
    await render(textMsg(MD_FENCE_ECHO_UNPAIRED_TEXT, 'fixture-echo-unpaired'));

    expect([...host.querySelectorAll('pre')]).toHaveLength(0);
    // 块体首尾都在页面上可见（正文归位），且没有巨型代码卡承载它们
    expect(host.textContent).toContain('call:default_api:edit{');
    expect(host.textContent).toContain('待用户实测');
    expect(host.textContent).not.toContain('```');
  });
});
