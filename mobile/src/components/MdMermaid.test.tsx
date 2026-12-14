/**
 * @vitest-environment jsdom
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import MdPre from './MdCodeBlock';
import { MdFenceScope } from './mdFence';
import { SessionIdContext } from './sessionScope';
import { useI18nStore } from '../i18n';
import { setJumpLockActive } from '../services/jumpLockSignal';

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

  it('渲染成功后出现放大按钮，点击打开灯箱并注入底色 svg，✕ 关闭', async () => {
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

    const zoomBtn = host.querySelector<HTMLButtonElement>('button[aria-label="放大查看"]');
    expect(zoomBtn).toBeTruthy();

    await act(async () => {
      zoomBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    // 灯箱经 portal 挂 document.body（契约 55 顶层提升），断言查 body
    const img = document.body.querySelector<HTMLImageElement>('img');
    expect(img).toBeTruthy();
    const PREFIX = 'data:image/svg+xml;charset=utf-8,';
    expect(img!.src.startsWith(PREFIX)).toBe(true);
    const decoded = decodeURIComponent(img!.src.slice(PREFIX.length));
    // 透明底图表必须垫上底色矩形（--bg-panel），且图形本体完整保留
    expect(decoded).toContain('<rect width="100%" height="100%"');
    expect(decoded.indexOf('<rect width="100%"')).toBeLessThan(decoded.indexOf('<text'));
    expect(decoded).toContain('<text x="10" y="30">ok</text>');

    const closeBtn = document.body.querySelector<HTMLButtonElement>('button[aria-label="关闭"]');
    expect(closeBtn).toBeTruthy();
    await act(async () => {
      closeBtn!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    // 灯箱有 180ms 离场动画（useEnterLeave），等它走完再断言消失
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 240));
    });
    expect(document.body.querySelector('img')).toBeNull();

    await act(async () => root.unmount());
    host.remove();
  });


  /**
   * 定位事务（jump lock）独占滚动容器写入权：图表异步渲染完成后的 scrollTop 补偿
   * 必须让位 —— 它会腰斩在途 smooth scroll（「只滑一半」的根因）。
   *
   * 几何替身：`.session-scroll` 高 400、内容高 4000（maxScroll=3600），图表块在内容
   * 坐标 1000 处、视口上方长高 300px。补偿本应写 scrollTop += 300（真实行为，见
   * 第二个用例）；锁生效期间必须一次都不写。
   */
  function mountChartInScroller(): { host: HTMLDivElement; root: ReturnType<typeof createRoot>; scroller: HTMLElement; writes: number[] } {
    const host = document.createElement('div');
    document.body.appendChild(host);
    const scroller = document.createElement('div');
    scroller.className = 'session-scroll';
    host.appendChild(scroller);
    let top = 1200; // 视口已在离底位置：wasAtBottom=false，补偿路径成立
    const writes: number[] = [];
    Object.defineProperty(scroller, 'scrollTop', {
      configurable: true,
      get: () => top,
      set: (v: number) => {
        writes.push(v);
        top = v;
      },
    });
    Object.defineProperty(scroller, 'scrollHeight', { configurable: true, get: () => 4000 });
    Object.defineProperty(scroller, 'clientHeight', { configurable: true, get: () => 400 });
    scroller.getBoundingClientRect = (): DOMRect => ({ top: 0, bottom: 400, height: 400, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) }) as DOMRect;

    const root = createRoot(scroller);
    return { host, root, scroller, writes };
  }

  /**
   * 图表块的几何替身。**必须在 render 之前装**：捕获快照（captureShift）与补偿
   * （useLayoutEffect）都发生在渲染期，装晚了那次 effect 已经跑完、writes 永远是 0。
   *
   * 用 MutationObserver 在 `.md-code-block`（MdMermaid 自己的根，mermaid 分支下
   * MdPre 直接返回 MdMermaid、不再套自己的外壳，故全树只有这一个）一出现时就地
   * 定义几何：它在 captureShift（异步 IIFE 的微任务）之前生效。
   */
  function installChartGeometry(host: HTMLElement): void {
    const patch = (el: HTMLElement): void => {
      let reads = 0;
      // 首次读取 = 渲染前快照高度 200；其后 = 渲染后 500（异步长高 300）
      const heightNow = (): number => (++reads === 1 ? 200 : 500);
      Object.defineProperty(el, 'offsetHeight', { configurable: true, get: heightNow });
      el.getBoundingClientRect = (): DOMRect => {
        const h = heightNow();
        return { top: -200, bottom: -200 + h, height: h, left: 0, right: 0, width: 0, x: 0, y: 0, toJSON: () => ({}) } as DOMRect;
      };
    };
    const existing = host.querySelector<HTMLElement>('.md-code-block');
    if (existing) {
      patch(existing);
      return;
    }
    const mo = new MutationObserver(() => {
      const el = host.querySelector<HTMLElement>('.md-code-block');
      if (!el) return;
      patch(el);
      mo.disconnect();
    });
    mo.observe(host, { childList: true, subtree: true });
  }

  it('定位事务进行中：图表渲染完成后的滚动补偿让位，不写 scrollTop', async () => {
    mermaidMock.parse.mockResolvedValue(undefined);
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">ok</text></svg>',
    });
    const code = 'flowchart LR\n  A --> B';
    const { host, root, writes } = mountChartInScroller();

    setJumpLockActive(true); // 定位飞行中
    try {
      installChartGeometry(host); // 必须在 render 前装：快照与补偿都发生在渲染期
      await act(async () => {
        root.render(
          <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
            <MdPre>
              <code className="language-mermaid">{code}</code>
            </MdPre>
          </MdFenceScope>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      // 锁生效：图表撑高引起的补偿一次都不能写（写了就是腰斩在途 smooth scroll）
      expect(writes).toEqual([]);
    } finally {
      setJumpLockActive(false);
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('无定位事务时：图表渲染完成后的滚动补偿照常执行（让位不吞掉正常补偿）', async () => {
    mermaidMock.parse.mockResolvedValue(undefined);
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">ok</text></svg>',
    });
    const code = 'flowchart LR\n  A --> B';
    const { host, root, writes } = mountChartInScroller();
    setJumpLockActive(false);
    try {
      installChartGeometry(host); // 必须在 render 前装（同上）
      await act(async () => {
        root.render(
          <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
            <MdPre>
              <code className="language-mermaid">{code}</code>
            </MdPre>
          </MdFenceScope>,
        );
      });
      await act(async () => { await Promise.resolve(); });
      // 反向守卫：补偿本体必须仍然生效（否则「让位」就变成了功能删除）
      expect(writes.length).toBeGreaterThan(0);
      expect(writes[writes.length - 1]).toBeGreaterThan(1200);
    } finally {
      await act(async () => root.unmount());
      host.remove();
    }
  });

  it('双会话 .session-scroll 共存时按 sessionId 隔离：SideChat 持锁不阻断主会话 Mermaid 滚动补偿', async () => {
    mermaidMock.parse.mockResolvedValue(undefined);
    mermaidMock.render.mockResolvedValue({
      svg: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 200 100"><text x="10" y="30">ok</text></svg>',
    });
    const code = 'flowchart LR\n  A --> B';
    const main = mountChartInScroller();
    const side = mountChartInScroller();

    setJumpLockActive(true, 'side-owner', 'br-mmd');
    try {
      installChartGeometry(main.host);
      installChartGeometry(side.host);
      await act(async () => {
        main.root.render(
          <SessionIdContext.Provider value="main-mmd">
            <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
              <MdPre>
                <code className="language-mermaid">{code}</code>
              </MdPre>
            </MdFenceScope>
          </SessionIdContext.Provider>,
        );
        side.root.render(
          <SessionIdContext.Provider value="br-mmd">
            <MdFenceScope text={`\`\`\`mermaid\n${code}\n\`\`\``}>
              <MdPre>
                <code className="language-mermaid">{code}</code>
              </MdPre>
            </MdFenceScope>
          </SessionIdContext.Provider>,
        );
      });
      await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
      });

      // SideChat 自身持锁让位；主会话（未被锁定）Mermaid 高度补偿正常执行
      expect(side.writes).toEqual([]);
      expect(main.writes.length).toBeGreaterThan(0);
      expect(main.writes[main.writes.length - 1]).toBeGreaterThan(1200);
    } finally {
      setJumpLockActive(false, 'side-owner');
      await act(async () => {
        main.root.unmount();
        side.root.unmount();
      });
      main.host.remove();
      side.host.remove();
    }
  });
});
