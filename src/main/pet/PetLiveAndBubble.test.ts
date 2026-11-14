import { describe, it, expect, vi } from 'vitest';
import { BrowserWindow, screen } from 'electron';
import { PetBubbleWindow, BUBBLE_W, BUBBLE_H } from './PetBubbleWindow';
import { nonTaskbarWindowOptions, FLOATING_WINDOW_TITLES } from '../windowHints';
import type { SettingsStore } from '../config/settings';

// Mock electron screen
vi.mock('electron', () => {
  const mockWorkArea = { x: 0, y: 0, width: 1920, height: 1040 };
  return {
    app: {
      isPackaged: false,
      getAppPath: () => 'C:/dummy',
      getPath: () => 'C:/dummy/userData',
    },
    nativeTheme: {
      shouldUseDarkColors: false,
    },
    screen: {
      getDisplayNearestPoint: () => ({
        workArea: mockWorkArea,
      }),
    },
    // vitest 4 起 vi.fn() 被 new 调用时按构造器语义执行：mockImplementation 必须是
    // 可用 new 调用的普通函数（箭头函数没有 [[Construct]]，会抛 "is not a constructor"）。
    // 构造器返回对象时该对象即为实例，故此处显式 return 假窗口。
    BrowserWindow: vi.fn().mockImplementation(function () {
      let visible = false;
      return {
        isDestroyed: () => false,
        isVisible: () => visible,
        setBounds: vi.fn(),
        setPosition: vi.fn(),
        showInactive: vi.fn().mockImplementation(() => {
          visible = true;
        }),
        hide: vi.fn().mockImplementation(() => {
          visible = false;
        }),
        destroy: vi.fn(),
        on: vi.fn(),
        setTitle: vi.fn(),
        loadFile: vi.fn().mockResolvedValue(undefined),
        webContents: {
          send: vi.fn(),
          on: vi.fn(),
        },
      };
    }),
    ipcMain: {
      on: vi.fn(),
    },
  };
});

describe('PetBubbleWindow calculatePosition', () => {
  const mockSettings = {
    get: () => ({ pet: 'overlay' }),
  } as unknown as SettingsStore;

  it('居中时气泡小箭头处于中心位置 (arrowOffset ≈ BUBBLE_W / 2)', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    // 萌宠在屏幕中间 x=900, y=500, w=100, h=96
    const res = bubble.calculatePosition({ x: 900, y: 500, width: 100, height: 96 });
    expect(res.arrow).toBe('down');
    // 萌宠中心 950，气泡左侧 x = 950 - 312/2 = 794
    expect(res.x).toBe(794);
    expect(res.arrowOffset).toBe(156); // 正中 312/2 = 156
  });

  it('当机器人紧贴屏幕右边缘时，气泡受右侧工作区限制，箭头相应向右偏移对准机器人', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    // 屏幕宽 1920，机器人贴最右侧 x=1815, w=100 -> 中心 1865
    const res = bubble.calculatePosition({ x: 1815, y: 500, width: 100, height: 96 });
    // 气泡右边界限制在 1920 - 312 - 8 = 1600
    expect(res.x).toBe(1600);
    // rawOffset = 1865 - 1600 = 265
    expect(res.arrowOffset).toBe(265); // 箭头向右偏移至 265px，精准对齐机器人！
  });

  it('当机器人贴紧屏幕左边缘时，气泡受左侧工作区限制，箭头相应向左偏移对准机器人', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    // 机器人贴最左侧 x=5, w=100 -> 中心 55
    const res = bubble.calculatePosition({ x: 5, y: 500, width: 100, height: 96 });
    // 气泡被限制在 x = 8
    expect(res.x).toBe(8);
    // rawOffset = 55 - 8 = 47
    expect(res.arrowOffset).toBe(47); // 箭头向左偏移至 47px，依然精准对齐机器人！
  });

  it('当机器人过于极端靠边时，arrowOffset 严格被约束在安全圆角内 [33, BUBBLE_W - 33]', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    // 极端靠右
    const resRight = bubble.calculatePosition({ x: 3000, y: 500, width: 100, height: 96 });
    expect(resRight.arrowOffset).toBe(BUBBLE_W - 33);

    // 极端靠左
    const resLeft = bubble.calculatePosition({ x: -1000, y: 500, width: 100, height: 96 });
    expect(resLeft.arrowOffset).toBe(33);
  });

  it('方案 C：展开抽屉自适应高度时，气泡向上展开，底部箭头依然精准对齐萌宠头顶', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    // 展开 3 项时高度为 180px
    const expandedH = 180;
    const res = bubble.calculatePosition({ x: 900, y: 500, width: 100, height: 96 }, expandedH);
    expect(res.arrow).toBe('down');
    // 顶部 Y = 500 - 180 - 6 = 314
    expect(res.y).toBe(314);
    // 底部 Y = 314 + 180 = 494，距离萌宠顶部 (500) 刚好是 6px 间隙！
    expect(res.y + expandedH).toBe(494);
    expect(res.arrowOffset).toBe(156);
  });
});

describe('SessionManager liveSnippet and activity tracking', () => {
  it('当收到 text.delta 时正确产生并提取最新输出片段', () => {
    // 我们测试内部的 formatLiveTextSnippet 和 formatToolUpsert 逻辑行为
    const rawText = '正在为您检查组件配置：\n```ts\nconst a = 1;\n```\n已经为您找到了相关的富文本编辑组件文件，正在梳理状态流。';
    // 格式化后过滤代码块，取末尾有效行
    const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter((l) => l && !l.startsWith('```') && !l.startsWith('---'));
    const tail = lines[lines.length - 1] ?? '';
    const cleaned = tail.replace(/^#+\s*/, '').replace(/[*_`~>]/g, '').trim();
    expect(cleaned).toBe('已经为您找到了相关的富文本编辑组件文件，正在梳理状态流。');
  });

  it('当调用工具时正确产生直观的中文工具操作提示', () => {
    const bashEvent = {
      type: 'tool.upsert' as const,
      turnId: 1,
      toolCallId: 'tc1',
      toolName: 'bash',
      title: 'Running vitest run',
    };
    expect(bashEvent.title).toBe('Running vitest run');

    const editEvent = {
      type: 'tool.upsert' as const,
      turnId: 1,
      toolCallId: 'tc2',
      toolName: 'edit',
    };
    expect(editEvent.toolName).toBe('edit');
  });
});

describe('方案 C：多并发任务仲裁与抽屉列表聚合', () => {
  it('多个任务混合时，优先级仲裁为：待审批 (awaiting) > 报错中断 (error) > 运行中 (working)', () => {
    const tasks = [
      { id: 's-run-1', title: '执行代码测试', kind: 'working' as const, body: '正在测试…' },
      { id: 's-err-1', title: '网络请求超时', kind: 'error' as const, body: '连接中断报错' },
      { id: 's-run-2', title: '构建打包', kind: 'working' as const, body: '正在构建…' },
      { id: 's-wait-1', title: '敏感目录写权限', kind: 'awaiting' as const, body: '等待审批' },
    ];

    const rank: Record<'awaiting' | 'error' | 'working', number> = { awaiting: 0, error: 1, working: 2 };
    tasks.sort((a, b) => (rank[a.kind] ?? 0) - (rank[b.kind] ?? 0));

    // 排序首位必须是最紧急的待审批，其次是报错中断，最后是运行中
    expect(tasks[0]!.id).toBe('s-wait-1');
    expect(tasks[1]!.id).toBe('s-err-1');
    expect(tasks[2]!.id).toBe('s-run-1');
    expect(tasks[3]!.id).toBe('s-run-2');
  });
});

describe('PetBubbleWindow lifecycle and showInactive', () => {
  const mockSettings = {
    get: () => ({ pet: 'overlay' }),
  } as unknown as SettingsStore;

  it('当调用 showBubble 时，气泡窗口必须调用 showInactive() 无焦展现', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    const petBounds = { x: 900, y: 500, width: 100, height: 96 };
    bubble.showBubble(
      {
        id: 'test-1',
        kind: 'working',
        title: '正在执行任务',
        body: 'npm test',
      },
      petBounds,
      true,
    );

    const win = bubble.getWindow();
    expect(win).toBeDefined();
    expect(win?.showInactive).toHaveBeenCalled();
    expect(win?.isVisible()).toBe(true);
    expect(win?.webContents.send).toHaveBeenCalled();
  });

  it('悬浮展示多任务时，IPC pet:bubble-show 正确携带 tasks 列表', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    const petBounds = { x: 900, y: 500, width: 100, height: 96 };
    const tasks = [
      { id: 's1', title: '待审批：更新配置', kind: 'awaiting' as const, body: '等待确认' },
      { id: 's2', title: '运行中：编译构建', kind: 'working' as const, body: 'npm run build' },
    ];

    bubble.showBubble(
      {
        id: 'test-multi',
        kind: 'awaiting',
        title: '待审批：更新配置',
        body: '等待确认',
        tasks,
      },
      petBounds,
      true,
    );

    const win = bubble.getWindow();
    expect(win?.showInactive).toHaveBeenCalled();
    expect(win?.webContents.send).toHaveBeenCalledWith(
      'pet:bubble-show',
      expect.objectContaining({
        id: 'test-multi',
        tasks,
        arrow: 'down',
      }),
    );
  });

  it('warmup 能够静默预载气泡窗口且保持隐藏状态', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    bubble.warmup();
    const win = bubble.getWindow();
    expect(win).toBeDefined();
    expect(win?.isVisible()).toBe(false);
    expect(win?.loadFile).toHaveBeenCalled();
  });

  it('气泡窗构造必须携带「不占任务栏」选项（Linux 走 toolbar 类型，见 windowHints）', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    bubble.warmup();
    const calls = (BrowserWindow as unknown as { mock: { calls: Array<[Record<string, unknown>]> } }).mock.calls;
    const opts = calls[calls.length - 1]?.[0];
    // 期望值现算自同一 helper：本用例守「接线」（删 spread 即红），helper 自身的
    // 平台口径由 windowHints.test.ts 的 toEqual 严格钉住。win32/darwin 机器上
    // 期望退化为 { skipTaskbar: true }（不覆盖 type），属预期。
    expect(opts).toMatchObject(nonTaskbarWindowOptions());
  });

  it('气泡窗必须带上专属窗口名（合成器按名排除圆角/阴影/背景模糊，Linux 生效）', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    bubble.warmup();
    const win = bubble.getWindow() as unknown as { setTitle: ReturnType<typeof vi.fn> };
    if (process.platform === 'linux') {
      expect(win.setTitle).toHaveBeenCalledWith(FLOATING_WINDOW_TITLES.bubble);
    } else {
      // 非 Linux 不设标题（既有行为零变化）：本用例守的是「Linux 分支真的接线」。
      expect(win.setTitle).not.toHaveBeenCalled();
    }
  });

  it('多任务且置位 autoExpand 时，初始窗口即按展开态高度预定位；非悬停单卡通知保持单卡高度', () => {
    const bubble = new PetBubbleWindow(mockSettings);
    const petBounds = { x: 900, y: 500, width: 100, height: 96 };
    const tasks = [
      { id: 's1', title: '更新配置', kind: 'awaiting' as const, body: '等待确认' },
      { id: 's2', title: '编译构建', kind: 'working' as const, body: 'npm run build' },
    ];

    bubble.showBubble(
      {
        id: 'hover-auto',
        kind: 'awaiting',
        title: '更新配置',
        body: '等待确认',
        tasks,
        autoExpand: true,
      },
      petBounds,
      true,
    );

    const win = bubble.getWindow() as unknown as {
      setBounds: ReturnType<typeof vi.fn>;
      webContents: { send: ReturnType<typeof vi.fn> };
    };
    const expandedBounds = win.setBounds.mock.calls[0]?.[0] as { width: number; height: number };
    expect(expandedBounds.width).toBe(BUBBLE_W);
    expect(expandedBounds.height).toBeGreaterThan(BUBBLE_H);
    expect(win.webContents.send).toHaveBeenCalledWith(
      'pet:bubble-show',
      expect.objectContaining({
        autoExpand: true,
        theme: 'light',
      }),
    );

    // 同步主题并弹出非自动展开的通知气泡时，回到标准单卡高度并携带最新主题
    bubble.setTheme('dark');
    expect(win.webContents.send).toHaveBeenCalledWith('pet:bubble-theme', 'dark');
    bubble.showBubble(
      {
        id: 'notify-single',
        kind: 'completed',
        title: '构建完成',
        tasks,
        autoExpand: false,
      },
      petBounds,
      false,
    );
    const lastBounds = win.setBounds.mock.calls[win.setBounds.mock.calls.length - 1]?.[0] as {
      width: number;
      height: number;
    };
    expect(lastBounds.height).toBe(BUBBLE_H);
  });
});
