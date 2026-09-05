/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MdPre from './MdCodeBlock';
import { MdFenceScope } from './mdFence';
import { useI18nStore } from '../i18n';

const mermaidMock = vi.hoisted(() => ({
  initialize: vi.fn(),
  parse: vi.fn(),
  render: vi.fn(),
}));

vi.mock('mermaid', () => ({ default: mermaidMock }));

describe('MdMermaid 移动端图表渲染', () => {
  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    mermaidMock.initialize.mockClear();
    mermaidMock.parse.mockReset();
    mermaidMock.render.mockReset();
  });

  it('mermaid 围栏解析失败时回退为源码展示', async () => {
    mermaidMock.parse.mockRejectedValue(new Error('invalid mermaid'));
    const code = 'flowchart LR\n  A --> B';

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
          <MdPre>
            <code className="language-mermaid">{code}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const status = host.querySelector('.md-mermaid-status');
    expect(status).toBeTruthy();
    expect(status?.classList.contains('md-mermaid-failed')).toBe(true);
    expect(status?.textContent).toContain('mermaid 语法无法解析');
    expect(status?.querySelector('pre')?.textContent).toBe(code);
    expect(host.querySelector('.md-mermaid')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('mermaid 围栏渲染成功时注入 SVG，并显示导出按钮', async () => {
    mermaidMock.parse.mockResolvedValue(undefined);
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">ok</text></svg>',
    });
    const code = 'flowchart LR\n  A --> B';

    const host = document.createElement('div');
    document.body.appendChild(host);
    const root = createRoot(host);

    await act(async () => {
      root.render(
        <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
          <MdPre>
            <code className="language-mermaid">{code}</code>
          </MdPre>
        </MdFenceScope>,
      );
    });

    const chart = host.querySelector('.md-mermaid');
    expect(chart?.innerHTML).toContain('<svg');
    expect(host.textContent).toContain('ok');
    expect(host.querySelector('button[aria-label="导出 PNG 图片"]')).toBeTruthy();
    expect(host.querySelector('button[aria-label="导出 SVG 矢量图"]')).toBeTruthy();

    await act(async () => root.unmount());
    host.remove();
  });
});
