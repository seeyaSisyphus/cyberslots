// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { HtmlPreviewPublishRequest } from '@shared/ipc';
import { useChatStore } from '../store/chatStore';
import { translate } from '../i18n';
import MdPre from './MdCodeBlock';
import { MdFenceUnclosedContext, MdStreamingContext } from '../mdFence';
import type { AppSettings } from '@shared/types';

const roots: Root[] = [];

async function mount(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(ui);
  });
  return { container, root };
}

describe('桌面端 MdCodeBlock 超长代码折叠契约', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  it('短代码（<=阈值）不触发折叠，展示全部且无底部展开按钮', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 10 } as unknown as AppSettings,
    });

    const lines = 'line 1\nline 2\nline 3';
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
    const pre = container.querySelector('pre');
    expect(pre?.style.maxHeight).toBe('');
  });

  it('长代码（>阈值）展示阈值内行数高度，折叠超出部分，并提示展开剩余行数', async () => {
    // 阈值设置为 5 行，总代码 15 行
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 5 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(true);

    const pre = container.querySelector('pre');
    // 折叠高度 = calc(阈值 × 1lh + 13px)（1lh 由浏览器按 pre 真实行盒解析）
    expect(pre?.style.maxHeight).toBe('calc(5lh + 13px)');
    // 折叠态 DOM 保留全部行（仅被 maxHeight 裁剪）—— 块内 Ctrl+A / 框选不得丢行（契约 64）
    expect(pre?.textContent).toContain('line 15');
    // 剩余行数: 15 - 5 = 10 行
    expect(container.textContent).toContain('展开剩余 10 行');

    // 点击底部展开按钮
    const bottomBtn = block?.querySelector(':scope > button:last-child') as HTMLButtonElement;
    expect(bottomBtn).toBeTruthy();
    await act(async () => {
      bottomBtn.click();
    });

    // 展开后 maxHeight 移除，文案变为「折叠代码」
    expect(pre?.style.maxHeight).toBe('');
    expect(container.textContent).toContain('折叠代码');

    // 再次点击折叠收起
    await act(async () => {
      bottomBtn.click();
    });
    expect(pre?.style.maxHeight).toBe('calc(5lh + 13px)');
    expect(container.textContent).toContain('展开剩余 10 行');
  });

  it('阈值设为 0 时永不折叠', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 0 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 50 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-js">{lines}</code>
      </MdPre>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
    const pre = container.querySelector('pre');
    expect(pre?.style.maxHeight).toBe('');
  });

  it('未闭合围栏存在时禁用自动折叠，避免吞掉后续正文', async () => {
    useChatStore.setState({
      settings: { language: 'zh', codeCollapseThreshold: 5 } as unknown as AppSettings,
    });

    const lines = Array.from({ length: 20 }, (_, i) => `line ${i + 1}`).join('\n');
    const { container } = await mount(
      <MdFenceUnclosedContext.Provider value={true}>
        <MdPre>
          <code className="language-js">{lines}</code>
        </MdPre>
      </MdFenceUnclosedContext.Provider>,
    );

    const block = container.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    expect(container.textContent).not.toContain('展开剩余');
  });
});

/* ============ HTML 预览分流（MdPre ↔ MdHtmlPreview） ============ */

const HTML_DOC = '<!DOCTYPE html>\n<html lang="zh"><head><meta charset="utf-8"><title>t</title></head><body>\n<h1>hi</h1>\n</body></html>';
const HTML_FRAGMENT = '<div class="a"><style>.a{color:red}</style><p>hi</p></div>';
const TSX_SNIPPET = 'export function App(): JSX.Element { return <div className="x">hi</div>; }';

let publishMock: Mock;
let releaseMock: Mock;

/** jsdom 无 IntersectionObserver：可见性判定立即回 isIntersecting=true。 */
class VisibleObserver {
  private readonly cb: (entries: IntersectionObserverEntry[]) => void;

  constructor(cb: (entries: IntersectionObserverEntry[]) => void) {
    this.cb = cb;
  }

  observe(): void {
    this.cb([{ isIntersecting: true } as IntersectionObserverEntry]);
  }

  unobserve(): void {}
  disconnect(): void {}
  takeRecords(): IntersectionObserverEntry[] {
    return [];
  }
}

function htmlPreviewSettings(extra: Partial<AppSettings>): AppSettings {
  return {
    language: 'zh',
    codeCollapseThreshold: 20,
    htmlPreviewEnabled: true,
    htmlPreviewExternalResources: false,
    ...extra,
  } as unknown as AppSettings;
}

function previewButton(container: HTMLElement, label: string): HTMLButtonElement | null {
  return container.querySelector('button[aria-label="' + label + '"]');
}

/** 首个发布请求（calls[0] 带 noUncheckedIndexedAccess，取不到时由用例断言兜底）。 */
function firstPublishRequest(): HtmlPreviewPublishRequest {
  return publishMock.mock.calls[0]?.[0] as HtmlPreviewPublishRequest;
}

/** 预览卡的发布是异步 promise：挂载后再空转两轮微任务，让状态更新落在 act 内。 */
async function mountFlushed(ui: React.ReactElement): Promise<{ container: HTMLDivElement; root: Root }> {
  const mounted = await mount(ui);
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
  return mounted;
}

describe('桌面端 MdPre：HTML 围栏预览分流', () => {
  beforeEach(() => {
    (globalThis as unknown as { IntersectionObserver: unknown }).IntersectionObserver = VisibleObserver;
    publishMock = vi.fn().mockResolvedValue({ ok: true, url: 'cs-preview://doc/mdpre-1?r=1', mode: 'final', kind: 'document' });
    releaseMock = vi.fn().mockResolvedValue(undefined);
    (window as unknown as { cyberslots: unknown }).cyberslots = {
      htmlPreviewPublish: publishMock,
      htmlPreviewRelease: releaseMock,
      htmlPreviewOpenExternal: vi.fn().mockResolvedValue({ ok: true }),
      htmlPreviewSave: vi.fn().mockResolvedValue({ ok: true }),
    };
    useChatStore.setState({ settings: htmlPreviewSettings({}) });
  });

  afterEach(async () => {
    // 本文件首个 describe 的卸载循环是其作用域内的，不外溢到本块；
    // 未卸载的组件会在下一次 store 变更时产生 out-of-act 重渲染告警。
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    delete (globalThis as unknown as { IntersectionObserver?: unknown }).IntersectionObserver;
  });

  it('lang=html 的完整文档默认渲染预览卡，点源码图标切回代码块', async () => {
    const { container } = await mountFlushed(
      <MdPre>
        <code className="language-html">{HTML_DOC}</code>
      </MdPre>,
    );

    expect(container.querySelector('.md-html-preview')).not.toBeNull();
    expect(container.querySelector('pre')).toBeNull();
    expect(publishMock).toHaveBeenCalledTimes(1);
    expect(firstPublishRequest().lang).toBe('html');

    const source = previewButton(container, translate('htmlPreviewShowSource'));
    expect(source).not.toBeNull();
    await act(async () => {
      (source as HTMLButtonElement).click();
    });

    // 切回源码：预览卡消失、代码块回归（内容原样可见）
    expect(container.querySelector('.md-html-preview')).toBeNull();
    expect(container.querySelector('pre')).not.toBeNull();
    expect(container.textContent).toContain('DOCTYPE');
    // 代码态又出现「查看预览」入口，可以再切回
    expect(previewButton(container, translate('htmlPreviewShowPreview'))).not.toBeNull();
  });

  it('lang=html 的片段默认留在代码块，Eye 图标点开才进预览', async () => {
    const { container } = await mountFlushed(
      <MdPre>
        <code className="language-html">{HTML_FRAGMENT}</code>
      </MdPre>,
    );

    expect(container.querySelector('.md-html-preview')).toBeNull();
    expect(container.querySelector('pre')).not.toBeNull();

    const eye = previewButton(container, translate('htmlPreviewShowPreview'));
    expect(eye).not.toBeNull();
    await act(async () => {
      (eye as HTMLButtonElement).click();
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(container.querySelector('.md-html-preview')).not.toBeNull();
    expect(publishMock).toHaveBeenCalledTimes(1);
  });

  it('lang=tsx 不出现任何预览入口（不猜模板语言）', async () => {
    const { container } = await mountFlushed(
      <MdPre>
        <code className="language-tsx">{TSX_SNIPPET}</code>
      </MdPre>,
    );

    expect(container.querySelector('.md-html-preview')).toBeNull();
    expect(previewButton(container, translate('htmlPreviewShowPreview'))).toBeNull();
    expect(previewButton(container, translate('htmlPreviewShowSource'))).toBeNull();
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('htmlPreviewEnabled=false 时完整文档也走代码块，零预览 UI、零发布', async () => {
    useChatStore.setState({ settings: htmlPreviewSettings({ htmlPreviewEnabled: false }) });
    const { container } = await mountFlushed(
      <MdPre>
        <code className="language-html">{HTML_DOC}</code>
      </MdPre>,
    );

    expect(container.querySelector('.md-html-preview')).toBeNull();
    expect(container.querySelector('pre')).not.toBeNull();
    expect(previewButton(container, translate('htmlPreviewShowPreview'))).toBeNull();
    expect(publishMock).not.toHaveBeenCalled();
  });

  it('消息级流式标志（MdStreamingContext）让预览走禁脚本策略', async () => {
    const { container } = await mountFlushed(
      <MdStreamingContext.Provider value={true}>
        <MdPre>
          <code className="language-html">{HTML_DOC}</code>
        </MdPre>
      </MdStreamingContext.Provider>,
    );

    expect(container.querySelector('.md-html-preview')).not.toBeNull();
    expect(firstPublishRequest().policy.scripts).toBe('block');
    expect(container.textContent).toContain(translate('htmlPreviewGenerating'));
  });

  it('未闭合围栏（伪巨型块）同样按流式处理，且不触发代码折叠', async () => {
    const longHtml = HTML_DOC + '\n<div>' + 'x'.repeat(200) + '</div>';
    const { container } = await mountFlushed(
      <MdFenceUnclosedContext.Provider value={true}>
        <MdPre>
          <code className="language-html">{longHtml}</code>
        </MdPre>
      </MdFenceUnclosedContext.Provider>,
    );

    expect(container.querySelector('.md-html-preview')).not.toBeNull();
    expect(firstPublishRequest().policy.scripts).toBe('block');

    // 切源码后仍禁用自动折叠（未闭合围栏契约不变）
    const source = previewButton(container, translate('htmlPreviewShowSource'));
    await act(async () => {
      (source as HTMLButtonElement).click();
    });
    expect(container.querySelector('.md-code-block')?.classList.contains('can-collapse')).toBe(false);
  });
});

/* ============ 兜底自检（prose 降级）—— 与手机端同构断言 ============ */

/**
 * 补齐「双端兜底行为一致性」的机器证明（审计指出桌面端缺专属锚点）。
 *
 * 与手机端 `mobile/src/components/MdCodeBlock.test.tsx` 的「MdCodeBlock 兜底自检」
 * 分组**断言同一组语义**（用例名与断言口径刻意写成同构，便于逐条对照）：
 *   · 非豁免语言 + 正文结构 → 降级为文本段落（`[data-md-prose-fallback]`、无 pre）；
 *   · 豁免语言（markdown/md/text/diff/mermaid/html）→ 不降级；
 *   · 裸围栏（lang 为空）→ 不降级（ASCII 示意图的合法展示形态）；
 *   · 真代码块（含代码味内容）→ 不降级。
 *
 * 判据唯一真源是 `@shared/mdFence` 的 `shouldRenderCodeBlockAsProse`（双端共用）。
 */
describe('MdCodeBlock 兜底自检（桌面端 · 与手机端同构）', () => {
  afterEach(async () => {
    while (roots.length > 0) {
      const root = roots.pop();
      if (root) {
        await act(async () => {
          root.unmount();
        });
      }
    }
    document.body.innerHTML = '';
  });

  beforeEach(() => {
    useChatStore.setState({ settings: htmlPreviewSettings({}) });
  });

  it('非豁免语言 + 正文结构 → 降级为文本段落（无 pre、内容逐字保留）', async () => {
    const body = ['## 一、现状分析', '', '1. 第一条说明', '2. 第二条说明'].join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-ts">{body}</code>
      </MdPre>,
    );

    expect(container.querySelector('[data-md-prose-fallback]')).toBeTruthy();
    expect(container.querySelector('pre')).toBeNull();
    expect(container.querySelector('.md-code-block')).toBeNull();
    // 只改外观、不改内容：正文逐字保留
    expect(container.textContent).toContain('一、现状分析');
    expect(container.textContent).toContain('第一条说明');
    expect(container.textContent).toContain('第二条说明');
  });

  it.each(['markdown', 'md', 'text', 'diff', 'mermaid', 'html'])(
    '豁免语言 %s → 保持代码卡/图表，不降级',
    async (lang) => {
      const body = ['## 标题', '', '1. 第一条', '2. 第二条'].join('\n');
      const { container } = await mount(
        <MdPre>
          <code className={`language-${lang}`}>{body}</code>
        </MdPre>,
      );
      expect(container.querySelector('[data-md-prose-fallback]')).toBeNull();
    },
  );

  it('裸围栏（lang 为空）+ ASCII 示意图 → 保持代码卡，不降级（等宽对齐守卫）', async () => {
    const body = ['┌────────────┐', '│ 🐋 选手 A  │', '└────────────┘'].join('\n');
    const { container } = await mount(
      <MdPre>
        <code>{body}</code>
      </MdPre>,
    );
    expect(container.querySelector('[data-md-prose-fallback]')).toBeNull();
    expect(container.querySelector('.md-code-block')).toBeTruthy();
    expect(container.querySelector('pre')?.textContent).toContain('选手 A');
  });

  it('裸围栏（lang 为空）+ 报告行集合 → 降级为文本段落（验证摘要不再渲染成「代码」卡）', async () => {
    // 用户报障原文（会话 60dfb146 回合 15）：三行验证摘要被渲染成标题为「代码」的代码卡。
    const body = ['测试：55 passed (8 files)', 'typecheck：node / web / mobile 三组全部零错误', 'scope:check：0 越界'].join('\n');
    const { container } = await mount(
      <MdPre>
        <code>{body}</code>
      </MdPre>,
    );
    expect(container.querySelector('[data-md-prose-fallback]')).toBeTruthy();
    expect(container.querySelector('.md-code-block')).toBeNull();
    expect(container.querySelector('pre')).toBeNull();
    // 只改外观、不改内容：逐字保留
    expect(container.textContent).toContain('测试：55 passed (8 files)');
    expect(container.textContent).toContain('scope:check：0 越界');
  });

  it('真代码块（含代码味内容，无正文结构）→ 保持代码卡，不降级', async () => {
    const body = ['function f(): void {', '  const a = 1;', '  return;', '}'].join('\n');
    const { container } = await mount(
      <MdPre>
        <code className="language-ts">{body}</code>
      </MdPre>,
    );
    expect(container.querySelector('[data-md-prose-fallback]')).toBeNull();
    expect(container.querySelector('.md-code-block')).toBeTruthy();
    expect(container.querySelector('pre')?.textContent).toContain('function f');
  });
});
