// @vitest-environment jsdom
/**
 * EngineCliVersionSection 渲染回归 —— 钉住三条呈现纪律：
 *  ① 只对 `outdated` / `delegated` 给升级按钮；`ahead`（抢先通道）**绝不**给
 *     （点了必然「版本未变」）；
 *  ② 不可升级的引擎（原生安装 / 非 npm 全局根 / 源码树）如实展示原因，不是把按钮藏起来；
 *  ③ 升级失败**就地**展示详情且不自动消失（配重试）。
 *
 * 渲染方式沿用本仓惯例（raw createRoot + container.textContent 断言，
 * 见 SettingsSubagents.scope.test.tsx）；**卸载必须调 root.unmount()** ——
 * 只清空 document.body 会让 vitest 记 unhandled error（packGate 事故）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EngineCliVersionInfo, EngineCliVersionsSnapshot } from '@shared/types';
import { EngineCliVersionSection } from './EngineCliVersionSection';
import { useChatStore } from '../store/chatStore';

let container: HTMLDivElement;
let root: Root;

const base = (over: Partial<EngineCliVersionInfo>): EngineCliVersionInfo => ({
  engine: 'kimi',
  state: 'current',
  channel: 'npm',
  ...over,
});

let updateMock: ReturnType<typeof vi.fn>;
let cancelMock: ReturnType<typeof vi.fn>;

function installApi(snap: EngineCliVersionsSnapshot): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    engineCliVersionsGet: vi.fn(async () => snap),
    engineCliUpdate: updateMock,
    engineCliUpdateCancel: cancelMock,
    onEngineCliUpdateDone: vi.fn(() => () => undefined),
  };
}

/** 渲染并等首次 IPC 落定（组件在 effect 里拉快照）。 */
async function renderSection(): Promise<string> {
  await act(async () => {
    root.render(<EngineCliVersionSection />);
  });
  return document.body.textContent ?? '';
}

/** 点某个文本的按钮（原生 click 派发，兼容 act 环境）。 */
async function clickText(text: string): Promise<void> {
  const btn = [...document.body.querySelectorAll('button')].find((b) => (b.textContent ?? '').includes(text));
  if (!btn) throw new Error(`button not found: ${text}`);
  await act(async () => {
    btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  });
}

/** npm「升级」按钮是否存在 —— **按按钮判定而非文本**：区块提示语里本来就含「升级」
 *  二字，用 textContent 判会永远命中。注意：delegated 行是「检查并更新」，不在此列。 */
function hasUpdateButton(): boolean {
  return [...container.querySelectorAll('button')].some((b) => (b.textContent ?? '').trim() === '升级');
}

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  updateMock = vi.fn(async () => ({ ok: true, engine: 'kimi' }));
  cancelMock = vi.fn(async () => true);
  const state = useChatStore.getState();
  useChatStore.setState({
    ...state,
    settings: { ...(state.settings ?? {}), language: 'zh' },
    refreshEngineConfigs: (async () => ({})) as never,
  } as never);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('EngineCliVersionSection：状态呈现', () => {
  it('outdated → 显示 当前 → 最新 + 升级按钮', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '0.40.1', latest: '2.1.1', package: '@moonshot-ai/kimi-code' })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('0.40.1');
    expect(text).toContain('2.1.1');
    expect(text).toContain('可更新');
    expect(text).toContain('升级');
    expect(text).toContain('1 个可更新');
  });

  it('ahead（本机领先 latest）不给升级按钮 —— 否则点了必然「版本未变」', async () => {
    installApi({
      versions: [base({ engine: 'claude', state: 'ahead', current: '2.2.0', latest: '2.1.286' })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('领先 latest');
    expect(hasUpdateButton()).toBe(false);
  });

  it('current 不给升级按钮', async () => {
    installApi({ versions: [base({ engine: 'codex', state: 'current', current: '1.0.0', latest: '1.0.0' })], updating: [], queued: [] });
    const text = await renderSection();
    expect(text).toContain('已是最新');
    expect(hasUpdateButton()).toBe(false);
  });

  it('unmanaged 如实展示原因（原生安装）且无按钮', async () => {
    installApi({
      versions: [
        base({ engine: 'antigravity', state: 'unmanaged', channel: 'native', reason: '原生安装分发，本程序不代为升级' }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('无法自动升级');
    expect(text).toContain('原生安装分发，本程序不代为升级');
    expect(hasUpdateButton()).toBe(false);
  });

  it('dsh 不出现在区块里（未发稳定版，本功能不纳入）', async () => {
    installApi({
      versions: [
        base({ engine: 'kimi', state: 'current', current: '1.0.0', latest: '1.0.0' }),
        // 即便主进程哪天误把 dsh 塞进来，也必须不渲染出「升级」按钮。
        base({ engine: 'dsh', state: 'unknown' }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('DeepSeek Harness');
    expect(hasUpdateButton()).toBe(false);
  });

  it('delegated（原生/PATH 自带更新器）→ 给「检查并更新」入口，弹窗如实说明由更新器决定', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp-rpc',
          state: 'delegated',
          channel: 'native',
          current: '18.2.8',
          updateMethod: 'self',
          updateCommand: '"C:/Users/x/AppData/Local/omp/omp.exe" update',
          anchorEntry: 'C:/Users/x/AppData/Local/omp/omp.exe',
        }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('可委托更新');
    // 不是 npm 链路的「升级」按钮，而是显式的委托入口。
    expect(hasUpdateButton()).toBe(false);
    await clickText('检查并更新');
    const dialogEl = document.querySelector('[role="dialog"]');
    const dialog = dialogEl?.textContent ?? '';
    expect(dialog).toContain('更新器');
    expect(dialog).toContain('引擎自带更新器');
    expect(dialog).toContain('由更新器决定');
    expect(dialog).toContain('目标位置');
    expect(dialog).toContain('C:/Users/x/AppData/Local/omp/omp.exe');
    expect(dialog).toContain('将执行');
    expect(dialog).toContain('update');
    expect(dialog).toContain('运行引擎自带的更新器');
    // 标签与值必须成对出现，避免「路径只是碰巧出现在命令行」的假绿。
    const rowTexts = [...(dialogEl?.querySelectorAll('div') ?? [])].map((d) => d.textContent ?? '');
    expect(rowTexts.some((t) => t.includes('更新器') && t.includes('引擎自带更新器'))).toBe(true);
    expect(
      rowTexts.some((t) => t.includes('目标位置') && t.includes('C:/Users/x/AppData/Local/omp/omp.exe')),
    ).toBe(true);
    // 未确认前不得调用（破坏性操作绝不误放行）。
    expect(updateMock).not.toHaveBeenCalled();
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledWith('omp-rpc');
  });

  it('delegated PATH 无锚点时，目标位置显示 PATH 解析说明（不是「—」）', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp-rpc',
          state: 'delegated',
          channel: 'path',
          current: '18.2.8',
          updateMethod: 'self',
          updateCommand: 'omp update',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('检查并更新');
    const dialog = document.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(dialog).toContain('PATH 解析（命令名）');
  });

  it('updating 中的引擎显示升级中且不可重复点', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: ['kimi'],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('升级中');
    expect(hasUpdateButton()).toBe(false);
  });

  it('锚定路径可见（让用户看清升的是哪一份）', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'outdated',
          current: '1.0.0',
          latest: '2.0.0',
          anchorEntry: 'C:/npm-global/node_modules/@moonshot-ai/kimi-code/dist/main.mjs',
        }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('C:/npm-global/node_modules/@moonshot-ai/kimi-code/dist/main.mjs');
  });

  it('queued 中的引擎显示「排队中」+ 说明 + 取消入口，且无升级按钮', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: ['kimi'],
    });
    const text = await renderSection();
    expect(text).toContain('排队中');
    expect(text).toContain('回合结束后自动升级');
    expect(text).toContain('取消排队');
    expect(hasUpdateButton()).toBe(false);
  });

  it('点「取消排队」调用 cancel IPC', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: ['kimi'],
    });
    await renderSection();
    await clickText('取消排队');
    expect(cancelMock).toHaveBeenCalledWith('kimi');
  });
});

describe('EngineCliVersionSection：升级交互', () => {
  it('点升级先弹确认框（包名/目标位置/将执行命令），确认后才调用', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'outdated',
          current: '0.40.1',
          latest: '2.1.1',
          package: '@moonshot-ai/kimi-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    const text = document.body.textContent ?? '';
    expect(text).toContain('升级引擎 CLI');
    expect(text).toContain('@moonshot-ai/kimi-code');
    expect(text).toContain('C:/npm-global');
    expect(text).toContain('npm install -g --prefix');
    // 未确认前不得调用（破坏性操作绝不误放行）。
    expect(updateMock).not.toHaveBeenCalled();
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledWith('kimi');
  });

  it('取消不调用', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('取消');
    expect(updateMock).not.toHaveBeenCalled();
  });

  it('升级失败 → 就地展示详情且不自动消失（配重试）', async () => {
    updateMock.mockResolvedValueOnce({ ok: false, engine: 'kimi', code: 'npm-failed', message: 'npm ERR! EPERM' });
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    const text = container.textContent ?? '';
    expect(text).toContain('升级失败');
    expect(text).toContain('npm ERR! EPERM');
    expect(text).toContain('重试');
  });

  it('失败卡「重试」先打开确认弹窗，不直接再跑更新器', async () => {
    updateMock
      .mockResolvedValueOnce({ ok: false, engine: 'kimi', code: 'npm-failed', message: 'npm ERR! EPERM' })
      .mockResolvedValueOnce({ ok: true, engine: 'kimi' });
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledTimes(1);
    await clickText('重试');
    // 只打开确认弹窗，不直接调用。
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(document.body.textContent ?? '').toContain('升级引擎 CLI');
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledTimes(2);
  });

  it('重算后发现已最新（not-outdated）→ 中性收口，不挂红色失败卡', async () => {
    updateMock.mockResolvedValueOnce({
      ok: false,
      engine: 'omp-rpc',
      code: 'not-outdated',
      message: '该引擎已是最新版本',
    });
    installApi({
      versions: [base({ engine: 'omp-rpc', state: 'delegated', channel: 'native', current: '18.2.8' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('检查并更新');
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledWith('omp-rpc');
    const text = container.textContent ?? '';
    expect(text).not.toContain('升级失败');
  });

  it('忙 → 主进程回 queued，**不报错**，重拉后显示排队中', async () => {
    updateMock.mockResolvedValueOnce({ ok: false, queued: true, engine: 'kimi', blockers: 2 });
    installApi({
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    // 重拉后主进程会回 queued 快照；让第二次 engineCliVersionsGet 返回排队态。
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet =
      vi.fn(async () => ({
        versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
        updating: [],
        queued: ['kimi'],
      }));
    await clickText('升级');
    await clickText('确认升级');
    const text = container.textContent ?? '';
    // 入队不是失败：不得出现失败卡片；重拉后必须显示排队中。
    expect(text).not.toContain('升级失败');
    expect(text).toContain('排队中');
    expect(text).toContain('取消排队');
  });
});
