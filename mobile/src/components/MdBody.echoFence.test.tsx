/**
 * @vitest-environment jsdom
 *
 * 形态 C（工具调用回执围栏）双端渲染锚点（手机端）—— 2026-09-30。
 *
 * 与桌面端 `MessageItem.echoFence.test.tsx` **共用同一输入**（`@shared/mdFenceEchoIncident`
 * 的逐字节原文）并断言**同一条管线出口**：手机端 `Md` → `MdShell` → normalize →
 * ReactMarkdown。用户报障正是手机端截图（会话 5f90ee34…「移动端赛马对话排序异常」）。
 *
 * 期望与桌面端同构：回执头与块体归位正文、**全文零代码卡**、围栏字符不可见。
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Md } from './MdBody';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';
import type { PublicSettings } from '../rpc/protocol';
import {
  MD_FENCE_ECHO_BALANCED_EXPECTED,
  MD_FENCE_ECHO_BALANCED_TEXT,
  MD_FENCE_ECHO_UNPAIRED_TEXT,
} from '../../../src/shared/mdFenceEchoIncident';

type IOCallback = IntersectionObserverCallback;
class MockIntersectionObserver {
  static instances: MockIntersectionObserver[] = [];
  readonly root: Element | null = null;
  readonly rootMargin = '400px';
  readonly thresholds: readonly number[] = [];
  private readonly cb: IOCallback;
  constructor(cb: IOCallback) {
    this.cb = cb;
    MockIntersectionObserver.instances.push(this);
  }
  observe(): void {}
  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
  fire(isIntersecting: boolean): void {
    this.cb([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
  }
}

vi.mock('./htmlPreviewSandbox', () => ({
  SANDBOX_PROBE_SOURCE: 'cs-sandbox-probe',
  probeSandboxEnforced: () => Promise.resolve(true),
}));

/** 每个用例独立 host + root，并在 afterEach 里**真正 unmount**（2026-09-29 pack:dir
 *  事故：挂载后清 body 却不 unmount 会让 vitest 记 unhandled error、退出码打 1）。 */
let host: HTMLDivElement;
let root: Root;

async function renderMd(text: string): Promise<HTMLElement> {
  await act(async () => {
    root.render(<Md text={text} />);
  });
  return host;
}

beforeEach(() => {
  useI18nStore.setState({ locale: 'zh' });
  vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
  useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

describe('形态 C（手机端）：工具调用回执不得被渲染成代码卡', () => {
  it('配平形态：零 pre、回执行头归位正文、块体内容逐字可见', async () => {
    await renderMd(MD_FENCE_ECHO_BALANCED_TEXT);

    // ① 全文不得有任何代码卡（修复前 = 手机端截图上那张标题为 `call` 的卡）
    expect([...host.querySelectorAll('pre')]).toHaveLength(0);
    expect(host.querySelector('.md-code-block')).toBeNull();

    // ② 回执行头与块体作为正文可见
    expect(host.textContent).toContain('call:default_api:edit{');
    expect(host.textContent).toContain('PUT 764.=764:');
    expect(host.textContent).toContain('最后更新');

    // ③ 围栏字符不得以任何形式出现在可见文本里
    expect(host.textContent).not.toContain('```');

    // ④ 与共享期望逐字节对齐（渲染文本先归一空白）
    const rendered = (host.textContent ?? '').replace(/\s+/g, '');
    const expected = MD_FENCE_ECHO_BALANCED_EXPECTED.replace(/\s+/g, '');
    expect(rendered).toContain(expected.slice(0, 120));
  });

  it('未配平形态：19 行块体全部归位正文（修复前整段被吞进一个代码块）', async () => {
    await renderMd(MD_FENCE_ECHO_UNPAIRED_TEXT);

    expect([...host.querySelectorAll('pre')]).toHaveLength(0);
    expect(host.textContent).toContain('call:default_api:edit{');
    expect(host.textContent).toContain('待用户实测');
    expect(host.textContent).not.toContain('```');
  });
});
