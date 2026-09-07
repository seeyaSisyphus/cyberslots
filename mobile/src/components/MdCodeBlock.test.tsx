/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it } from 'vitest';
import type { PublicSettings } from '../rpc/protocol';

import { hasUnclosedFence, MdFenceScope, MdStreamingContext } from './mdFence';
import MdPre from './MdCodeBlock';
import { useRemoteStore } from '../store/remoteStore';
import { useI18nStore } from '../i18n';

describe('MdCodeBlock & mdFence 移动端代码块与折叠', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
  });

  it('hasUnclosedFence 正确检测未闭合与闭合的围栏', () => {
    expect(hasUnclosedFence('```ts\nconst a = 1;\n```')).toBe(false);
    expect(hasUnclosedFence('```ts\nconst a = 1;')).toBe(true);
    expect(hasUnclosedFence('~~~js\nconsole.log(1);\n~~~')).toBe(false);
    expect(hasUnclosedFence('~~~js\nconsole.log(1);')).toBe(true);
    expect(hasUnclosedFence('普通文本没有任何围栏')).toBe(false);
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
    expect(pre?.style.maxHeight).toBe('103px');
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
