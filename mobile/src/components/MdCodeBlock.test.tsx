/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { PublicSettings } from '../rpc/protocol';

import { MdFenceScope, MdStreamingContext } from './mdFence';
import MdPre from './MdCodeBlock';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore, translate, type MobileMsgKey } from '../i18n';

/** i18n key -> 当前语言文案（key 未落地时 translate 回退为 key 本身，断言两端同源）。 */
function label(key: string): string {
  return translate(key as MobileMsgKey);
}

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

// 沙箱探测（htmlPreviewSandbox）真实实现要等 800ms 超时（jsdom 不执行 srcdoc 沙箱
// 脚本），且整页只探一次：单测直接钉死结果 —— 预览卡片只按「沙箱是否被强制」
// 这一位决定收尾文档是否放行作者脚本。
const probeState = vi.hoisted(() => ({ result: true }));
vi.mock('./htmlPreviewSandbox', () => ({
  SANDBOX_PROBE_SOURCE: 'cs-sandbox-probe',
  probeSandboxEnforced: () => Promise.resolve(probeState.result),
}));
describe('MdCodeBlock & mdFence 移动端代码块与折叠', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });

  it('短代码（<=阈值）不触发自动折叠', async () => {
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 10 } as unknown as PublicSettings });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const shortCode = 'line 1\nline 2\nline 3';

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`ts\n${shortCode}\n\`\`\``}>
          <MdPre>
            <code className="language-ts">{shortCode}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const block = host.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(false);
    // 底部没有展开更多行按钮
    expect(host.textContent).not.toContain('展开剩余');

    await act(async () => root.unmount());
    host.remove();
  });

  it('长代码（>阈值）触发自动折叠，点击展开按钮后展开全部', async () => {
    useI18nStore.getState().setLocale('zh');
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 5 } as unknown as PublicSettings });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`ts\n${lines}\n\`\`\``}>
          <MdPre>
            <code className="language-ts">{lines}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const block = host.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    expect(block?.classList.contains('can-collapse')).toBe(true);

    const pre = host.querySelector('pre');
    // 折叠高度 = calc(阈值 × 1lh + 13px)（1lh 由浏览器按 pre 真实行盒解析）
    expect(pre?.style.maxHeight).toBe('calc(5lh + 13px)');
    // 折叠态 DOM 保留全部行（仅被 maxHeight 裁剪）—— 块内 Ctrl+A / 框选不得丢行（契约 64）
    expect(pre?.textContent).toContain('line 15');
    expect(host.textContent).toContain('展开剩余 10 行');

    // 点击底部展开按钮
    const bottomBtn = block?.querySelector(':scope > button:last-child') as HTMLButtonElement;
    expect(bottomBtn).toBeTruthy();
    await act(async () => {
      bottomBtn.click();
    });

    // 展开后 maxHeight 移除，文案变为「折叠代码」
    expect(pre?.style.maxHeight).toBe('');
    expect(host.textContent).toContain('折叠代码');

    await act(async () => root.unmount());
    host.remove();
  });

  it('裸围栏（code 无 className）也要正常渲染，不被空块过滤吞掉', async () => {
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    // react-markdown 对裸 ``` 围栏产出的 <code> 没有 className
    const ascii = '┌ TopRails 上卡 ─┐\n│ QueuePanel     │\n└────────────────┘';

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`\n${ascii}\n\`\`\``}>
          <MdPre>
            <code>{ascii}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const block = host.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    // 语言标签回退为「代码」，正文完整渲染
    expect(host.textContent).toContain('代码');
    expect(host.querySelector('pre')?.textContent).toContain('QueuePanel');

    await act(async () => root.unmount());
    host.remove();
  });

  it('存在未闭合围栏时禁用自动折叠', async () => {
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 5 } as unknown as PublicSettings });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`ts\n${lines}`}>
          <MdPre>
            <code className="language-ts">{lines}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const block = host.querySelector('.md-code-block');
    expect(block).toBeTruthy();
    // 禁用折叠
    expect(block?.classList.contains('can-collapse')).toBe(false);

    await act(async () => root.unmount());
    host.remove();
  });

  it('流式期间长代码不折叠，且结束后不补折（避免行数越阈值时高度跳变）', async () => {
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 5 } as unknown as PublicSettings });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join('\n');

    await act(async () => {
      root.render(
        <MdStreamingContext.Provider value={true}>
          <MdFenceScope text={`\`\`\`ts\n${lines}\n\`\`\``}>
            <MdPre>
              <code className="language-ts">{lines}</code>
            </MdPre>
          </MdFenceScope>
        </MdStreamingContext.Provider>,
      );
    });
    expect(host.querySelector('.md-code-block')?.classList.contains('can-collapse')).toBe(false);

    await act(async () => {
      root.render(
        <MdStreamingContext.Provider value={false}>
          <MdFenceScope text={`\`\`\`ts\n${lines}\n\`\`\``}>
            <MdPre>
              <code className="language-ts">{lines}</code>
            </MdPre>
          </MdFenceScope>
        </MdStreamingContext.Provider>,
      );
    });
    // 同一代码块实例在流式期已首帧冻结，流式结束不突然折叠。
    expect(host.querySelector('.md-code-block')?.classList.contains('can-collapse')).toBe(false);

    await act(async () => root.unmount());
    host.remove();
  });
});

describe('MdCodeBlock HTML 预览集成（手机端）', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    MockIntersectionObserver.instances = [];
    vi.stubGlobal('IntersectionObserver', MockIntersectionObserver);
    probeState.result = true;
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  });

  it('完整 html 文档默认进预览：无 pre / 有 iframe，图标按钮一键切回源码', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const doc = '<!doctype html><html><body><h1>Hi</h1></body></html>';

    await act(async () => {
      root.render(
        <MdFenceScope text={'```html\n' + doc + '\n```'}>
          <MdPre>
            <code className="language-html">{doc}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });
    await act(async () => {
      MockIntersectionObserver.instances.at(-1)?.fire(true);
    });

    expect(host.querySelector('pre')).toBeNull();
    const frame = host.querySelector('iframe');
    expect(frame).toBeTruthy();
    expect(frame?.getAttribute('sandbox')).toBe('allow-scripts');

    const toSource = host.querySelector(
      'button[aria-label="' + label('htmlPreviewShowSource') + '"]',
    ) as HTMLButtonElement | null;
    expect(toSource).toBeTruthy();
    await act(async () => {
      toSource?.click();
    });

    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('pre')?.textContent).toContain('Hi');

    await act(async () => root.unmount());
    host.remove();
  });

  it('html 片段默认仍是代码块，头部 Eye 图标按钮一键切预览', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const frag = '<div class="card">hi</div>';

    await act(async () => {
      root.render(
        <MdFenceScope text={'```html\n' + frag + '\n```'}>
          <MdPre>
            <code className="language-html">{frag}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    expect(host.querySelector('pre')).toBeTruthy();
    expect(host.querySelector('iframe')).toBeNull();

    const eye = host.querySelector(
      'button[aria-label="' + label('htmlPreviewShowPreview') + '"]',
    ) as HTMLButtonElement | null;
    expect(eye).toBeTruthy();
    await act(async () => {
      eye?.click();
    });
    await act(async () => {
      MockIntersectionObserver.instances.at(-1)?.fire(true);
    });

    expect(host.querySelector('iframe')).toBeTruthy();
    expect(host.querySelector('pre')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('tsx 等非 html 语言不出现预览入口', async () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const code = '<div className="x">hi</div>';

    await act(async () => {
      root.render(
        <MdFenceScope text={'```tsx\n' + code + '\n```'}>
          <MdPre>
            <code className="language-tsx">{code}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    expect(host.querySelector('pre')).toBeTruthy();
    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('button[aria-label="' + label('htmlPreviewShowPreview') + '"]')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('设置关闭 htmlPreviewEnabled 后完整文档也只出代码块', async () => {
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20, htmlPreviewEnabled: false } as unknown as PublicSettings });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);
    const doc = '<!doctype html><html><body><h1>Hi</h1></body></html>';

    await act(async () => {
      root.render(
        <MdFenceScope text={'```html\n' + doc + '\n```'}>
          <MdPre>
            <code className="language-html">{doc}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    expect(host.querySelector('iframe')).toBeNull();
    expect(host.querySelector('pre')?.textContent).toContain('Hi');
    expect(host.querySelector('button[aria-label="' + label('htmlPreviewShowPreview') + '"]')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });
});

/**
 * 兜底自检（prose 降级）—— 与桌面端 `MdCodeBlock.test.tsx` 的
 * 「MdCodeBlock 兜底自检（桌面端 · 与手机端同构）」分组**断言同一组语义**
 * （用例名与断言口径刻意写成同构，便于逐条对照）；判据唯一真源是
 * `@shared/mdFence` 的 `shouldRenderCodeBlockAsProse`（双端共用）。
 */
describe('MdCodeBlock 兜底自检（手机端 · 与桌面端同构）', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ settings: { codeCollapseThreshold: 20 } as unknown as PublicSettings });
  });

  /** 与桌面端同构的渲染助手。 */
  async function renderBlock(lang: string, body: string): Promise<{ host: HTMLDivElement; root: ReturnType<typeof createRoot> }> {
    const h = document.createElement('div');
    document.body.appendChild(h);
    const r = createRoot(h);
    await act(async () => {
      r.render(
        <MdFenceScope text={lang ? `\`\`\`${lang}\n${body}\n\`\`\`` : `\`\`\`\n${body}\n\`\`\``}>
          <MdPre>
            <code className={lang ? `language-${lang}` : undefined}>{body}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });
    return { host: h, root: r };
  }

  it('非豁免语言 + 正文结构 → 降级为文本段落（无 pre、内容逐字保留）', async () => {
    const body = ['## 一、现状分析', '', '1. 第一条说明', '2. 第二条说明'].join('\n');
    const { host, root } = await renderBlock('ts', body);

    expect(host.querySelector('[data-md-prose-fallback]')).toBeTruthy();
    expect(host.querySelector('pre')).toBeNull();
    expect(host.querySelector('.md-code-block')).toBeNull();
    // 只改外观、不改内容：正文逐字保留
    expect(host.textContent).toContain('一、现状分析');
    expect(host.textContent).toContain('第一条说明');
    expect(host.textContent).toContain('第二条说明');

    await act(async () => root.unmount());
    host.remove();
  });

  for (const lang of ['markdown', 'md', 'text', 'diff', 'mermaid', 'html']) {
    it(`豁免语言 ${lang} → 保持代码卡/图表，不降级`, async () => {
      const body = ['## 标题', '', '1. 第一条', '2. 第二条'].join('\n');
      const { host, root } = await renderBlock(lang, body);
      expect(host.querySelector('[data-md-prose-fallback]')).toBeNull();
      await act(async () => root.unmount());
      host.remove();
    });
  }

  it('裸围栏（lang 为空）+ ASCII 示意图 → 保持代码卡，不降级（等宽对齐守卫）', async () => {
    const body = ['┌────────────┐', '│ 🐋 选手 A  │', '└────────────┘'].join('\n');
    const { host, root } = await renderBlock('', body);
    expect(host.querySelector('[data-md-prose-fallback]')).toBeNull();
    expect(host.querySelector('.md-code-block')).toBeTruthy();
    expect(host.querySelector('pre')?.textContent).toContain('选手 A');
    await act(async () => root.unmount());
    host.remove();
  });

  it('裸围栏（lang 为空）+ 报告行集合 → 降级为文本段落（验证摘要不再渲染成「代码」卡）', async () => {
    // 用户报障原文（会话 60dfb146 回合 15）：三行验证摘要被渲染成标题为「代码」的代码卡。
    const body = ['测试：55 passed (8 files)', 'typecheck：node / web / mobile 三组全部零错误', 'scope:check：0 越界'].join('\n');
    const { host, root } = await renderBlock('', body);
    expect(host.querySelector('[data-md-prose-fallback]')).toBeTruthy();
    expect(host.querySelector('.md-code-block')).toBeNull();
    expect(host.querySelector('pre')).toBeNull();
    // 只改外观、不改内容：逐字保留
    expect(host.textContent).toContain('测试：55 passed (8 files)');
    expect(host.textContent).toContain('scope:check：0 越界');
    await act(async () => root.unmount());
    host.remove();
  });

  it('真代码块（含代码味内容，无正文结构）→ 保持代码卡，不降级', async () => {
    const body = ['function f(): void {', '  const a = 1;', '  return;', '}'].join('\n');
    const { host, root } = await renderBlock('ts', body);
    expect(host.querySelector('[data-md-prose-fallback]')).toBeNull();
    expect(host.querySelector('.md-code-block')).toBeTruthy();
    expect(host.querySelector('pre')?.textContent).toContain('function f');
    await act(async () => root.unmount());
    host.remove();
  });
});
