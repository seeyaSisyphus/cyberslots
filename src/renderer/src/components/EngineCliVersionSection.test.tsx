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
import { EngineCliVersionSection, resolveVerticalDragTarget, type DragRowSlot } from './EngineCliVersionSection';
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
let rollbackMock: ReturnType<typeof vi.fn>;
let cancelMock: ReturnType<typeof vi.fn>;
/** 组件注册的进度监听器（主进程推送的模拟入口）。 */
let progressListeners: Array<(p: EngineCliUpdateProgress) => void> = [];
/** 组件注册的终态监听器（直接升级/排队收口的主进程推送）。 */
let doneListeners: Array<(r: EngineCliUpdateResult) => void> = [];

function installApi(snap: EngineCliVersionsSnapshot): void {
  (window as unknown as { cyberslots: unknown }).cyberslots = {
    engineCliVersionsGet: vi.fn(async () => snap),
    engineCliUpdate: updateMock,
    engineCliRollback: rollbackMock,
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
  rollbackMock = vi.fn(async () => ({ ok: true, engine: 'kimi', action: 'rollback' }));
  cancelMock = vi.fn(async () => true);
  progressListeners = [];
  doneListeners = [];
  const state = useChatStore.getState();
  useChatStore.setState({
    ...state,
    compatAudit: null,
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

  it('ahead（本机领先 latest）不给升级按钮、使用警示态，并展示原因与「切换更新源」入口', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'ahead',
          current: '2.7.2',
          latest: '0.38.0',
          registry: 'https://nexus.corp.local/repository/npm-group',
          reason: '更新源（nexus.corp.local）报告的 latest 低于本机版本：通常是该源尚未同步新版本，不是本机装错。可更换更新源复核。',
        }),
      ],
      updating: [],
      queued: [],
    });
    const text = await renderSection();
    expect(text).toContain('领先 latest');
    expect(text).toContain('nexus.corp.local');
    expect(text).toContain('尚未同步新版本');
    expect(text).toContain('切换更新源');
    const badge = [...container.querySelectorAll('span')].find((el) => el.textContent === '领先 latest');
    expect(badge?.className).toContain('bg-warn');
    expect(badge?.className).not.toContain('bg-ok');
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

  it('重挂载：快照自带在途进度 → 不再只剩「升级中」，npm 通道显示日志量且不画百分比', async () => {
    // 用户实测：点升级后离开设置页再回来，只剩 Updating。进度是组件局部 state，
    // 必须靠快照的 `progress` 字段恢复（npm 通道是日志量，绝不能冒充下载百分比）。
    installApi({
      versions: [base({ engine: 'opencode', state: 'outdated', current: '2.4.1', latest: '2.4.3' })],
      updating: ['opencode'],
      queued: [],
      progress: {
        opencode: {
          engine: 'opencode',
          phase: 'installing',
          via: 'npm',
          receivedBytes: 12_288,
          startedAt: 1_700_000_000_000,
          updatedAt: 1_700_000_010_000,
        },
      },
    });
    const text = await renderSection();
    expect(text).toContain('安装中');
    expect(text).toContain('npm 安装');
    expect(text).toContain('npm 活动');
    expect(text).toContain('日志量');
    // 没有 totalBytes → 不确定态，不出现任何百分比读数。
    expect(document.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBeNull();
    // npm 安装阶段不给取消（主进程也拒绝），但阶段与活动必须可见。
    expect(text).toContain('升级中');
  });

  it('重挂载：快照带错过的失败终态 → 补回失败卡与原因（npm 超时不再无声消失）', async () => {
    // 用户实测：npm 超时后离开对话再回设置，只剩 Update 按钮、没有失败原因。
    installApi({
      versions: [base({ engine: 'opencode', state: 'outdated', current: '2.4.1', latest: '2.4.3' })],
      updating: [],
      queued: [],
      terminals: {
        opencode: {
          ok: false,
          engine: 'opencode',
          from: '2.4.1',
          to: '2.4.3',
          code: 'npm-failed',
          message: 'npm 安装 2 分钟无任何进展（无输出、npm 日志无新增），已中止。',
          rolledBack: true,
          endedAt: 1_700_000_020_000,
        },
      },
    });
    const text = await renderSection();
    expect(text).toContain('升级失败');
    expect(text).toContain('无任何进展');
    // 失败卡给重试入口（而不是只剩行尾的 Update）。
    expect([...document.body.querySelectorAll('button')].some((b) => (b.textContent ?? '').includes('重试'))).toBe(true);
  });

  it('已在本实例收尾的终态不因快照重放而重复挂卡', async () => {
    const terminal: EngineCliUpdateResult = {
      ok: false,
      engine: 'kimi',
      code: 'npm-failed',
      message: 'npm 安装超时',
      endedAt: 1_700_000_030_000,
    };
    const snap: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'kimi', state: 'outdated', current: '1.0.0', latest: '2.0.0' })],
      updating: [],
      queued: [],
      terminals: { kimi: terminal },
    };
    installApi(snap);
    await renderSection();
    // 事件先被本实例消费一次（applyTerminal 记账 endedAt）。
    await emitDone(terminal);
    // 再次 load 拿到同一条终态：不应重复 setFailures（不重复渲染/不抖动）。
    const before = document.body.textContent ?? '';
    await act(async () => {
      await Promise.resolve();
    });
    expect(document.body.textContent ?? '').toBe(before);
    expect(document.body.textContent ?? '').toContain('npm 安装超时');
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
    const spinnersInTitle = [...(titleDiv?.querySelectorAll('svg') ?? [])].filter((svg) =>
      svg.querySelector('.brand-sparkle'),
    );
    expect(spinnersInTitle.length).toBe(1);
    const checkBtn = [...(titleDiv?.querySelectorAll('button') ?? [])].find((b) =>
      (b.textContent ?? '').includes('检查更新'),
    );
    expect(checkBtn?.contains(spinnersInTitle[0]!)).toBe(true);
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
  it('方案 A：不再渲染「当前版本未认证」灰标，升级弹窗一步内联温和提示并直接升级', async () => {
    const beforeSnap: EngineCliVersionsSnapshot = {
      versions: [
        base({
          engine: 'claude',
          state: 'outdated',
          current: '2.1.331',
          latest: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    };
    const afterSnap: EngineCliVersionsSnapshot = {
      versions: [
        base({
          engine: 'claude',
          state: 'current',
          current: '2.1.335',
          latest: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
          rollbackTargets: [
            {
              version: '2.1.331',
              source: 'previous',
              method: 'npm',
              command: 'npm install -g --prefix "C:/npm-global" @anthropic-ai/claude-code@2.1.331',
            },
          ],
        }),
      ],
      updating: [],
      queued: [],
    };
    installApi(beforeSnap);
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi
      .fn()
      .mockResolvedValueOnce(beforeSnap)
      .mockResolvedValue(afterSnap);

    const listText = await renderSection();
    expect(listText).not.toContain('当前版本未认证');

    await clickText('升级');
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    const dialogText = dialog.textContent ?? '';
    expect(dialogText).toContain('2.1.335 高于最近实测版本');
    expect(dialogText).toContain('通常向下兼容');
    // 取消按钮带 data-autofocus（焦点绝不默认落在破坏性确认键上）。
    const cancelBtn = [...dialog.querySelectorAll('button')].find((b) => b.textContent?.trim() === '取消');
    expect(cancelBtn?.hasAttribute('data-autofocus')).toBe(true);

    updateMock.mockResolvedValue({ ok: true, engine: 'claude', from: '2.1.331', to: '2.1.335' });
    await clickText('确认升级');
    expect(updateMock).toHaveBeenCalledTimes(1);
    expect(updateMock).toHaveBeenCalledWith('claude');
    expect(document.body.textContent ?? '').not.toContain('该版本未通过兼容认证');
    // 升级至高于实测基线且具备 rollbackTargets 时给出反悔微条 + 快捷回退按钮。
    const afterText = document.body.textContent ?? '';
    expect(afterText).toContain('已升级至 v2.1.335');
    expect(afterText).toContain('回退到 v2.1.331');
  });

  it('方案 A：低于实测基线的目标版本（滞后镜像）不谎称「高于最近实测版本」', async () => {
    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'outdated',
          current: '2.1.100',
          latest: '2.1.200',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    expect(dialog.textContent ?? '').not.toContain('高于最近实测版本');
    expect(dialog.textContent ?? '').not.toContain('跨越了大版本');
  });

  it('方案 A：跨越主版本或曾从该版本回退时，在弹窗内给出琥珀风险提醒（仍一步到位）', async () => {
    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'outdated',
          current: '2.1.331',
          latest: '3.0.0',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    const majorDialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    expect(majorDialog.textContent ?? '').toContain('跨越了大版本');
    await clickText('取消');

    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'outdated',
          current: '2.1.331',
          latest: '2.1.335',
          rolledBackFrom: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
        }),
      ],
      updating: [],
      queued: [],
    });
    await clickText('检查更新');
    await clickText('升级');
    const retryDialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    expect(retryDialog.textContent ?? '').toContain('你曾从 2.1.335 回退');
  });
});

describe('EngineCliVersionSection：一键回退交互与样式', () => {
  it('常态无异常时回退按钮为 hover 显形（opacity-0 + group-hover/row:opacity-100），兼容异常时常驻中性微钮（不用红/警示色）', async () => {
    const onOpenEngine = vi.fn();
    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'current',
          current: '2.1.335',
          latest: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
          rollbackTargets: [
            {
              version: '2.1.331',
              source: 'previous',
              method: 'npm',
              command: 'npm install -g --prefix "C:/npm-global" @anthropic-ai/claude-code@2.1.331',
            },
          ],
        }),
      ],
      updating: [],
      queued: [],
    });
    await act(async () => {
      root.render(<EngineCliVersionSection onOpenEngine={onOpenEngine} />);
    });
    const btnNormal = document.body.querySelector<HTMLButtonElement>('[data-rollback-btn="claude"]');
    expect(btnNormal).not.toBeNull();
    expect(btnNormal!.className).toContain('h-5');
    expect(btnNormal!.className).toContain('w-5');
    expect(btnNormal!.className).toContain('opacity-0');
    expect(btnNormal!.className).toContain('group-hover/row:opacity-100');

    // 点击回退按钮不得冒泡触发行点击 onOpenEngine
    await act(async () => {
      btnNormal!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenEngine).not.toHaveBeenCalled();
    await clickText('取消');

    // 触发兼容异常后：回退图标切换为常驻中性微钮（opacity-100 + text-ink-soft），绝不挂红/警示色误导用户出错。
    await act(async () => {
      useChatStore.setState({
        compatAudit: {
          engines: {
            claude: [{ kind: 'unknown-event', detail: 'new.frame', count: 2, firstTs: 1, lastTs: 2 }],
          },
          logFile: '/tmp/compat.jsonl',
        },
      });
    });
    const btnCompat = document.body.querySelector<HTMLButtonElement>('[data-rollback-btn="claude"]');
    expect(btnCompat!.className).toContain('opacity-100');
    expect(btnCompat!.className).toContain('text-ink-soft');
    expect(btnCompat!.className).not.toContain('text-warn');
    expect(btnCompat!.className).not.toContain('text-err');
  });

  it('双回退目标（升级前版本 + 最近实测版本）在复用弹窗内支持 radiogroup 与键盘方向键切换并调用 engineCliRollback', async () => {
    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'current',
          current: '2.1.335',
          latest: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
          rollbackTargets: [
            {
              version: '2.1.334',
              source: 'previous',
              method: 'npm',
              command: 'npm install -g --prefix "C:/npm-global" @anthropic-ai/claude-code@2.1.334',
            },
            {
              version: '2.1.331',
              source: 'tested',
              method: 'npm',
              command: 'npm install -g --prefix "C:/npm-global" @anthropic-ai/claude-code@2.1.331',
            },
          ],
        }),
      ],
      updating: [],
      queued: [],
    });
    rollbackMock.mockResolvedValue({ ok: true, engine: 'claude', action: 'rollback', from: '2.1.335', to: '2.1.331' });
    await renderSection();

    const btn = document.body.querySelector<HTMLButtonElement>('[data-rollback-btn="claude"]')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    expect(dialog.querySelector('[role="radiogroup"]')).not.toBeNull();
    expect(dialog.textContent ?? '').toContain('回退引擎 CLI');
    expect(dialog.textContent ?? '').toContain('确认回退到 v2.1.334');

    // 通过 ArrowDown 键盘切换到第 2 项「最近实测版本」2.1.331
    const firstRadio = dialog.querySelector<HTMLButtonElement>('[role="radio"]')!;
    await act(async () => {
      firstRadio.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    });
    expect(dialog.textContent ?? '').toContain('确认回退到 v2.1.331');

    await clickText('确认回退到 v2.1.331');
    expect(rollbackMock).toHaveBeenCalledWith('claude', '2.1.331');
  });

  it('排队回退：快照 queuedRollingBack 呈现「自动回退」，且 5 秒内快速收口的终态事件不被误吞', async () => {
    const initial: EngineCliVersionsSnapshot = {
      versions: [
        base({
          engine: 'claude',
          state: 'current',
          current: '2.1.335',
          latest: '2.1.335',
          package: '@anthropic-ai/claude-code',
          anchorRoot: 'C:/npm-global',
          rollbackTargets: [
            {
              version: '2.1.331',
              source: 'previous',
              method: 'npm',
              command: 'npm install -g @anthropic-ai/claude-code@2.1.331',
            },
          ],
        }),
      ],
      updating: [],
      queued: [],
    };
    const queuedSnap: EngineCliVersionsSnapshot = {
      ...initial,
      queued: ['claude'],
      queuedRollingBack: ['claude'],
    };
    const doneSnap: EngineCliVersionsSnapshot = {
      versions: [base({ engine: 'claude', state: 'outdated', current: '2.1.331', latest: '2.1.335' })],
      updating: [],
      queued: [],
      queuedRollingBack: [],
    };
    installApi(initial);
    (window as unknown as { cyberslots: { engineCliVersionsGet: unknown } }).cyberslots.engineCliVersionsGet = vi
      .fn()
      .mockResolvedValueOnce(initial)
      .mockResolvedValueOnce(queuedSnap)
      .mockResolvedValue(doneSnap);
    rollbackMock.mockResolvedValue({ ok: false, queued: true, action: 'rollback', engine: 'claude', blockers: 1 });

    await renderSection();
    const btn = document.body.querySelector<HTMLButtonElement>('[data-rollback-btn="claude"]')!;
    await act(async () => {
      btn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    await clickText('确认回退到 v2.1.331');
    expect(document.body.textContent ?? '').toContain('回合结束后自动回退');

    // 1 秒后（< 5s）主进程推回真实终态事件：必须被正常消费，退出排队态。
    await emitDone({ ok: true, engine: 'claude', action: 'rollback', from: '2.1.335', to: '2.1.331' });
    const afterDone = document.body.textContent ?? '';
    expect(afterDone).not.toContain('回合结束后自动回退');
    expect(afterDone).toContain('2.1.331');
  });

  it('本地备份回退弹窗展示「本地备份瞬时恢复」且隐藏 npm 包名/更新源；无 rollbackTargets 不渲染回退按钮', async () => {
    installApi({
      versions: [
        base({
          engine: 'omp',
          state: 'current',
          current: '19.2.0',
          latest: '19.2.0',
          channel: 'native',
          anchorEntry: '/opt/omp/omp.exe',
          rollbackTargets: [
            {
              version: '19.1.1',
              source: 'previous',
              method: 'backup',
              backupPath: '/opt/omp/omp.exe.19.1.1.bak',
              command: '从本地备份恢复（/opt/omp/omp.exe.19.1.1.bak）',
            },
          ],
        }),
        base({ engine: 'kimi', state: 'current', current: '2.7.2', latest: '2.7.2' }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    expect(document.body.querySelector('[data-rollback-btn="kimi"]')).toBeNull();

    const ompBtn = document.body.querySelector<HTMLButtonElement>('[data-rollback-btn="omp"]')!;
    await act(async () => {
      ompBtn.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    const dialog = document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)')!;
    expect(dialog.textContent ?? '').toContain('本地备份瞬时恢复');
    expect(dialog.textContent ?? '').not.toContain('安装包');
    expect(dialog.textContent ?? '').not.toContain('更新源');
  });

  it('英文界面（契约 623）：列 5 状态徽标用 inline-block truncate + overflow-hidden 容器不碰撞相邻列', async () => {
    useChatStore.setState({
      ...useChatStore.getState(),
      settings: { ...(useChatStore.getState().settings ?? {}), language: 'en' },
    } as never);
    installApi({
      versions: [
        base({
          engine: 'claude',
          state: 'check-failed',
          current: '2.1.335',
          rollbackTargets: [
            {
              version: '2.1.331',
              source: 'previous',
              method: 'npm',
              command: 'npm install -g @anthropic-ai/claude-code@2.1.331',
            },
          ],
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    const badge = [...container.querySelectorAll('span')].find((s) => s.textContent === 'Update check failed');
    expect(badge).toBeDefined();
    expect(badge!.className).toContain('inline-block');
    expect(badge!.className).toContain('truncate');
    expect(badge!.parentElement?.className).toContain('overflow-hidden');
  });
});

describe('EngineCliVersionSection：独立更新源（npm registry）按需弹窗配置', () => {
  const activeDialog = (): HTMLElement | null =>
    document.body.querySelector<HTMLElement>('[role="dialog"]:not(.modal-scale-out)');

  const inputOf = (): HTMLInputElement => {
    const el = document.body.querySelector('#engine-cli-registry-input');
    if (!(el instanceof HTMLInputElement)) throw new Error('registry input not found');
    return el;
  };

  /** React 受控 input 在 jsdom 里改值需走原生 value setter + input 事件。 */
  const setInputValue = async (input: HTMLInputElement, value: string): Promise<void> => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      setter.call(input, value);
      input.dispatchEvent(new Event('input', { bubbles: true }));
    });
  };

  it('常态不显示逐行 npm 源 tag 与底部输入框；点标题栏「更新源」弹窗设置、剥尾斜杠落盘并强制重查', async () => {
    installApi({
      versions: [
        base({ engine: 'kimi', state: 'current', current: '2.7.2', latest: '2.7.2', registry: 'https://nexus.corp.local' }),
        base({ engine: 'codex', state: 'outdated', current: '0.171.0', latest: '0.172.0', registry: 'https://nexus.corp.local' }),
      ],
      updating: [],
      queued: [],
    });
    const curState = useChatStore.getState();
    useChatStore.setState({
      ...curState,
      settings: { ...(curState.settings ?? {}), language: 'zh', browserUse: { enabled: false } },
    } as never);
    const settingsSet = vi.fn(async (patch: { engineUpdateRegistry?: string }) => ({
      ...(useChatStore.getState().settings ?? {}),
      browserUse: { enabled: false },
      ...patch,
    }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.settingsSet = settingsSet;

    const text = await renderSection();
    const getMock = (window as unknown as { cyberslots: { engineCliVersionsGet: ReturnType<typeof vi.fn> } }).cyberslots.engineCliVersionsGet;
    expect(getMock).toHaveBeenCalledTimes(1);

    // 常态行内不重复展示 nexus.corp.local tag，页面也无常驻输入框
    expect(text).not.toContain('nexus.corp.local');
    expect(container.querySelector('input[type="text"]')).toBeNull();
    expect(activeDialog()).toBeNull();

    // 点标题栏「更新源」打开设置弹窗
    await clickText('更新源');
    const dialog = activeDialog();
    expect(dialog).not.toBeNull();
    expect(dialog!.textContent).toContain('设置 npm 更新源');
    expect(dialog!.textContent).toContain('跟随本机 npm 配置（https://nexus.corp.local）');
    const currentLabel = [...dialog!.querySelectorAll('span')].find((el) => el.textContent === '当前生效');
    expect(currentLabel?.parentElement?.className).toContain('items-baseline');
    expect(currentLabel?.nextElementSibling?.className).not.toContain('font-mono');
    expect(currentLabel?.nextElementSibling?.querySelector('.font-mono')?.textContent).toBe('https://nexus.corp.local');

    const input = inputOf();
    expect(input.placeholder).toContain('留空以跟随本机 npm 配置');

    // 打字中途不触发落盘
    await setInputValue(input, 'ht');
    await setInputValue(input, 'https://registry.npmjs.org/');
    expect(settingsSet).not.toHaveBeenCalled();
    expect(input.value).toBe('https://registry.npmjs.org/');

    // 点「保存并重新检查」：剥尾斜杠落盘、关闭弹窗并强制重查一轮（force=true）
    await clickText('保存并重新检查');
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(settingsSet).toHaveBeenCalledTimes(1);
    expect(settingsSet).toHaveBeenCalledWith({ engineUpdateRegistry: 'https://registry.npmjs.org' });
    expect(activeDialog()).toBeNull();
    expect(getMock).toHaveBeenCalledTimes(2);
    expect(getMock).toHaveBeenLastCalledWith(true);

    // 已覆盖自定义源时，标题栏按钮透出简短 host 提醒
    expect(container.textContent).toContain('更新源：registry.npmjs.org');

    // 再次打开弹窗：点快捷预设「跟随 npm 配置（留空）」并回车提交 → 保存空串并强制重查
    await clickText('更新源：registry.npmjs.org');
    expect(activeDialog()).not.toBeNull();
    expect(activeDialog()!.textContent).toContain('自定义覆盖（https://registry.npmjs.org）');
    await clickText('跟随 npm 配置（留空）');
    const input2 = inputOf();
    expect(input2.value).toBe('');
    await act(async () => {
      input2.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(settingsSet).toHaveBeenCalledTimes(2);
    expect(settingsSet).toHaveBeenLastCalledWith({ engineUpdateRegistry: '' });
    expect(getMock).toHaveBeenCalledTimes(3);
    expect(getMock).toHaveBeenLastCalledWith(true);
    expect(activeDialog()).toBeNull();
  });

  it('非法 URL 拦截、点遮罩不误关、点取消放弃未提交编辑', async () => {
    installApi({
      versions: [base({ engine: 'kimi', state: 'current', current: '2.7.2', latest: '2.7.2' })],
      updating: [],
      queued: [],
    });
    const settingsSet = vi.fn(async () => ({ ...(useChatStore.getState().settings ?? {}), browserUse: { enabled: false } }));
    (window as unknown as { cyberslots: Record<string, unknown> }).cyberslots.settingsSet = settingsSet;

    await renderSection();
    const getMock = (window as unknown as { cyberslots: { engineCliVersionsGet: ReturnType<typeof vi.fn> } }).cyberslots.engineCliVersionsGet;

    await clickText('更新源');
    const input = inputOf();
    await setInputValue(input, 'ftp://invalid-registry');
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await new Promise((r) => setTimeout(r, 0));
    });
    expect(settingsSet).not.toHaveBeenCalled();
    expect(getMock).toHaveBeenCalledTimes(1);
    expect(activeDialog()?.textContent).toContain('http:// 或 https://');

    // 编辑类弹窗禁止 click-outside 误关闭
    const backdrop = document.body.querySelector<HTMLElement>('[data-layer-source="dialog.frame"]');
    expect(backdrop).not.toBeNull();
    await act(async () => {
      backdrop!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(activeDialog()).not.toBeNull();

    // 点取消关闭，不保存
    await clickText('取消');
    expect(activeDialog()).toBeNull();
    expect(settingsSet).not.toHaveBeenCalled();
  });

  it('ahead / check-failed 的 npm 行提供「切换更新源」快捷入口且不误触发整行跳转；native 行不出现', async () => {
    const onOpenEngine = vi.fn();
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'ahead',
          channel: 'npm',
          current: '2.7.2',
          latest: '0.38.0',
          registry: 'https://nexus.corp.local',
          reason: '更新源（nexus.corp.local）报告的 latest 低于本机版本：通常是该源尚未同步新版本，不是本机装错。可更换更新源复核。',
        }),
        base({
          engine: 'antigravity',
          state: 'check-failed',
          channel: 'native',
          current: '1.5.17',
          reason: '原生检查失败',
        }),
      ],
      updating: [],
      queued: [],
    });

    await act(async () => {
      root.render(<EngineCliVersionSection onOpenEngine={onOpenEngine} />);
    });

    const switchBtns = [...container.querySelectorAll('button')].filter(
      (b) => (b.textContent ?? '').trim() === '切换更新源',
    );
    expect(switchBtns).toHaveLength(1);

    await act(async () => {
      switchBtns[0]!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(onOpenEngine).not.toHaveBeenCalled();
    expect(activeDialog()?.textContent).toContain('设置 npm 更新源');
  });

  it('升级确认弹窗展示本次使用的更新源 URL', async () => {
    installApi({
      versions: [
        base({
          engine: 'kimi',
          state: 'outdated',
          current: '2.7.2',
          latest: '2.7.3',
          package: '@moonshot-ai/kimi-code',
          anchorRoot: 'C:/npm-global',
          registry: 'https://registry.npmjs.org',
          updateCommand: 'npm install -g --prefix "C:/npm-global" --allow-scripts=@moonshot-ai/kimi-code --registry=https://registry.npmjs.org @moonshot-ai/kimi-code@2.7.3',
        }),
      ],
      updating: [],
      queued: [],
    });
    await renderSection();
    await clickText('升级');
    const dialog = document.querySelector('[role="dialog"]')?.textContent ?? '';
    expect(dialog).toContain('更新源');
    expect(dialog).toContain('https://registry.npmjs.org');
  });

  it('B3 回归：npm 进度超过 15s 无新进展时隐藏陈旧速率并显示停滞等待提示', async () => {
    vi.useFakeTimers();
    try {
      let emitProgress: ((p: import('@shared/types').EngineCliUpdateProgress) => void) | undefined;
      installApi({
        versions: [base({ engine: 'opencode', state: 'outdated', current: '2.4.1', latest: '2.4.3' })],
        updating: ['opencode'],
        queued: [],
        progress: {
          opencode: {
            engine: 'opencode',
            phase: 'installing',
            via: 'npm',
            receivedBytes: 8_800,
            bytesPerSec: 1_600,
            startedAt: Date.now(),
            updatedAt: Date.now(),
          },
        },
      });
      (window as unknown as { cyberslots: { onEngineCliUpdateProgress: unknown } }).cyberslots.onEngineCliUpdateProgress = (
        cb: (p: import('@shared/types').EngineCliUpdateProgress) => void,
      ) => {
        emitProgress = cb;
        return () => {};
      };

      await renderSection();
      // 刚收到进度时：展示实时速率，不误报停滞
      expect(container.textContent).toContain('/s');
      expect(container.textContent).not.toContain('无新进展');

      // 停滞 16 秒无新日志写入 → 隐藏冻结的 1.6 KB/s，显式提示已停滞秒数
      await act(async () => {
        vi.advanceTimersByTime(16_000);
      });
      expect(container.textContent).not.toContain('/s');
      expect(container.textContent).toContain('16s');
      expect(container.textContent).toContain('无新进展');

      // 恢复写入新进展 → 停滞提示消失，恢复显示速率
      const now = Date.now();
      await act(async () => {
        emitProgress?.({
          engine: 'opencode',
          phase: 'installing',
          via: 'npm',
          receivedBytes: 12_000,
          bytesPerSec: 2_400,
          startedAt: now - 20_000,
          updatedAt: now,
        });
      });
      expect(container.textContent).toContain('/s');
      expect(container.textContent).not.toContain('无新进展');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('EngineCliVersionSection：拖拽排序防边缘抖动', () => {
  function layoutSlotsFromHeights(heights: readonly number[], topStart = 100): DragRowSlot[] {
    let top = topStart;
    return heights.map((height) => {
      const slot: DragRowSlot = { top, height };
      top += height;
      return slot;
    });
  }

  function makeDragEvent(type: string, clientY?: number): Event {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    if (clientY !== undefined) {
      Object.defineProperty(ev, 'clientY', { value: clientY, configurable: true });
    }
    Object.defineProperty(ev, 'dataTransfer', {
      value: {
        effectAllowed: 'none',
        dropEffect: 'none',
        setData: vi.fn(),
        setDragImage: vi.fn(),
      },
      configurable: true,
    });
    return ev;
  }

  function makePointerEvent(type: string, button = 0): Event {
    const ev = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperty(ev, 'button', { value: button, configurable: true });
    return ev;
  }

  it('resolveVerticalDragTarget：任意等高/不等高组合下，换位后同坐标与微抖动均为不动点（零振荡）', () => {
    const heightCases: number[][] = [
      [56, 56, 56, 56],
      [56, 57, 57, 57],
      [56, 120, 56],
      [120, 56, 80],
      [48, 220, 48, 96],
    ];

    for (const initialHeights of heightCases) {
      const total = initialHeights.reduce((a, b) => a + b, 0);
      for (let from = 0; from < initialHeights.length; from++) {
        const slots1 = layoutSlotsFromHeights(initialHeights, 100);
        for (let y = 80; y <= 100 + total + 20; y += 1) {
          const to = resolveVerticalDragTarget(slots1, from, y);
          if (to === from) continue;

          // 模拟换位后的新布局槽位：在同坐标 y 以及 ±10px 边缘微抖动下绝不得弹回。
          const nextHeights = [...initialHeights];
          const [dragH] = nextHeights.splice(from, 1);
          nextHeights.splice(to, 0, dragH!);
          const slots2 = layoutSlotsFromHeights(nextHeights, 100);

          expect(resolveVerticalDragTarget(slots2, to, y)).toBe(to);
          // 换位后与反向阈值的迟滞带宽至少等于被拖行高度 dragH（任意反向微抖动绝不弹回）
          const dir = to > from ? 1 : -1;
          for (const d of [1, Math.min(10, dragH! - 1), dragH! - 1]) {
            expect(resolveVerticalDragTarget(slots2, to, y - dir * d)).toBe(to);
          }
          // 继续同向移动 1px 只允许停在原地或继续前进一步，绝不反向回跳
          const forwardRes = resolveVerticalDragTarget(slots2, to, y + dir);
          if (dir > 0) expect(forwardRes).toBeGreaterThanOrEqual(to);
          else expect(forwardRes).toBeLessThanOrEqual(to);
        }
      }
    }
  });

  it('停在行边缘、不等高行重叠区或 FLIP 过渡期子节点反复触发 dragenter 时，两行不来回互换', async () => {
    installApi({
      versions: [
        base({ engine: 'codex', state: 'current', current: '1.0.0' }),
        base({
          engine: 'kimi',
          state: 'unmanaged',
          current: '2.0.0',
          reason: '原生安装（高度显著高于普通行）',
        }),
        base({ engine: 'claude', state: 'current', current: '3.0.0' }),
      ],
      updating: [],
      queued: [],
    });

    const onOrderCommit = vi.fn();
    const onOpenEngine = vi.fn();
    await act(async () => {
      root.render(
        <EngineCliVersionSection
          order={['codex', 'kimi', 'claude']}
          onOrderCommit={onOrderCommit}
          onOpenEngine={onOpenEngine}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const rowHeights = { codex: 56, kimi: 120, claude: 56 };
    const heightOf = (id: string): number => (rowHeights as Record<string, number>)[id] ?? 56;
    const listEl = container.querySelector('[aria-busy]') as HTMLDivElement;
    expect(listEl).not.toBeNull();

    // 容器未变换 rect，同时模拟真实浏览器中各行受 FLIP translateY 影响的 getBoundingClientRect
    const listTop = 100;
    const totalHeight = rowHeights.codex + rowHeights.kimi + rowHeights.claude;
    vi.spyOn(listEl, 'getBoundingClientRect').mockImplementation(
      () =>
        ({
          top: listTop,
          bottom: listTop + totalHeight,
          left: 0,
          right: 600,
          width: 600,
          height: totalHeight,
          x: 0,
          y: listTop,
          toJSON: () => ({}),
        }) as DOMRect,
    );

    const rowOrder = (): string[] =>
      Array.from(listEl.querySelectorAll<HTMLElement>('[data-engine-row]')).map(
        (el) => el.getAttribute('data-engine-row') ?? '',
      );

    const installDynamicRowRects = (): void => {
      for (const row of Array.from(listEl.querySelectorAll<HTMLElement>('[data-engine-row]'))) {
        const id = row.getAttribute('data-engine-row')!;
        vi.spyOn(row, 'getBoundingClientRect').mockImplementation(() => {
          const ids = rowOrder();
          let top = listTop;
          for (const curId of ids) {
            if (curId === id) break;
            top += heightOf(curId);
          }
          // 若当前行正处于 FLIP translateY 过渡，视觉 top 会叠加偏移（用来验证不污染判定）
          const m = /translateY\((-?\d+(?:\.\d+)?)px\)/.exec(row.style.transform || '');
          const ty = m ? Number.parseFloat(m[1]!) : 0;
          const height = heightOf(id);
          return {
            top: top + ty,
            bottom: top + ty + height,
            left: 0,
            right: 600,
            width: 600,
            height,
            x: 0,
            y: top + ty,
            toJSON: () => ({}),
          } as DOMRect;
        });
      }
    };
    installDynamicRowRects();

    expect(rowOrder()).toEqual(['codex', 'kimi', 'claude']);

    const codexRow = listEl.querySelector<HTMLElement>('[data-engine-row="codex"]')!;
    const codexHandle = codexRow.querySelector<HTMLElement>('[data-drag-handle]')!;
    const kimiRow = listEl.querySelector<HTMLElement>('[data-engine-row="kimi"]')!;

    // 点击拖拽手柄不误打开引擎详情
    await act(async () => {
      codexHandle.click();
    });
    expect(onOpenEngine).not.toHaveBeenCalled();

    // 起拖 codex（初始槽位：codex [100,156), kimi [156,276) 中线 216, claude [276,332)）
    await act(async () => {
      codexHandle.dispatchEvent(makePointerEvent('pointerdown', 0));
    });
    await act(async () => {
      codexRow.dispatchEvent(makeDragEvent('dragstart'));
    });

    // 1. 停在 kimi 顶部边缘（y=158 / 160，未过 kimi 中线 216）+ 子节点反复 dragenter：不得提前换位
    await act(async () => {
      kimiRow.dispatchEvent(makeDragEvent('dragenter', 158));
      kimiRow.dispatchEvent(makeDragEvent('dragover', 158));
      kimiRow.firstElementChild?.dispatchEvent(makeDragEvent('dragenter', 160));
      kimiRow.dispatchEvent(makeDragEvent('dragover', 160));
    });
    expect(rowOrder()).toEqual(['codex', 'kimi', 'claude']);

    // 2. 越过 kimi 中线（y=217 > 216）：换位一次到 ['kimi', 'codex', 'claude']
    await act(async () => {
      kimiRow.dispatchEvent(makeDragEvent('dragover', 217));
    });
    expect(rowOrder()).toEqual(['kimi', 'codex', 'claude']);

    // 3. 换位后新布局：kimi [100,220) 中线 160, codex [220,276)。
    //    此时 y=217 仍落在较高的 kimi 行内部，且 FLIP translateY 尚未清零；
    //    在边缘来回微抖并不断触发 kimi 及其子节点的 dragenter/dragover，绝不得弹回！
    await act(async () => {
      for (const y of [217, 216, 218, 215, 217, 210, 219]) {
        kimiRow.dispatchEvent(makeDragEvent('dragenter', y));
        kimiRow.firstElementChild?.dispatchEvent(makeDragEvent('dragenter', y));
        listEl.dispatchEvent(makeDragEvent('dragover', y));
      }
    });
    expect(rowOrder()).toEqual(['kimi', 'codex', 'claude']);

    // 4. 松手 drop：按最终稳定顺序提交一次
    await act(async () => {
      listEl.dispatchEvent(makeDragEvent('drop', 217));
      codexRow.dispatchEvent(makeDragEvent('dragend'));
    });
    expect(onOrderCommit).toHaveBeenCalledTimes(1);
    expect(onOrderCommit).toHaveBeenCalledWith(['kimi', 'codex', 'claude']);
  });

  it('拖拽到容器外取消（无 drop 直接 dragend）时回滚顺序且不调用 onOrderCommit', async () => {
    installApi({
      versions: [
        base({ engine: 'codex', state: 'current', current: '1.0.0' }),
        base({ engine: 'kimi', state: 'current', current: '2.0.0' }),
        base({ engine: 'claude', state: 'current', current: '3.0.0' }),
      ],
      updating: [],
      queued: [],
    });

    const onOrderCommit = vi.fn();
    await act(async () => {
      root.render(
        <EngineCliVersionSection
          order={['codex', 'kimi', 'claude']}
          onOrderCommit={onOrderCommit}
        />,
      );
    });
    await act(async () => {
      await Promise.resolve();
    });

    const listEl = container.querySelector('[aria-busy]') as HTMLDivElement;
    vi.spyOn(listEl, 'getBoundingClientRect').mockReturnValue({
      top: 0,
      bottom: 168,
      left: 0,
      right: 600,
      width: 600,
      height: 168,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    } as DOMRect);
    for (const [idx, row] of Array.from(listEl.querySelectorAll<HTMLElement>('[data-engine-row]')).entries()) {
      vi.spyOn(row, 'getBoundingClientRect').mockReturnValue({
        top: idx * 56,
        bottom: (idx + 1) * 56,
        left: 0,
        right: 600,
        width: 600,
        height: 56,
        x: 0,
        y: idx * 56,
        toJSON: () => ({}),
      } as DOMRect);
    }

    const rowOrder = (): string[] =>
      Array.from(listEl.querySelectorAll<HTMLElement>('[data-engine-row]')).map(
        (el) => el.getAttribute('data-engine-row') ?? '',
      );

    const codexRow = listEl.querySelector<HTMLElement>('[data-engine-row="codex"]')!;
    const codexHandle = codexRow.querySelector<HTMLElement>('[data-drag-handle]')!;

    // 非手柄起拖应被拒绝
    const unArmedStart = makeDragEvent('dragstart');
    await act(async () => {
      codexRow.dispatchEvent(unArmedStart);
    });
    expect(unArmedStart.defaultPrevented).toBe(true);

    // 正常手柄起拖并拖到第 3 行中线下方（claude [112,168) 中线 140）
    await act(async () => {
      codexHandle.dispatchEvent(makePointerEvent('pointerdown', 0));
    });
    await act(async () => {
      codexRow.dispatchEvent(makeDragEvent('dragstart'));
    });
    await act(async () => {
      listEl.dispatchEvent(makeDragEvent('dragover', 145));
    });
    expect(rowOrder()).toEqual(['kimi', 'claude', 'codex']);

    // 直接 dragend（未触发 drop）→ 回滚回原始顺序且不提交
    await act(async () => {
      codexRow.dispatchEvent(makeDragEvent('dragend'));
    });
    expect(rowOrder()).toEqual(['codex', 'kimi', 'claude']);
    expect(onOrderCommit).not.toHaveBeenCalled();
  });
});
