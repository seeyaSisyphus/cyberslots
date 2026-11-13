// @vitest-environment jsdom
/**
 * 费率「非工作日全天谷价」编辑界面回归。
 *
 * 锁六件事（都是「用户看得见的行为」，不是实现细节）：
 *   1) 勾选后时段胶囊文案切换为「工作日内的谷价时段」—— 时段语义收窄必须可见，
 *      否则用户会以为周末也走这几个窗口；
 *   2) 保存时 workdaysOnly 落到 settings.userPricing（缺省不落字段 = 兼容存量条目）；
 *   3) 未取到当年日历时，勾选处与面板状态条都出降级提示（不静默按高峰算）；
 *   4) 列表行徽标对带日历的条目显示日历标记，不带的不显示；
 *   5) **查询失败（IPC reject）也必须出降级提示并保留刷新入口** —— 把「失败」
 *      压成「未加载」会让界面断言「按法定工作日判定」而主进程实际只认周末；
 *   6) 历史年份缺口出黄标（费用对历史回合逐条重算，缺年份的节假日会按高峰计）。
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';

import type { HolidayCalendarStatus, PricingSourceEntry } from '@shared/types';
import { useChatStore } from '../store/chatStore';
import SettingsView from './SettingsView';

let container: HTMLDivElement;
let root: Root;

const READY: HolidayCalendarStatus = {
  years: [{ year: 2026, offDays: 33, workDays: 6 }],
  updatedAt: Date.now(),
  source: 'holiday-cn',
  currentYearReady: true,
  missingYears: [],
  refreshing: false,
};
const DEGRADED: HolidayCalendarStatus = {
  years: [],
  updatedAt: 0,
  source: 'none',
  currentYearReady: false,
  missingYears: [2023, 2024, 2025],
  lastError: 'fetch failed',
  refreshing: false,
};
/** 当年有数据但历史年份缺口（历史回合费用会偏高）。 */
const PARTIAL: HolidayCalendarStatus = {
  ...READY,
  missingYears: [2023, 2024, 2025],
};

/** 带日历条件的 DeepSeek 条目（与内置表同形）。 */
const PRO_WITH_CALENDAR: PricingSourceEntry = {
  model: 'deepseek-v4-pro',
  currency: 'cny',
  input: 9, output: 27, cacheRead: 0.3,
  offpeak: {
    input: 4.5, output: 13.5, cacheRead: 0.15,
    windows: [{ start: 10, end: 1 }, { start: 4, end: 6 }],
    timezone: 'beijing',
    workdaysOnly: true,
  },
  source: 'builtin',
};

/** 不带日历条件的条目（存量形态）。 */
const PLAIN: PricingSourceEntry = {
  model: 'kimi-k3',
  currency: 'cny',
  input: 20, output: 100, cacheRead: 2,
  source: 'builtin',
};

// ⚠ 不要写成 `ReturnType<typeof vi.fn>`：vitest 4 把 `vi.fn()` 的返回类型放宽为
// `Mock<Procedure | Constructable>`，该联合的 Constructable 分支**只有构造签名** ⇒
// 类型不可调用（TS2348），而下面第 175 行确实要调用它（`commitSpy(patch)`）。
// 显式给出函数签名既保可调用，又让 mock.calls 的下标类型准确。
let commitSpy: Mock<(patch: Record<string, unknown>) => void>;

function baseSettings(userPricing: PricingSourceEntry[] = []): never {
  return {
    language: 'zh',
    themeMode: 'dark',
    engineOrder: ['codex'],
    engineAvailability: null,
    displayCurrency: 'usd',
    cnyRate: 7.2,
    userPricing,
    pricingExcluded: [],
    engineDefaults: {},
    engineTurnTimeoutMin: 0,
    errorRetry: { enabled: false, maxAttempts: 3, maxDelayMin: 1 },
    collapseLines: 20,
    rightPanelWidth: 420,
    treeWidth: 240,
    logRetentionDays: 14,
    notifications: { taskComplete: true, question: true, error: true },
    browserUse: { enabled: false, mode: 'auto' },
    computerUse: false,
    computerUseMode: 'foreground',
  } as never;
}

/** 打开设置页并切到「费率」分类；返回后需 await act 一次以冲净异步表拉取。 */
function openPricing(): void {
  act(() => root.render(<SettingsView />));
  act(() => {
    useChatStore.setState({ settingsOpen: true });
  });
  const nav = Array.from(container.querySelectorAll('aside button')).find((b) =>
    (b.textContent ?? '').includes('费率'),
  );
  if (!nav) throw new Error('未找到「费率」导航按钮');
  act(() => (nav as HTMLButtonElement).click());
}

/** 打开费率页并把 pricingTable / holidayCalendarStatus 的 promise 冲净。 */
async function openPricingAsync(): Promise<void> {
  openPricing();
  await act(async () => {
    await Promise.resolve();
  });
}

function clickCheckboxWithLabel(fragment: string): void {
  const label = Array.from(container.querySelectorAll('label')).find((l) =>
    (l.textContent ?? '').includes(fragment),
  );
  if (!label) throw new Error(`未找到勾选项：${fragment}`);
  const box = label.querySelector<HTMLInputElement>('input[type="checkbox"]');
  if (!box) throw new Error(`勾选项无 checkbox：${fragment}`);
  act(() => box.click());
}

beforeEach(() => {
  commitSpy = vi.fn();
  window.cyberslots = new Proxy(
    {
      pricingTable: () => Promise.resolve([PRO_WITH_CALENDAR, PLAIN]),
      holidayCalendarStatus: () => Promise.resolve(READY),
      // 在线费率状态条（更新时刻/条数）：默认给「一天前拉到 304 条」。
      pricingStatus: () =>
        Promise.resolve({
          updatedAt: Date.now() - 86_400_000,
          onlineCount: 304,
          refreshing: false,
          usable: true,
          refreshEveryMs: 7 * 24 * 3_600_000,
        }),
      appLoginItemGet: () => Promise.resolve({ enabled: false }),
    } as unknown as typeof window.cyberslots,
    {
      get(target, prop) {
        if (prop in target) return (target as unknown as Record<string, unknown>)[prop as string];
        if (typeof prop === 'string' && !prop.startsWith('__')) return () => Promise.resolve(undefined);
        return undefined;
      },
    },
  );
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    settings: baseSettings(),
    settingsOpen: false,
    settingsFocusEngine: null,
    engineAvailability: null,
    compatAudit: null,
    // 保存路径直连 store action（真实入口同路径）；打桩以捕获落盘 patch。
    saveSettings: ((patch: Record<string, unknown>) => {
      commitSpy(patch);
      return Promise.resolve();
    }) as never,
    refreshEngineConfigs: (() => Promise.resolve()) as never,
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

describe('费率「非工作日全天谷价」', () => {
  it('费率页顶部出在线费率状态条：更新时刻 + 在线条数 + 刷新入口', async () => {
    await openPricingAsync();
    const text = container.textContent ?? '';
    // 用量页出现「—」时，用户要能分辨「上游没价」与「本机缓存旧」：
    // 状态条必须真的挂在费率面板上（组件级用例只能证明它自己会渲染）。
    expect(text).toContain('在线费率');
    expect(text).toContain('更新于 1 天前');
    expect(text).toContain('304 条');
    const refresh = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('刷新费率'),
    );
    expect(refresh, '费率面板必须给出手动刷新入口').toBeTruthy();
  });
  it('未取到当年日历 → 面板状态条出降级提示（不静默按高峰算）', async () => {
    (window.cyberslots as unknown as { holidayCalendarStatus: () => Promise<HolidayCalendarStatus> }).holidayCalendarStatus =
      () => Promise.resolve(DEGRADED);
    await openPricingAsync();
    expect(container.textContent).toContain('非工作日日历');
    expect(container.textContent).toContain('降级为只认周末');
  });

  it('取到日历 → 状态条显示已收录年份与计数', async () => {
    await openPricingAsync();
    expect(container.textContent).toContain('2026 年已收录');
    // 年份项不含 CJK 标点（英文界面复用同一模板，括号由 i18n 承载）
    expect(container.textContent).toContain('2026 · 33/6');
    expect(container.textContent).not.toContain('2026（33/6）');
  });

  it('列表徽标：带日历的条目出日历标记，不带的没有', async () => {
    await openPricingAsync();
    // 行容器 = 表格行（div.group）；用整页 textContent 取祖先会连带命中状态条文案。
    const rows = (): Element[] => Array.from(container.querySelectorAll('div.group'));
    const proRow = rows().find((d) => (d.textContent ?? '').includes('deepseek-v4-pro'));
    const kimiRow = rows().find((d) => (d.textContent ?? '').includes('kimi-k3'));
    expect(proRow, '未找到 deepseek-v4-pro 行').toBeTruthy();
    expect(kimiRow, '未找到 kimi-k3 行').toBeTruthy();
    // 徽标文案恒为「错峰」（列宽 4.5rem=72px，「错峰 · 非工作日」在中文折 2 行、
    // 英文折 4 行会把整行撑高）；日历条件改用语言无关的图标标记。
    expect(proRow!.textContent ?? '').toContain('错峰');
    const offpeakSpan = proRow!.querySelector('span.relative.-top-px');
    expect(offpeakSpan, '错峰文字应带 -top-px 光学校正以对齐行水平中轴').toBeTruthy();
    expect(offpeakSpan!.textContent).toBe('错峰');
    const calIcon = proRow!.querySelector('svg.lucide-calendar-days');
    expect(calIcon, '带日历的条目应出日历图标').toBeTruthy();
    expect(calIcon!.getAttribute('class') ?? '').toContain('top-[0.5px]');
    expect(kimiRow!.textContent ?? '').not.toContain('错峰');
    expect(kimiRow!.querySelector('svg.lucide-calendar-days')).toBeNull();
  });

  it('编辑行勾选「非工作日全天谷价」→ 时段胶囊文案切换为「工作日内的谷价时段」', async () => {
    await openPricingAsync();
    // 打开 deepseek-v4-pro 行内编辑
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    const row = rows[rows.length - 1]!;
    act(() => (row.querySelector('button') as HTMLButtonElement).click());

    // 未勾选（草稿来自该行 → 已带 workdaysOnly=true，先取消再勾回以验证切换）
    clickCheckboxWithLabel('非工作日全天谷价');
    expect(container.textContent).toContain('下面填写的是错峰/空闲时段');
    clickCheckboxWithLabel('非工作日全天谷价');
    expect(container.textContent).toContain('下面填写的是工作日内的谷价时段');
  });

  it('降级态下勾选 → 就地出降级提示（点名当年）', async () => {
    (window.cyberslots as unknown as { holidayCalendarStatus: () => Promise<HolidayCalendarStatus> }).holidayCalendarStatus =
      () => Promise.resolve(DEGRADED);
    await openPricingAsync();
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());
    // 草稿已带 workdaysOnly=true → 提示立即在场
    expect(container.textContent).toContain(`尚未取到 ${new Date().getFullYear()} 年节假日数据`);
  });

  it('★ 查询失败（IPC reject）→ 仍出降级提示并保留刷新入口（不得谎报已生效）', async () => {
    // 主进程此时实际按「只认周末」计费；界面若走「未加载」分支会断言
    // 「按法定工作日口径判定」，且状态条连刷新按钮一起消失 —— 既误导又无出路。
    (window.cyberslots as unknown as { holidayCalendarStatus: () => Promise<HolidayCalendarStatus> }).holidayCalendarStatus =
      () => Promise.reject(new Error('ipc down'));
    await openPricingAsync();

    expect(container.textContent, '失败时必须出降级文案').toContain('日历状态查询失败');
    expect(container.textContent, '状态条必须仍在（含刷新入口）').toContain('非工作日日历');
    const refresh = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('刷新日历'),
    );
    expect(refresh, '失败时刷新按钮必须保留').toBeTruthy();

    // 编辑行不得向用户断言「按法定工作日口径判定」
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());
    expect(container.textContent).toContain('尚未取到');
    expect(container.textContent).not.toContain('按法定工作日口径判定');
  });

  it('★ 历史年份缺口 → 出黄标点名缺哪几年', async () => {
    (window.cyberslots as unknown as { holidayCalendarStatus: () => Promise<HolidayCalendarStatus> }).holidayCalendarStatus =
      () => Promise.resolve(PARTIAL);
    await openPricingAsync();
    expect(container.textContent).toContain('2026 年已收录');
    expect(container.textContent).toContain('缺少 2023 / 2024 / 2025 年数据');
  });

  it('历史年份齐全 → 不出缺口黄标', async () => {
    await openPricingAsync();
    expect(container.textContent).not.toContain('年数据：这些年的法定节假日');
  });

  it('★ 上下文分档与非工作日谷价同开 → 出优先级提示（分档会压过错峰档）', async () => {
    // 两者同开时，命中分档的请求完全不吃非工作日谷价（types.ts 已声明该优先级）。
    // 不提示的话用户会以为勾选坏了 —— 实测费用差可达 100 倍。
    await openPricingAsync();
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());
    // 未开分档 → 无冲突提示
    expect(container.textContent).not.toContain('分档优先于错峰档');
    // 开分档（勾「按上下文长度分档」）
    clickCheckboxWithLabel('按上下文长度分档');
    expect(container.textContent).toContain('分档优先于错峰档');
    // 关掉分档 → 提示消失
    clickCheckboxWithLabel('按上下文长度分档');
    expect(container.textContent).not.toContain('分档优先于错峰档');
  });

  it('保存勾选状态 → commit 的 userPricing 条目带 workdaysOnly', async () => {
    await openPricingAsync();
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());

    // 取消勾选后保存 → 不落该字段（兼容存量条目形态）
    clickCheckboxWithLabel('非工作日全天谷价');
    const save = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '保存',
    );
    expect(save).toBeTruthy();
    act(() => save!.click());

    const saved = commitSpy.mock.calls[0]?.[0] as { userPricing?: PricingSourceEntry[] } | undefined;
    const entry = saved?.userPricing?.find((e) => e.model === 'deepseek-v4-pro');
    expect(entry?.offpeak).toBeTruthy();
    expect(entry?.offpeak?.workdaysOnly).toBeUndefined();
  });

  it('保存勾选状态 → 条目带 workdaysOnly: true（含窗口与时区一并落盘）', async () => {
    await openPricingAsync();
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());
    const save = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '保存',
    );
    act(() => save!.click());

    const saved = commitSpy.mock.calls[0]?.[0] as { userPricing?: PricingSourceEntry[] } | undefined;
    const entry = saved?.userPricing?.find((e) => e.model === 'deepseek-v4-pro');
    expect(entry?.offpeak?.workdaysOnly).toBe(true);
    expect(entry?.offpeak?.timezone).toBe('beijing');
    expect(entry?.offpeak?.windows).toEqual([{ start: 10, end: 1 }, { start: 4, end: 6 }]);
  });

  it('★ 时区切到 UTC 保存 → 显式落 timezone:"utc"（不得省略成缺省而藏住口径变更）', async () => {
    await openPricingAsync();
    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.textContent ?? '').includes('deepseek-v4-pro'),
    );
    act(() => (rows[rows.length - 1]!.querySelector('button') as HTMLButtonElement).click());
    // 把时区下拉切到 UTC（受控 Select：点开后选「UTC」）
    const tzSelect = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '北京时间',
    );
    expect(tzSelect, '未找到时区下拉').toBeTruthy();
    act(() => tzSelect!.click());
    const utcOption = Array.from(document.querySelectorAll('button, [role="option"], li')).find(
      (el) => (el.textContent ?? '').trim() === 'UTC',
    );
    expect(utcOption, '未找到 UTC 选项').toBeTruthy();
    act(() => (utcOption as HTMLElement).click());

    const save = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').trim() === '保存',
    );
    act(() => save!.click());
    const saved = commitSpy.mock.calls[0]?.[0] as { userPricing?: PricingSourceEntry[] } | undefined;
    const entry = saved?.userPricing?.find((e) => e.model === 'deepseek-v4-pro');
    // 必须显式落 'utc'：省略会让「切时区」变成不可见的计费口径变更
    // （timezone 决定哪一天算非工作日），且指纹无法区分。
    expect(entry?.offpeak?.timezone).toBe('utc');
  });
});

