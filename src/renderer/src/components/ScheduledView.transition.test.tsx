// @vitest-environment jsdom
/**
 * ScheduledView 弹窗过渡动画与会话作用域锁定测试：
 * 1. 对话内专属定时任务弹窗在触发关闭（clickoutside/close/Esc）后，在 200ms 离场动画期间
 *    保持会话作用域锁定，任务列表不突变展开为全局全量列表，标题保持会话标题；
 * 2. 关闭操作立即安全清空 store 中的会话子状态，防止侧栏全局入口再次打开继承旧会话残留；
 * 3. 内存已有 cronTasks 缓存时打开弹窗，在异步对账期间直接展示既有列表，不退回 loading 骨架造成闪烁；
 * 4. TaskRow 开关使用精确的 transition-colors 与 transition-transform。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { CronTask, SessionMeta } from '@shared/types';
import { reset } from '../layers/layerStore';
import LayerRoot from '../layers/LayerRoot';
import { useChatStore } from '../store/chatStore';
import ScheduledView from './ScheduledView';

const roots: Root[] = [];
const containers: HTMLDivElement[] = [];

/** IPC 桥兜底：cronList 携带延迟返回，赋予测试对异步对账阶段的真实判别力 */
function stubBridge(delayMs = 0): void {
  const base: Record<string, unknown> = {
    cronList: async () => {
      if (delayMs > 0) {
        const { promise, resolve } = Promise.withResolvers<void>();
        setTimeout(resolve, delayMs);
        await promise;
      }
      return useChatStore.getState().cronTasks;
    },
    cronRunsList: async () => [],
    onCronChanged: () => () => undefined,
    onCronRunsChanged: () => () => undefined,
  };
  (window as unknown as { cyberslots: unknown }).cyberslots = new Proxy(base, {
    get: (target, key) => (key in target ? target[key as string] : async () => []),
  });
}

function sampleTask(id: string, name: string, sessionId?: string, enabled = true): CronTask {
  return {
    id,
    name,
    cron: '0 9 * * *',
    crons: ['0 9 * * *'],
    prompt: `prompt ${name}`,
    engine: 'codex',
    cwd: 'D:\\repo',
    sessionId,
    enabled,
    createdAt: Date.now(),
  };
}

function sampleSession(id: string, title: string): SessionMeta {
  return {
    id,
    title,
    engine: 'codex',
    cwd: 'D:\\repo',
    chatMode: 'work',
    modelId: 'm',
    permissionMode: 'default',
    planMode: false,
    status: 'idle',
    createdAt: Date.now(),
    updatedAt: Date.now(),
    pinned: false,
  };
}

async function renderModal(): Promise<HTMLElement> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  containers.push(container);
  const root = createRoot(container);
  roots.push(root);
  // 生产路径：App 先挂 window root，ScheduledView 打开后才挂 surface。
  await act(async () => {
    root.render(<LayerRoot scope="window" />);
  });
  await act(async () => {
    root.render(
      <>
        <LayerRoot scope="window" />
        <ScheduledView />
      </>,
    );
  });
  await act(async () => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setTimeout(resolve, 10);
    await promise;
  });
  // ScheduledView 走 window scope root / body portal；查询用 document.body。
  return document.body;
}

beforeEach(() => {
  reset();
  stubBridge(0);
  useChatStore.setState({
    cronOpen: false,
    cronTasks: [],
    cronRuns: [],
    cronListSessionId: null,
    cronAttachSessionId: null,
    cronEditTask: null,
    sessions: [],
  });
});

afterEach(async () => {
  for (const root of roots) {
    await act(async () => {
      root.unmount();
    });
  }
  roots.length = 0;
  for (const c of containers) c.remove();
  containers.length = 0;
});

describe('ScheduledView 弹窗过渡稳定性与动画防撕裂', () => {
  it('对话专属定时任务弹窗在离场动画期间保持会话作用域锁定，不暴涨为全局列表', async () => {
    const s1 = sampleSession('sess-1', '项目A对话');
    const s2 = sampleSession('sess-2', '项目B对话');
    const t1 = sampleTask('t1', '任务1-绑定项目A', 'sess-1', true);
    const t2 = sampleTask('t2', '任务2-绑定项目B', 'sess-2', false);
    const t3 = sampleTask('t3', '任务3-全局任务', undefined, false);

    useChatStore.setState({
      sessions: [s1, s2],
      cronTasks: [t1, t2, t3],
      cronOpen: true,
      cronListSessionId: 'sess-1',
    });

    const container = await renderModal();

    // 打开时：只渲染 sess-1 的任务（只有 t1），标题展示会话标题
    expect(container.textContent).toContain('任务1-绑定项目A');
    expect(container.textContent).not.toContain('任务2-绑定项目B');
    expect(container.textContent).not.toContain('任务3-全局任务');
    expect(container.textContent).toContain('项目A对话');

    // 模拟点击右上角关闭 X 按钮或 clickoutside
    const closeBtn = container.querySelector('button[aria-label="关闭"], button[aria-label="Close"]');
    expect(closeBtn).not.toBeNull();
    await act(async () => {
      (closeBtn as HTMLButtonElement).click();
    });

    // store 层面已立即清空，确保侧栏全局入口不继承旧会话
    expect(useChatStore.getState().cronOpen).toBe(false);
    expect(useChatStore.getState().cronListSessionId).toBeNull();

    // 但处于 200ms 离场动画阶段的弹窗视图依然牢牢锁定本会话，绝不突变为全局全量长列表！
    expect(container.textContent).toContain('任务1-绑定项目A');
    expect(container.textContent).not.toContain('任务2-绑定项目B');
    expect(container.textContent).not.toContain('任务3-全局任务');
    expect(container.textContent).toContain('项目A对话');
  });

  it('按 Esc 键关闭弹窗时同样立即清空会话子状态，防止侧栏全局入口继承旧会话', async () => {
    const s1 = sampleSession('sess-1', '项目A对话');
    const t1 = sampleTask('t1', '任务1', 'sess-1', true);

    useChatStore.setState({
      sessions: [s1],
      cronTasks: [t1],
      cronOpen: true,
      cronListSessionId: 'sess-1',
    });

    const container = await renderModal();
    expect(container.textContent).toContain('任务1');

    // 触发 Esc 键
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    });

    // Esc 关闭后 store 中的 cronListSessionId 被即刻清理
    expect(useChatStore.getState().cronOpen).toBe(false);
    expect(useChatStore.getState().cronListSessionId).toBeNull();
  });

  it('任务列表中已关闭任务开关使用精确的 transition-colors 与 transition-transform', async () => {
    const tDisabled = sampleTask('t-off', '已停用任务', undefined, false);
    useChatStore.setState({
      cronTasks: [tDisabled],
      cronOpen: true,
    });
    const container = await renderModal();

    // 开关按钮只过渡颜色，滑块圆点只过渡位移，杜绝初次挂载全局 transition 引起的闪动
    const toggleButton = container.querySelector('button.h-4.w-7');
    expect(toggleButton?.className).toContain('transition-colors');
    expect(toggleButton?.className.split(/\s+/)).not.toContain('transition');

    const toggleKnob = toggleButton?.querySelector('span.rounded-full');
    expect(toggleKnob).not.toBeNull();
    expect(toggleKnob?.className).toContain('transition-transform');
    expect(toggleKnob?.className).toContain('translate-x-0.5');
  });

  it('已有缓存任务时打开弹窗，在异步对账期间平滑展示既有列表，绝不退回 loading 骨架造成闪烁', async () => {
    // 桩配置 60ms 异步延迟，模拟真实 IPC 异步对账
    stubBridge(60);

    const tExisting = sampleTask('t-exist', '已有任务', undefined, true);
    useChatStore.setState({
      cronTasks: [tExisting],
      cronOpen: false,
    });

    const container = await renderModal();
    expect(container.querySelector('[data-layer-scope="window"]')).toBeNull();

    // 打开弹窗（立即触发 open 跳变，此时 loadCron 仍在 60ms 的在途网络中）
    await act(async () => {
      useChatStore.setState({ cronOpen: true });
    });

    // 在异步对账在途期间：直接呈现既有任务，绝无「正在读取计划任务...」或 loading 骨架遮蔽闪现
    expect(container.textContent).toContain('已有任务');
    expect(container.textContent).not.toContain('正在读取计划任务');
    expect(container.textContent).not.toContain('Loading scheduled tasks');

    // 等待后台对账平稳完成
    await act(async () => {
      const { promise, resolve } = Promise.withResolvers<void>();
      setTimeout(resolve, 80);
      await promise;
    });

    expect(container.textContent).toContain('已有任务');
  });

  it('root 路径：ScheduledView 落在 window root，带 data-layer-* 与内联 zIndex', async () => {
    useChatStore.setState({
      cronTasks: [sampleTask('t-root', '根路径任务', undefined, true)],
      cronOpen: true,
    });
    const container = await renderModal();
    const surface = container.querySelector('[data-layer-source="view.scheduled"]') as HTMLElement;
    const rootEl = container.querySelector('[data-layer-root="window"]') as HTMLElement;
    expect(surface).toBeTruthy();
    expect(rootEl).toBeTruthy();
    expect(surface.parentElement).toBe(rootEl);
    expect(surface.dataset.layerScope).toBe('window');
    expect(surface.dataset.layerPriority).toBe('40');
    expect(surface.dataset.layerLegacy).toBeUndefined();
    expect(surface.style.zIndex).toBe(
      String(40 * 100000 + Number(surface.dataset.layerSeq)),
    );
  });
});
