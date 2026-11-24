// @vitest-environment jsdom
/**
 * EngineCliVersionSection 渲染回归 —— 钉住四条呈现纪律：
 *  ① 只对 `outdated` / `delegated` 给升级按钮；`ahead`（抢先通道）**绝不**给
 *     （点了必然「版本未变」）；
 *  ② 不可升级的引擎（原生安装 / 非 npm 全局根 / 源码树）如实展示原因，不是把按钮藏起来；
 *  ③ 升级失败**就地**展示详情且不自动消失（配重试）；
 *  ④ 进度/取消/续传：字节可观测时画进度条与速度/ETA；取消排队要立刻重拉快照；
 *     失败卡不能被慢速版本重拉挡住；分片保留时给「继续下载」。
 *  ⑤ 检查态按作用域收敛：标题栏「检查更新」= 全表「检查中」；升级/排队收尾后的重拉
 *     **只让被操作的那一行**进入检查态，其余行保留读数（用户报障：升一个引擎全表「检查中」）。
 *
 * 渲染方式沿用本仓惯例（raw createRoot + container.textContent 断言，
 * 见 SettingsSubagents.scope.test.tsx）；**卸载必须调 root.unmount()** ——
 * 只清空 document.body 会让 vitest 记 unhandled error（packGate 事故）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {
  EngineCliUpdateProgress,
  EngineCliUpdateResult,
  EngineCliVersionInfo,
  EngineCliVersionsSnapshot,
} from '@shared/types';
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
/** 组件注册的进度监听器（主进程推送的模拟入口）。 */
let progressListeners: Array<(p: EngineCliUpdateProgress) => void> = [];
/** 组件注册的终态监听器（直接升级/排队收口的主进程推送）。 */
let doneListeners: Array<(r: EngineCliUpdateResult) => void> = [];

function installApi(snap: EngineCliVersionsSnapshot): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    engineCliVersionsGet: vi.fn(async () => snap),
    engineCliUpdate: updateMock,
    engineCliUpdateCancel: cancelMock,
    onEngineCliUpdateDone: vi.fn((listener: (r: EngineCliUpdateResult) => void) => {
      doneListeners.push(listener);
      return () => {
        doneListeners = doneListeners.filter((l) => l !== listener);
      };
    }),
    onEngineCliUpdateProgress: vi.fn((listener: (p: EngineCliUpdateProgress) => void) => {
      progressListeners.push(listener);
      return () => {
        progressListeners = progressListeners.filter((l) => l !== listener);
      };
    }),
  };
}

/** 模拟主进程推一条升级终态（act 包住，等 React 落地）。 */
async function emitDone(result: EngineCliUpdateResult): Promise<void> {
  await act(async () => {
    for (const listener of doneListeners) listener(result);
  });
}

/** 模拟主进程推一条进度（act 包住，等 React 落地）。 */
async function emitProgress(p: EngineCliUpdateProgress): Promise<void> {
  await act(async () => {
    for (const listener of progressListeners) listener(p);
  });
}

function progressOf(over: Partial<EngineCliUpdateProgress>): EngineCliUpdateProgress {
  return {
    engine: 'omp',
    phase: 'downloading',
    startedAt: Date.now(),
    updatedAt: Date.now(),
    ...over,
  };
}

/** 渲染并等首次 IPC 落定（组件在 effect 里拉快照）。 */
async function renderSection(): Promise<string> {
  await act(async () => {
    root.render(<EngineCliVersionSection />);
  });
  return document.body.textContent ?? '';
}

/** 让下一次 engineCliVersionsGet 挂起，返回放行函数 —— 用于断言「检查更新」的中间态。
 *  挂起期间组件保持 checkingAll=true，正是用户点完按钮、主进程还在探测的那几秒。 */
function holdNextGet(): { release: (snap: EngineCliVersionsSnapshot) => void } {
  let release: (snap: EngineCliVersionsSnapshot) => void = () => undefined;
  const pending = new Promise<EngineCliVersionsSnapshot>((res) => {
    release = res;
  });
  (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet =
    vi.fn(() => pending);
  return { release };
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
  progressListeners = [];
  doneListeners = [];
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
        base({ engine: 'dsh', state: 'unmanaged', channel: 'native', reason: '原生安装分发，本程序不代为升级' }),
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

  it('not-installed / unknown / check-failed 三种状态分开呈现', async () => {
    installApi({
      versions: [
        base({ engine: 'pi', state: 'not-installed', channel: 'unknown' }),
        base({ engine: 'dsh', state: 'unknown', channel: 'unknown' }),
        base({
          engine: 'codex',
          state: 'check-failed',
          channel: 'npm',
          current: '0.171.0',
          reason: '已安装，更新检查失败（HTTP 401）',
        }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('未安装');
    expect(text).toContain('状态未知');
    expect(text).toContain('0.171.0');
    expect(text).toContain('更新检查失败');
    expect(text).toContain('已安装，更新检查失败（HTTP 401）');
    expect(text).not.toContain('未检测到');
    expect(hasUpdateButton()).toBe(false);
  });

  it('快照仍报 unmanaged 但 installed=false → 以安装态改判 not-installed，并去掉原因小字', async () => {
    installApi({
      versions: [
        base({
          engine: 'dsh',
          state: 'unmanaged',
          channel: 'path',
          reason: '未探到版本（当前经 PATH 解析），无法确认安装状态',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await act(async () => {
      root.render(
        <EngineCliVersionSection statusOf={(id) => (id === 'dsh' ? { installed: false } : {})} />,
      );
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('未安装');
    expect(text).not.toContain('无法自动升级');
    expect(text).not.toContain('无法确认安装状态');
    expect(hasUpdateButton()).toBe(false);
  });

  it('delegated（原生/PATH 自带更新器）→ 给「检查并更新」入口，弹窗如实说明由更新器决定', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp',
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
    expect(text).toContain('检查并更新');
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
    expect(updateMock).toHaveBeenCalledWith('omp');
  });

  it('更新器明说已最新 → 行内给回执（否则点完界面毫无变化）', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp',
          state: 'delegated',
          channel: 'native',
          current: '18.2.8',
          updateMethod: 'self',
          updateCommand: '"C:/Users/x/AppData/Local/omp/omp.exe" update',
        }),
      ],
      updating: [],
      queued: [],
    });
    updateMock.mockResolvedValueOnce({
      ok: true,
      engine: 'omp',
      from: '18.2.8',
      to: '18.2.8',
    });
    await renderSection();
    await clickText('检查并更新');
    await clickText('确认升级');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('更新器已执行，版本仍为 18.2.8（未报告新版本）');
    // 回执是中性提示，不能借「失败」的样式表达。
    expect(text).not.toContain('升级失败');
  });

  it('delegated PATH 无锚点时，目标位置显示 PATH 解析说明（不是「—」）', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp',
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

  it('升级中：按字节渲染进度条与速度/ETA，直连时标注「直连续传」', async () => {
    installApi({
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' })],
      updating: ['omp'],
      queued: [],
    });
    await renderSection();
    const received = 100 * 1024 * 1024;
    const total = 224_254_976;
    await emitProgress(
      progressOf({
        via: 'direct',
        receivedBytes: received,
        totalBytes: total,
        bytesPerSec: 250_000,
        etaMs: 8 * 60_000,
      }),
    );
    const text = document.body.textContent ?? '';
    expect(text).toContain('下载中');
    expect(text).toContain('直连下载');
    expect(text).toContain(`${Math.floor((received / total) * 100)}%`);
    expect(text).toContain('MB');
    expect(text).toContain('剩余约 8 分');
    expect(document.querySelector('[role="progressbar"]')).not.toBeNull();
    // 取消入口必须常驻（15 分钟级动作不能没有退路）。
    expect([...document.body.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('取消升级'))).toBe(true);
  });

  it('排队中的升级被 flush 起来（收到进度）→ 行切到升级中并显示进度', async () => {
    installApi({
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' })],
      updating: [],
      queued: ['omp'],
    });
    await renderSection();
    expect(document.body.textContent ?? '').toContain('排队中');
    await emitProgress(
      progressOf({ via: 'direct', receivedBytes: 10 * 1024 * 1024, totalBytes: 100 * 1024 * 1024 }),
    );
    const text = document.body.textContent ?? '';
    expect(text).toContain('下载中');
    expect(text).not.toContain('排队中');
  });

  it('取消排队后立即重拉快照，行回到可升级', async () => {
    const first: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: ['kimi'],
    };
    const second: EngineCliVersionsSnapshot = { ...first, queued: [] };
    installApi(first);
    let call = 0;
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi.fn(
      async () => (call++ === 0 ? first : second),
    );
    await renderSection();
    expect(document.body.textContent ?? '').toContain('排队中');
    await clickText('取消排队');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent ?? '').not.toContain('排队中');
    expect(hasUpdateButton()).toBe(true);
  });

  it('升级失败：失败卡立即出现，不被慢速版本重拉挡住', async () => {
    const first: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: [],
    };
    updateMock.mockResolvedValueOnce({ ok: false, engine: 'kimi', code: 'download-failed', message: 'boom' });
    installApi(first);
    let call = 0;
    // 第二次（升级后的重拉）永不返回：失败卡必须在它之前出现。
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi.fn(
      async () => {
        call++;
        if (call === 1) return first;
        return new Promise(() => undefined);
      },
    );
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(document.body.textContent ?? '').toContain('boom');
  });

  it('没有 total 时不编造百分比（不确定态）', async () => {
    installApi({
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' })],
      updating: ['omp'],
      queued: [],
    });
    await renderSection();
    await emitProgress(progressOf({ phase: 'preparing' }));
    const text = document.body.textContent ?? '';
    expect(text).toContain('准备中');
    expect(text).not.toMatch(/\d+%/);
  });

  it('取消：中性提示（不标红「升级失败」），分片保留时给「继续下载」', async () => {
    updateMock.mockResolvedValueOnce({
      ok: false,
      engine: 'omp',
      code: 'cancelled',
      message: '已取消升级（已下载部分已保留，可继续）',
      resumable: true,
      partialBytes: 100 * 1024 * 1024,
      totalBytes: 224_254_976,
    });
    installApi({
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('已取消');
    expect(text).not.toContain('升级失败');
    expect(text).toContain('继续下载');
  });

  it('失败且分片已保留 → 「继续下载」+ 已下载字节，而不是只能重试', async () => {
    updateMock.mockResolvedValueOnce({
      ok: false,
      engine: 'omp',
      code: 'download-failed',
      message: 'network reset',
      resumable: true,
      partialBytes: 200 * 1024 * 1024,
      totalBytes: 224_254_976,
    });
    installApi({
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('升级失败');
    expect(text).toContain('network reset');
    expect(text).toContain('继续下载');
    expect(text).toContain('已下载');
  });

  it('可续传形态：确认弹窗明确提示「断点续传」（慢网下用户才敢点）', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp',
          state: 'outdated',
          channel: 'native',
          current: '18.2.8',
          latest: '18.12.6',
          updateMethod: 'self',
          updateCommand: '"C:/Users/x/AppData/Local/omp/omp.exe" update',
          anchorEntry: 'C:/Users/x/AppData/Local/omp/omp.exe',
          resumable: true,
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    const dialog = document.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(dialog).toContain('断点续传');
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

  it('升级终态事件到达 → 立即摘掉「升级中」、清进度并把读数推到 res.to', async () => {
    const running: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'omp', state: 'outdated', channel: 'npm-bun', current: '18.8.7', latest: '18.12.6' })],
      updating: ['omp'],
      queued: [],
    };
    installApi(running);
    let call = 0;
    // 第二次（终态后的重拉）故意挂起：行必须由事件本身就地收尾，不能等它返回。
    const get = vi.fn(async () => {
      call++;
      if (call === 1) return running;
      return new Promise<EngineCliVersionsSnapshot>(() => undefined);
    });
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = get;
    await renderSection();
    // 真实升级会先收到进度；终态必须把进度一起清掉，否则 isUpdating 仍为 true。
    await emitProgress(progressOf({ engine: 'omp', phase: 'downloading', receivedBytes: 1, totalBytes: 10 }));
    expect(document.body.textContent ?? '').toContain('升级中');
    await emitDone({ ok: true, engine: 'omp', from: '18.8.7', to: '18.12.6' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('升级中');
    expect(text).not.toContain('下载中');
    expect(text).toContain('18.12.6');
    // 终态后的重拉必须 force：否则会 join 升级期间的在途读取。
    expect(get).toHaveBeenCalledWith(true);
  });

  it('终态事件后重拉在途 → 失败卡可见、重试禁用；重拉完成即解锁', async () => {
    const running: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: ['kimi'],
      queued: [],
    };
    installApi(running);
    let call = 0;
    let resolveGet!: (s: EngineCliVersionsSnapshot) => void;
    const pending = new Promise<EngineCliVersionsSnapshot>((resolve) => {
      resolveGet = resolve;
    });
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi.fn(
      async () => {
        call++;
        if (call === 1) return running;
        return pending;
      },
    );
    await renderSection();
    expect(hasUpdateButton()).toBe(false);
    await emitDone({ ok: false, engine: 'kimi', code: 'npm-failed', message: 'boom' });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    // 失败原因必须立刻可见；重拉在途只锁按钮，不藏卡。
    expect(text).not.toContain('升级中');
    expect(text).toContain('boom');
    const retry = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '重试');
    expect(retry).not.toBeUndefined();
    expect((retry as HTMLButtonElement).disabled).toBe(true);
    expect(hasUpdateButton()).toBe(false);
    await act(async () => {
      resolveGet({ ...running, updating: [] });
      await pending;
    });
    const retryAfter = [...document.querySelectorAll('button')].find((b) => (b.textContent ?? '').trim() === '重试');
    expect((retryAfter as HTMLButtonElement).disabled).toBe(false);
  });

  it('本实例升级成功 → 立即显示新版本并锁住入口（不用等重拉）', async () => {
    const before: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' })],
      updating: [],
      queued: [],
    };
    installApi(before);
    updateMock.mockResolvedValueOnce({ ok: true, engine: 'kimi', from: '1.0.0', to: '2.0.0' });
    let call = 0;
    // 重拉挂起：乐观收尾必须自己把版本推上去，不能等它。
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi.fn(
      async () => {
        call++;
        if (call === 1) return before;
        return new Promise<EngineCliVersionsSnapshot>(() => undefined);
      },
    );
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).toContain('2.0.0');
    expect(text).not.toContain('升级中');
    expect(hasUpdateButton()).toBe(false);
  });

  it('锚定路径可见（收进渠道徽标提示，让用户看清升的是哪一份）', async () => {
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
    await renderSection();
    const el = container.querySelector('[title*="C:/npm-global/node_modules/@moonshot-ai/kimi-code"]');
    expect(el, '渠道徽标应携带锚定路径提示').not.toBeNull();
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

  it('点击检查更新时，标题区只在按钮内展示一个 loading（行级「检查中」另算）', async () => {
    let resolveGet: (snap: EngineCliVersionsSnapshot) => void = () => {};
    const pendingGet = new Promise<EngineCliVersionsSnapshot>((res) => {
      resolveGet = res;
    });
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '1.0.0', latest: '1.0.0' })],
      updating: [],
      queued: [],
    });
    const testWin = window as unknown as { cyberslots: { engineCliVersionsGet: unknown } };
    testWin.cyberslots.engineCliVersionsGet = vi
      .fn()
      .mockReturnValueOnce(Promise.resolve({ versions: [base({ engine: 'kimi', state: 'current', current: '1.0.0', latest: '1.0.0' })], updating: [], queued: [] }))
      .mockReturnValueOnce(pendingGet);

    await renderSection();
    const titleDiv = container.querySelector('[data-settings-section-title]');
    expect(titleDiv).not.toBeNull();
    await clickText('检查更新');
    const svgsInTitle = titleDiv?.querySelectorAll('svg') ?? [];
    expect(svgsInTitle.length).toBe(1);
    const btn = titleDiv?.querySelector('button');
    expect(btn?.contains(svgsInTitle[0]!)).toBe(true);
    await act(async () => {
      resolveGet({ versions: [base({ engine: 'kimi', state: 'current', current: '1.0.0', latest: '1.0.0' })], updating: [], queued: [] });
    });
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
      engine: 'omp',
      code: 'not-outdated',
      message: '该引擎已是最新版本',
    });
    installApi({
      versions: [base({ engine: 'omp', state: 'delegated', channel: 'native', current: '18.2.8' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('检查并更新');
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledWith('omp');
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
    const queueWin = window as unknown as { cyberslots: { engineCliVersionsGet: unknown } };
    queueWin.cyberslots.engineCliVersionsGet = vi.fn(async () => ({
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

describe('EngineCliVersionSection：多列水平严格对齐网格结构', () => {
  it('每一行均采用统一的 5 列 Grid 结构，移除多余下钻箭头且缺少路径时仍严格保留占位列防止错位', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'current',
          current: '2.4.1',
          latest: '2.4.1',
          channel: 'npm',
          anchorEntry: 'C:/Program Files/nodejs/node_modules/kimi',
        }),
        base({
          engine: 'pi',
          state: 'unknown',
          current: undefined,
          latest: undefined,
          channel: 'unknown',
          anchorEntry: undefined,
        }),
        base({
          engine: 'claude',
          state: 'delegated',
          current: '2.1.263',
          latest: undefined,
          channel: 'path',
          anchorEntry: undefined,
        }),
      ],
      updating: [],
      queued: [],
    });

    await renderSection();
    const gridRows = container.querySelectorAll(
      'div[class*="grid-cols-[20px_minmax(0,1fr)_124px_64px_156px]"]',
    );
    expect(gridRows.length).toBe(3);

    gridRows.forEach((row) => {
      // 必须严格拥有 5 个直接子元素对应 5 个列槽位
      expect(row.children.length).toBe(5);
      // 第 1 列：排序手柄定宽 20px 居中且无原生 title、无数字序号（契约 219 / 356）
      expect(row.children[0]?.className).toContain('w-[20px]');
      const handle = row.children[0]?.querySelector('[data-drag-handle]');
      expect(handle).not.toBeNull();
      expect(handle?.getAttribute('title')).toBeNull();
      expect(row.children[0]?.textContent).toBe('');
      // 第 2 列：图标与名称
      expect(row.children[1]?.querySelector('svg')).not.toBeNull();
      // 第 3 列：版本号定宽槽位
      expect(row.children[2]?.className).toContain('w-[124px]');
      // 第 4 列：渠道定宽槽位
      expect(row.children[3]?.className).toContain('w-[64px]');
      // 第 5 列：操作/状态区（定宽右对齐）
      expect(row.children[4]?.className).toContain('w-[156px]');
      expect(row.children[4]?.className).toContain('justify-end');
    });

    // kimi 行第 4 列：渠道徽标携带锚定路径
    expect(gridRows[0]?.children[3]?.querySelector('[title*="node_modules/kimi"]')).not.toBeNull();
    // pi 与 claude 行第 4 列：无路径但占位列不塌陷
    expect(gridRows[1]?.children[3]?.textContent).toBe('');
    // pi 第 5 列：本机版本无法确认 ≠ 确认未安装
    expect(gridRows[1]?.children[4]?.textContent).toContain('状态未知');
    // claude 第 5 列：收进 Tip 后只保留「检查并更新」主按钮，不再并排独立状态胶囊
    expect(gridRows[2]?.children[4]?.textContent).not.toContain('由更新器判断');
    expect(gridRows[2]?.children[4]?.querySelector('button')?.textContent).toContain('检查并更新');
  });
});

describe('EngineCliVersionSection：检查更新进行中', () => {
  it('首屏只拉一次快照 —— load 不得依赖 snap 自激重入', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '1.0.0', latest: '1.0.0' })],
      updating: [],
      queued: [],
    });
    const getMock = (window as unknown as { cyberslots: { engineCliVersionsGet: ReturnType<typeof vi.fn> } })
      .cyberslots.engineCliVersionsGet;
    await renderSection();
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    // 旧实现把 snap 放进 load 的依赖：setSnap 换引用 → effect 重跑 → 再请求，
    // 设置页会持续探测 CLI 并反复重渲染（真机 IPC 每次返回新对象）。
    expect(getMock).toHaveBeenCalledTimes(1);
  });

  it('首屏拉取快照在途（传入 order/statusOf）：各行显示「检查中」，绝不兜底显示「无法自动升级」', async () => {
    installApi({ versions: [], updating: [], queued: [] });
    const { release } = holdNextGet();
    await act(async () => {
      root.render(
        <EngineCliVersionSection
          order={['kimi', 'omp', 'codex']}
          statusOf={(id) => ({
            installed: true,
            version: id === 'kimi' ? '2.5.2' : id === 'omp' ? '18.18.6' : '0.167.0',
          })}
        />,
      );
    });
    const pendingText = document.body.textContent ?? '';
    expect((pendingText.match(/检查中/g) ?? []).length).toBe(3);
    expect(pendingText).not.toContain('无法自动升级');

    await act(async () => {
      release({
        versions: [
          base({ engine: 'kimi', state: 'current', current: '2.5.2', latest: '2.5.2' }),
          base({ engine: 'omp', state: 'outdated', current: '18.18.6', latest: '18.19.0' }),
          base({ engine: 'codex', state: 'current', current: '0.167.0', latest: '0.167.0' }),
        ],
        updating: [],
        queued: [],
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    const settledText = document.body.textContent ?? '';
    expect(settledText).not.toContain('检查中');
    expect(settledText).not.toContain('无法自动升级');
    expect(settledText).toContain('已是最新');
    expect(settledText).toContain('可更新');
  });

  it('检查在途：所有行显示「检查中」，收起上一轮的 unmanaged 结论 / 目标版本 / 可更新计数', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'unmanaged',
          channel: 'native',
          current: '0.9.0',
          reason: '原生安装分发，本程序不代为升级',
        }),
        base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    expect(document.body.textContent ?? '').toContain('无法自动升级');

    const { release } = holdNextGet();
    await clickText('检查更新');
    let text = document.body.textContent ?? '';
    expect(text).toContain('检查中');
    // 上一轮结论在检查期间必须全部收起（用户报障的原场景）。
    expect(text).not.toContain('无法自动升级');
    expect(text).not.toContain('原生安装分发');
    // 目标版本是「本轮待查」的结论，检查中不得提前展示。
    expect(text).not.toContain('18.12.6');
    expect(text).not.toContain('个可更新');
    // 检查中不得给出基于旧读数的写入口。
    expect(hasUpdateButton()).toBe(false);

    // 结算：not-installed / unknown 这些「没有版本号」的合法终态必须一次性恢复，
    // 不能被永久吞成「检查中」（旧实现的逐引擎 stable 判据就卡在这里）。
    await act(async () => {
      release({
        versions: [
          base({ engine: 'kimi', state: 'not-installed', channel: 'unknown' }),
          base({ engine: 'omp', state: 'unknown', channel: 'native', current: '18.2.8' }),
        ],
        updating: [],
        queued: [],
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    text = document.body.textContent ?? '';
    expect(text).not.toContain('检查中');
    expect(text).toContain('未安装');
    expect(text).toContain('状态未知');
    expect(text).not.toContain('未检测到');
  });

  it('检查失败（IPC reject）：清掉检查中，保留上一轮快照', async () => {
    installApi({
      versions: [
        base({ engine: 'kimi', state: 'unmanaged', channel: 'native', reason: '原生安装分发，本程序不代为升级' }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi.fn(
      async () => {
        throw new Error('boom');
      },
    );
    await clickText('检查更新');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('检查中');
    expect(text).toContain('无法自动升级');
  });

  it('检查在途：排队中的行优先显示「排队中」，其余行显示「检查中」', async () => {
    installApi({
      versions: [
        base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' }),
        base({ engine: 'omp', state: 'outdated', channel: 'native', current: '18.2.8', latest: '18.12.6' }),
      ],
      updating: [],
      queued: ['omp'],
    });
    await renderSection();
    expect(document.body.textContent ?? '').toContain('排队中');
    holdNextGet();
    await clickText('检查更新');
    const text = document.body.textContent ?? '';
    expect(text).toContain('排队中');
    expect(text).toContain('检查中');
  });

  it('升级终态后的重拉只让该行进入检查态，其余行保留读数（升一个引擎不得全表「检查中」）', async () => {
    updateMock.mockResolvedValueOnce({ ok: true, engine: 'kimi', from: '1.0.0', to: '2.0.0' });
    installApi({
      versions: [
        base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0', package: 'p', anchorRoot: 'C:/g' }),
        base({
          engine: 'omp',
          state: 'unmanaged',
          channel: 'native',
          current: '18.2.8',
          reason: '原生安装分发，本程序不代为升级',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    const { release } = holdNextGet();
    await clickText('升级');
    await clickText('确认升级');

    // 重拉在途：被升级的那一行是「校验中」，其余行必须保持原样 ——
    // 既不得变成「检查中」，也不得收起上一轮结论（真实报障）。
    let text = container.textContent ?? '';
    expect(text).not.toContain('检查中');
    expect(text).toContain('校验中');
    expect(text).toContain('无法自动升级');
    expect(text).toContain('原生安装分发');

    await act(async () => {
      release({
        versions: [
          base({ engine: 'kimi', state: 'current', current: '2.0.0', latest: '2.0.0' }),
          base({
            engine: 'omp',
            state: 'unmanaged',
            channel: 'native',
            current: '18.2.8',
            reason: '原生安装分发，本程序不代为升级',
          }),
        ],
        updating: [],
        queued: [],
      });
      await new Promise((r) => setTimeout(r, 0));
    });
    text = container.textContent ?? '';
    expect(text).not.toContain('校验中');
    expect(text).not.toContain('检查中');
    expect(text).toContain('已是最新');
  });

  it('并发重拉：旧请求的迟到响应不得覆盖新一轮快照', async () => {
    const first: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: [],
    };
    installApi(first);
    await renderSection();

    let resolveA: (v: EngineCliVersionsSnapshot) => void = () => undefined;
    let resolveB: (v: EngineCliVersionsSnapshot) => void = () => undefined;
    const pendingA = new Promise<EngineCliVersionsSnapshot>((res) => {
      resolveA = res;
    });
    const pendingB = new Promise<EngineCliVersionsSnapshot>((res) => {
      resolveB = res;
    });
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi
      .fn()
      .mockReturnValueOnce(pendingA)
      .mockReturnValueOnce(pendingB);

    // A：用户点「检查更新」；B：升级终态后的强制重拉（由 emitDone 触发）。
    await clickText('检查更新');
    await emitDone({ ok: true, engine: 'kimi', from: '1.0.0', to: '2.0.0' });

    const fresh: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'current', current: '2.0.0', latest: '2.0.0' })],
      updating: [],
      queued: [],
    };
    await act(async () => {
      resolveB(fresh);
      await new Promise((r) => setTimeout(r, 0));
    });
    // A 比 B 晚返回，且带的是旧读数（1.0.0 可更新）：必须被请求代次检查丢弃。
    await act(async () => {
      resolveA(first);
      await new Promise((r) => setTimeout(r, 0));
    });
    const text = document.body.textContent ?? '';
    expect(text).not.toContain('1.0.0');
    expect(text).toContain('2.0.0');
  });
  it('未认证拦截给出两条路：「仍要升级」带 allowUncertified 重发一次，「暂不升级」只收起提示', async () => {
    updateMock.mockResolvedValue({
      ok: false,
      engine: 'kimi',
      from: '2.5.0',
      to: '2.5.2',
      code: 'uncertified',
      message: 'target not certified',
    } satisfies EngineCliUpdateResult);
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'outdated',
          current: '2.5.0',
          latest: '2.5.2',
          package: '@moonshot-ai/kimi-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    await clickText('确认升级');

    // 认证拦截不进「升级失败」卡，而是给出显式分叉：仍要升级 / 暂不升级。
    const afterBlock = document.body.textContent ?? '';
    expect(afterBlock).toContain('该版本未通过兼容认证');
    expect(afterBlock).toContain('仍要升级');
    expect(afterBlock).toContain('暂不升级');
    expect(updateMock).toHaveBeenCalledTimes(1);

    // 「暂不升级」= 选不做：只收提示，不写任何持久状态、不重发请求。
    await clickText('暂不升级');
    expect(document.body.textContent ?? '').not.toContain('该版本未通过兼容认证');
    expect(updateMock).toHaveBeenCalledTimes(1);

    // 再次点升级仍走同一道闸；确认后才能用显式放行位重发一次。
    updateMock.mockResolvedValue({ ok: false, engine: 'kimi', from: '2.5.0', to: '2.5.2', code: 'uncertified', message: 'x' } satisfies EngineCliUpdateResult);
    await clickText('升级');
    await clickText('确认升级');
    await clickText('仍要升级');
    expect(updateMock).toHaveBeenLastCalledWith('kimi', { allowUncertified: true });
  });
});

describe('EngineCliVersionSection：当前安装版本未认证徽标', () => {
  const BADGE = '当前版本未认证';
  /** 「目标版本被认证闸拦下」的拦截卡文案：新徽标绝不能复用（语义不同）。 */
  const BLOCKED_NOTICE = '该版本未通过兼容认证';

  it('当前版本已认证 → 不显示徽标', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '2.6.2', latest: '2.6.2' })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).not.toContain(BADGE);
  });

  it('当前版本不在清单 → 显示中性的「当前版本未认证」徽标，且不与拦截卡文案混用', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '2.5.0', latest: '2.5.0' })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain(BADGE);
    // 拦截卡说的是「目标版本被拦」，徽标说的是「已安装版本未认证」：词面必须分开。
    expect(text).not.toContain(BLOCKED_NOTICE);
    expect(BADGE).not.toContain(BLOCKED_NOTICE);
  });

  it('无认证体系的引擎 → 不显示徽标（全部真实引擎已建体系，用未登记 id 守分支）', async () => {
    // 8 个真实引擎全部有认证体系 —— 「无体系」这条分支
    // 只能用未登记 id 走同一张查表路径（不是造数据：判据本来就是「清单未命中」）。
    installApi({
      versions: [
        base({
          engine: 'unregistered-engine' as EngineCliVersionInfo['engine'],
          state: 'current',
          current: '1.0.0',
          latest: '1.0.0',
        }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).not.toContain(BADGE);
  });

  it('已建体系但当前版本未认证（dsh 0.1.0）→ 显示徽标', async () => {
    // 反向锚点：证明上一条的「不显示」不是因为「组件从不显示徽标」。
    installApi({
      versions: [base({ engine: 'dsh', state: 'current', current: '0.1.0', latest: '0.1.0' })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain(BADGE);
  });

  it('未安装 / current 缺失 → 不显示徽标（读不到 ≠ 未认证）', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'not-installed', channel: 'unknown', current: undefined })],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).not.toContain(BADGE);
  });

  it('dsh v0.2.2-rc.5（前导 v 规范化，认证清单为 0.2.2-rc.5）→ 不显示未认证徽标', async () => {
    installApi({
      versions: [base({ engine: 'dsh', state: 'current', current: 'v0.2.2-rc.5', latest: '0.2.2-rc.5' })],
      updating: [],
      queued: [],
    });
    expect(await renderSection()).not.toContain(BADGE);
  });

  it('dsh 0.2.2 缺预发布尾巴（与 0.2.2-rc.5 属不同构建）→ 显示未认证徽标', async () => {
    installApi({
      versions: [base({ engine: 'dsh', state: 'current', current: '0.2.2', latest: '0.2.2' })],
      updating: [],
      queued: [],
    });
    expect(await renderSection()).toContain(BADGE);
  });

  it('检查在途徽标常驻：它描述已安装版本，不是本轮待查结论', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '2.5.0', latest: '2.5.0' })],
      updating: [],
      queued: [],
    });
    await renderSection();
    expect(document.body.textContent ?? '').toContain(BADGE);

    holdNextGet();
    await clickText('检查更新');
    const text = document.body.textContent ?? '';
    // 检查期间状态徽标变「检查中」，但已安装版本的事实没变，徽标不得跟着收起。
    expect(text).toContain('检查中');
    expect(text).toContain(BADGE);
  });
});
