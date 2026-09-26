// @vitest-environment jsdom
/**
 * ShadowGitRail 组件级测试：影子 git 判拒行条的可见性、关闭与复活链路。
 *
 * 防御契约（本行条存在的理由）：判拒是**工作区级能力状态**，不是对话事件 ——
 * 它必须在输入框上方行条里表达，且用户关闭后只有判拒**真变化**（原因或规模）才重现。
 * 历史事故：判拒曾被写成对话流系统公告，去重集合是进程内的，每次启动重刷一遍
 * （单会话最多堆 4 条），观感即「每条回答下面都跟一段影子 git 警告」。
 *
 * 覆盖 chatStore 选择器 → dismissShadowRefusal → shadowRefusalSignature 的完整链路；
 * 文案映射与签名口径的纯逻辑由 src/shared/shadowGitNotice.test.ts 覆盖。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { ShadowRefusal } from '@shared/types';
import { shadowRefusalSignature } from '@shared/shadowGitNotice';
import ShadowGitRail from './ShadowGitRail';
import { useChatStore } from '../store/chatStore';

if (typeof window !== 'undefined' && !window.matchMedia) {
  window.matchMedia = (query: string): MediaQueryList =>
    ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => undefined,
      removeListener: () => undefined,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      dispatchEvent: () => false,
    }) as MediaQueryList;
}

const SID = 's-shadow';
const tooLarge: ShadowRefusal = { reason: 'too-large', files: 300_000, bytes: 5 * 1024 ** 3 };

function seed(dismissed?: string): void {
  useChatStore.setState({
    settings: { language: 'zh' } as never,
    sessions: [{ id: SID, status: 'idle', title: 't', cwd: 'D:/demo', engine: 'kimi' } as never],
    dismissedShadowRefusal: dismissed === undefined ? {} : { [SID]: dismissed },
  });
}

describe('ShadowGitRail 判拒行条关闭与复活接线', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    localStorage.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
    localStorage.clear();
  });

  it('判拒存在且未被关闭 → 渲染一句话主文案，并带「无法回退」的后果说明', () => {
    seed();
    act(() => {
      root.render(<ShadowGitRail sessionId={SID} refusal={tooLarge} />);
    });
    expect(host.textContent).toContain('本工作区已停用改动回退');
    // 展开说明（后果 + 建议）在收起态不占位但已在 DOM 中，由 CollapsibleGroup 折叠。
    expect(host.textContent).toContain('建议改用具体子目录');
  });

  it('关闭后同判拒保持隐藏（签名一致 = 同一状态）', () => {
    seed();
    act(() => {
      root.render(<ShadowGitRail sessionId={SID} refusal={tooLarge} />);
    });
    const closeBtn = Array.from(host.querySelectorAll('button')).find((b) =>
      (b.getAttribute('aria-label') ?? '').includes('隐藏'),
    ) as HTMLButtonElement;
    expect(closeBtn).not.toBeNull();
    act(() => {
      closeBtn.click();
    });
    expect(host.textContent ?? '').not.toContain('停用改动回退');
    expect(useChatStore.getState().dismissedShadowRefusal[SID]).toBe(shadowRefusalSignature(tooLarge));
  });

  it('已关闭 + 判拒规模真变化 → 行条重新出现（用户得知情况变了）', () => {
    seed(shadowRefusalSignature(tooLarge));
    act(() => {
      root.render(<ShadowGitRail sessionId={SID} refusal={{ ...tooLarge, files: 400_000 }} />);
    });
    expect(host.textContent).toContain('本工作区已停用改动回退');
  });

  it('已关闭 + 判拒原因变化（同规模）→ 行条重新出现', () => {
    seed(shadowRefusalSignature(tooLarge));
    act(() => {
      root.render(<ShadowGitRail sessionId={SID} refusal={{ reason: 'repo-too-large', bytes: 5 * 1024 ** 3 }} />);
    });
    expect(host.textContent).toContain('影子仓库超过上限');
  });

  it('盘根判拒渲染盘根文案（无规模参数，不得出现字面量 {files}）', () => {
    seed();
    act(() => {
      root.render(<ShadowGitRail sessionId={SID} refusal={{ reason: 'drive-root' }} />);
    });
    expect(host.textContent).toContain('工作区是盘符根目录');
    expect(host.textContent ?? '').not.toContain('{files}');
    expect(host.textContent ?? '').not.toContain('{size}');
  });
});
