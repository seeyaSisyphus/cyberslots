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

  it('方括号节点文本含未引号英文括号时，自动补引号后成功渲染', async () => {
    const code = [
      'graph TD',
      '  WT[Worktree 任务完成] --> Choice{用户交互选择}',
      '  Choice --> WorkingTree[主目录文件变动 (Working Copy)]',
    ].join('\n');
    mermaidMock.parse.mockImplementation(async (source: string) => {
      if (source.includes('WorkingTree[主目录文件变动 (Working Copy)]')) {
        throw new Error('Parse error');
      }
      return undefined;
    });
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">normalized-ok</text></svg>',
    });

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

    // 原图失败后，第二次用「自动补引号」的源码解析成功
    expect(mermaidMock.parse).toHaveBeenCalledTimes(2);
    expect(mermaidMock.parse).toHaveBeenLastCalledWith(
      expect.stringContaining('WorkingTree["主目录文件变动 (Working Copy)"]'),
    );
    expect(host.textContent).toContain('normalized-ok');
    expect(host.querySelector('.md-mermaid-failed')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('未加引号且含冒号/括号的 subgraph 标题，自动补引号后成功渲染', async () => {
    const code = [
      'graph TD',
      '  WS[Workspace 复合工作区] --> Sub1[子应用 A]',
      '',
      '  subgraph 模式 A: 单子应用局部隔离 (80% 任务)',
      '    Sub1 --> WT_A[临时 Worktree]',
      '  end',
    ].join('\n');
    mermaidMock.parse.mockImplementation(async (source: string) => {
      if (source.includes('subgraph 模式 A: 单子应用局部隔离 (80% 任务)')) {
        throw new Error('Parse error');
      }
      return undefined;
    });
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">subgraph-ok</text></svg>',
    });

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

    // 原图失败后，第二次用「subgraph 标题补引号」的源码解析成功
    expect(mermaidMock.parse).toHaveBeenCalledTimes(2);
    expect(mermaidMock.parse).toHaveBeenLastCalledWith(
      expect.stringContaining('subgraph mmd_sg_3["模式 A: 单子应用局部隔离 (80% 任务)"]'),
    );
    expect(host.textContent).toContain('subgraph-ok');
    expect(host.querySelector('.md-mermaid-failed')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });

  it('节点文本内嵌套方括号时，自动补引号后成功渲染', async () => {
    const code = [
      'graph TD',
      '  E -->|有活跃会话| F[直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])]',
    ].join('\n');
    mermaidMock.parse.mockImplementation(async (source: string) => {
      if (source.includes('F[直接定位到该活跃会话')) {
        throw new Error('Parse error');
      }
      return undefined;
    });
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">nested-bracket-ok</text></svg>',
    });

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

    // 应识别到真正的结束括号，而不是内层 [新建对话] 的 ]
    expect(mermaidMock.parse).toHaveBeenCalledTimes(2);
    expect(mermaidMock.parse).toHaveBeenLastCalledWith(
      expect.stringContaining('F["直接定位到该活跃会话<br/>(顶栏轻提示: 已定位到当前项目 · [新建对话])"]'),
    );
    expect(host.textContent).toContain('nested-bracket-ok');
    expect(host.querySelector('.md-mermaid-failed')).toBeNull();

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
