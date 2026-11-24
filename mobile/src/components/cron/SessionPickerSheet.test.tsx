/**
 * @vitest-environment jsdom
 *
 * 定时任务「选择对话」选择器（SessionPickerSheet）回归：
 * 1. 分组与排序：项目/聊天分组 + 基名标签（正反斜杠），组内默认 updatedAt 倒序，
 *    切到「创建时间」后排序跟随 createdAt 倒序，行尾 timeAgo 同字段；
 * 2. 组头三态全选：空→全选勾上组内全部可见行、部分勾 → Minus 短横、
 *    全选再点 → 全部移除，组头计数 = 已选/可见总数（已绑定行同样计入）；
 * 3. 时间筛选：今天 / 近 N 天作用于分组之前，跟随所选字段（createdAt 缺失回退 updatedAt）；
 * 4. 双向管理：已绑定（preselected）行照常打勾、计入组头三态且可取消勾选；
 *    确认回调返回勾选全集，由父级整体替换目标集（含取消勾选的移除）。
 */
import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';



vi.mock('../../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import { SessionPickerSheet } from './SessionPickerSheet';
import { useRemoteStore } from '../../store/remoteStore';
import { useMobileXAgentStore } from '../../store/xagentRemoteActions';
import { useI18nStore } from '../../i18n';
import type { SessionSummary } from '../../rpc/protocol';
import { activityRace } from '@test/sessionActivityHookFixture';

const DAY = 86_400_000;
const NOW = Date.now();

const mkSession = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 's1',
  engine: 'codex',
  title: '会话',
  cwd: '',
  status: 'idle',
  chatMode: 'chat',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: NOW,
  ...over,
});

/** 默认（updatedAt）倒序：s-new(0d) > s-mid(2d) > s-old(10d)；
 *  创建时间倒序：s-mid(1d) > s-new(5d) > s-old(20d)。 */
const sessions: SessionSummary[] = [
  mkSession({ id: 's-new', title: '新会话甲', engine: 'codex', chatMode: 'work', cwd: 'D:/ws-a', updatedAt: NOW, createdAt: NOW - 5 * DAY }),
  mkSession({ id: 's-mid', title: '中间会话乙', engine: 'kimi', chatMode: 'work', cwd: 'D:\\ws-b\\', updatedAt: NOW - 2 * DAY, createdAt: NOW - 1 * DAY }),
  mkSession({ id: 's-old', title: '旧会话丙', engine: 'opencode', chatMode: 'chat', updatedAt: NOW - 10 * DAY, createdAt: NOW - 20 * DAY }),
];

/** 组头热区（aria-label = 全选 / 取消全选本组可见对话）。 */
function groupHeaders(): HTMLElement[] {
  return [...document.body.querySelectorAll<HTMLElement>('[aria-label="全选 / 取消全选本组可见对话"]')];
}

/** 行复选盲操钮（aria-label = 会话标题）。 */
function rowCheckbox(title: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === title);
}

function chip(label: string): HTMLButtonElement | undefined {
  return [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === label);
}

/** 会话行在列表中的先后（textContent 首次出现位置）。 */
function orderOf(title: string): number {
  return (document.body.textContent ?? '').indexOf(title);
}

describe('SessionPickerSheet 分组 / 组头全选 / 时间筛选', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot> | null;
  let confirmed: string[] | null;

  const render = async (selectedIds: string[] = []): Promise<void> => {
    root = createRoot(host);
    await act(async () => {
      root!.render(
        <SessionPickerSheet
          open={true}
          selectedIds={selectedIds}
          onConfirm={(ids) => {
            confirmed = ids;
          }}
          onClose={() => undefined}
        />,
      );
    });
    await act(async () => {});
  };

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      sessions: sessions as never,
      archivedSessions: [] as never,
      dispatching: {},
      digests: {},
      raceViewModels: {},
      settings: {} as never,
    });
    useMobileXAgentStore.setState({ parentSignals: {} });
    confirmed = null;
    root = null;
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(async () => {
    if (root) {
      const r = root;
      root = null;
      await act(async () => r.unmount());
    }
    host.remove();
    // Sheet portal 挂 body，清掉残留
    document.body.innerHTML = '';
  });

  it('分组与排序：项目/聊天分组 + 默认 updatedAt 倒序，切创建时间后跟随 createdAt 倒序', async () => {
    await render();
    // 分组标签：路径基名（反斜杠与尾斜杠归一）+ 聊天组
    expect(document.body.textContent).toContain('ws-a');
    expect(document.body.textContent).toContain('ws-b');
    expect(document.body.textContent).toContain('聊天');
    // 默认按更新时间：新会话甲 > 中间会话乙 > 旧会话丙
    expect(orderOf('新会话甲')).toBeGreaterThanOrEqual(0);
    expect(orderOf('新会话甲')).toBeLessThan(orderOf('中间会话乙'));
    expect(orderOf('中间会话乙')).toBeLessThan(orderOf('旧会话丙'));

    // 切到「创建时间」→ createdAt 倒序：中间会话乙(1d) > 新会话甲(5d)
    await act(async () => {
      chip('创建时间')!.click();
    });
    await act(async () => {});
    expect(orderOf('中间会话乙')).toBeLessThan(orderOf('新会话甲'));
  });

  it('组头三态全选：空→全选、部分→短横、全选→全移除；计数 = 已选/可见总数', async () => {
    // 同项目两行：s-a1 / s-a2 同属 ws-x，便于单组内验证三态
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 's-a1', title: '同组一', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW }),
        mkSession({ id: 's-a2', title: '同组二', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW - DAY }),
        mkSession({ id: 's-b1', title: '别组三', chatMode: 'chat', updatedAt: NOW - 2 * DAY }),
      ] as never,
    });
    await render();
    const [projHead] = groupHeaders();
    expect(projHead).toBeDefined();
    expect(projHead.textContent).toContain('0/2');
    // 空 → 点击全选：两行勾上，计数 2/2，实色 ✓，确认按钮「添加 2 个对话」
    await act(async () => {
      projHead.click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('2/2');
    expect(groupHeaders()[0].querySelector('svg.lucide-check')).toBeTruthy();
    expect(document.body.textContent).toContain('添加 2 个对话');
    // 取消一行 → 部分态：Minus 短横 + 1/2
    await act(async () => {
      rowCheckbox('同组一')!.click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('1/2');
    expect(groupHeaders()[0].querySelector('svg.lucide-minus')).toBeTruthy();
    // 部分态点击 → 补全为全选
    await act(async () => {
      groupHeaders()[0].click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('2/2');
    // 全选态点击 → 全部移除（无 diff，确认按钮回落「确定」禁用态）
    await act(async () => {
      groupHeaders()[0].click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('0/2');
    const doneBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.trim() === '确定');
    expect(doneBtn).toBeDefined();
    expect(doneBtn!.disabled).toBe(true);
  });

  it('时间筛选：今天 / 近 3 天作用于分组之前；跟随所选字段，createdAt 缺失回退 updatedAt', async () => {
    // s-nocreate 无 createdAt 投影（旧桌面），创建时间口径下回退 updatedAt
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 's-new', title: '新会话甲', chatMode: 'work', cwd: 'D:/ws-a', updatedAt: NOW, createdAt: NOW - 5 * DAY }),
        mkSession({ id: 's-mid', title: '中间会话乙', chatMode: 'work', cwd: 'D:/ws-b', updatedAt: NOW - 2 * DAY, createdAt: NOW - 1 * DAY }),
        mkSession({ id: 's-nocreate', title: '无创建时间丁', chatMode: 'chat', updatedAt: NOW - DAY }),
        mkSession({ id: 's-old', title: '旧会话丙', chatMode: 'chat', updatedAt: NOW - 10 * DAY, createdAt: NOW - 20 * DAY }),
      ] as never,
    });
    await render();
    // 「今天」：仅 s-new 可见
    await act(async () => {
      chip('今天')!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).toContain('新会话甲');
    expect(document.body.textContent).not.toContain('中间会话乙');
    expect(document.body.textContent).not.toContain('旧会话丙');
    // 「近 3 天」（更新时间）：s-new + s-mid + s-nocreate(updatedAt 1d)
    await act(async () => {
      chip('近 3 天')!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).toContain('新会话甲');
    expect(document.body.textContent).toContain('中间会话乙');
    expect(document.body.textContent).toContain('无创建时间丁');
    expect(document.body.textContent).not.toContain('旧会话丙');
    // 切「创建时间」：s-new 的 createdAt=5d 出局；s-nocreate 回退 updatedAt=1d 保留
    await act(async () => {
      chip('创建时间')!.click();
    });
    await act(async () => {});
    expect(document.body.textContent).not.toContain('新会话甲');
    expect(document.body.textContent).toContain('中间会话乙');
    expect(document.body.textContent).toContain('无创建时间丁');
  });

  it('双向管理：已绑定行计入组头三态且可取消勾选，确认回调返回勾选全集', async () => {
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 's-a1', title: '同组一', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW }),
        mkSession({ id: 's-a2', title: '同组二', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW - DAY }),
      ] as never,
    });
    await render(['s-a1']);
    // 组头计数含已绑定行：1/2，部分态 Minus 短横
    const [projHead] = groupHeaders();
    expect(projHead.textContent).toContain('1/2');
    expect(projHead.querySelector('svg.lucide-minus')).toBeTruthy();
    // 组头全选 → 两行全勾（含已绑定行），确认按钮「添加 1 个对话」
    await act(async () => {
      projHead.click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('2/2');
    expect(document.body.textContent).toContain('添加 1 个对话');
    // 组头再点全选态 → 两行全取消（含已绑定行），diff 变为纯移除 → 「移除 1 个对话」
    await act(async () => {
      groupHeaders()[0].click();
    });
    await act(async () => {});
    expect(groupHeaders()[0].textContent).toContain('0/2');
    const removeBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('移除 1 个对话'));
    expect(removeBtn).toBeDefined();
    // 确认 → 回调勾选全集不再含 s-a1（整体替换语义）
    await act(async () => {
      removeBtn!.click();
    });
    await act(async () => {});
    expect(confirmed).toEqual([]);
  });

  it('双向管理：新增与移除并存时确认按钮展示更新计数，回调为最终勾选集', async () => {
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 's-a1', title: '同组一', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW }),
        mkSession({ id: 's-a2', title: '同组二', chatMode: 'work', cwd: 'D:/ws-x', updatedAt: NOW - DAY }),
      ] as never,
    });
    await render(['s-a1']);
    // 取消已绑定的 s-a1 + 新勾 s-a2 → 「更新（+1 · −1）」
    await act(async () => {
      rowCheckbox('同组一')!.click();
    });
    await act(async () => {
      rowCheckbox('同组二')!.click();
    });
    await act(async () => {});
    const mixedBtn = [...document.body.querySelectorAll('button')].find((b) => b.textContent?.includes('更新（+1 · −1）'));
    expect(mixedBtn).toBeDefined();
    await act(async () => {
      mixedBtn!.click();
    });
    await act(async () => {});
    expect(confirmed).toEqual(['s-a2']);
  });

  it('展示树形缩进、分支导轨与切引擎符号，彻底根除 ↳ 分叉并支持折叠子分支', async () => {
    const sParent = mkSession({ id: 'p1', title: '主干任务', engine: 'codex', chatMode: 'work', cwd: 'D:/tree-proj', updatedAt: NOW });
    const sFork = mkSession({ id: 'f1', parentId: 'p1', title: '派生分支', engine: 'codex', chatMode: 'work', cwd: 'D:/tree-proj', updatedAt: NOW - 1000 });
    const sSwitch = mkSession({ id: 'sw1', parentId: 'f1', title: '切换引擎分支', engine: 'kimi', chatMode: 'work', cwd: 'D:/tree-proj', updatedAt: NOW - 2000 });

    useRemoteStore.setState({ sessions: [sParent, sFork, sSwitch] as never });

    await render([]);

    expect(document.body.textContent).toContain('主干任务');
    expect(document.body.textContent).toContain('派生分支');
    expect(document.body.textContent).toContain('切换引擎分支');

    // 导轨引线已完整表达分支层级，同引擎分支严禁再渲染 ↳ 造成分叉
    expect(document.body.textContent).not.toContain('↳');
    // 切引擎分支包含 ⇄
    expect(document.body.textContent).toContain('⇄');

    // 分支行渲染了独立的导轨引线容器
    const rails = document.body.querySelectorAll('div[aria-hidden="true"]');
    expect(rails.length).toBeGreaterThan(0);

    // 查找折叠分支按钮
    const collapseBtns = document.body.querySelectorAll('button[aria-label="折叠分支"]');
    expect(collapseBtns.length).toBeGreaterThan(0);

    // 点击折叠父节点
    await act(async () => {
      (collapseBtns[0] as HTMLButtonElement).click();
    });
    await act(async () => {});

    // 折叠后子分支隐藏
    expect(document.body.textContent).toContain('主干任务');
    expect(document.body.textContent).not.toContain('派生分支');
    expect(document.body.textContent).not.toContain('切换引擎分支');

    // 再次点击展开分支
    const expandBtn = document.body.querySelector('button[aria-label="展开分支"]');
    expect(expandBtn).toBeTruthy();
    await act(async () => {
      (expandBtn as HTMLButtonElement).click();
    });
    await act(async () => {});

    // 恢复可见
    expect(document.body.textContent).toContain('派生分支');
  });

  it('运行、投递在途、后台运行与宿主赛马活跃态在引擎图标外显示星芒；等待人工/被打断不显示', async () => {
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 'running', title: '运行中', status: 'running', updatedAt: NOW }),
        mkSession({ id: 'dispatching', title: '投递中', updatedAt: NOW - 1000 }),
        mkSession({ id: 'background', title: '后台运行', updatedAt: NOW - 2000 }),
        mkSession({ id: 'race-planning', title: '赛马规划', updatedAt: NOW - 3000 }),
        mkSession({ id: 'race-building', title: '赛马构建', updatedAt: NOW - 4000 }),
        mkSession({ id: 'race-judging-preview', title: '赛马初审', updatedAt: NOW - 5000 }),
        mkSession({ id: 'race-awaiting', title: '赛马待定', updatedAt: NOW - 6000 }),
        mkSession({ id: 'race-interrupted', title: '赛马被打断', updatedAt: NOW - 7000 }),
        mkSession({ id: 'race-mixed', title: '赛马混合', updatedAt: NOW - 8000 }),
        mkSession({ id: 'idle', title: '空闲', updatedAt: NOW - 9000 }),
      ] as never,
      dispatching: { dispatching: true },
      digests: { background: { id: 'background', bg: { alive: 1, pending: 0 } } },
      // 赛马在挂载前就已存在：选择器首帧即点亮，不依赖挂载后的状态跳变。
      raceViewModels: {
        rp: activityRace({ id: 'rp', host: 'race-planning', stage: 'planning', updatedAt: 100 }),
        rb: activityRace({ id: 'rb', host: 'race-building', stage: 'building', updatedAt: 200 }),
        rj: activityRace({
          id: 'rj',
          host: 'race-judging-preview',
          stage: 'judging',
          preJudgeMode: 'auto',
          updatedAt: 300,
        }),
        ra: activityRace({
          id: 'ra',
          host: 'race-awaiting',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 400,
        }),
        ri: activityRace({
          id: 'ri',
          host: 'race-interrupted',
          stage: 'building',
          interrupted: true,
          updatedAt: 500,
        }),
        rm1: activityRace({
          id: 'rm1',
          host: 'race-mixed',
          stage: 'judging',
          awaitingDecision: true,
          updatedAt: 600,
        }),
        rm2: activityRace({ id: 'rm2', host: 'race-mixed', stage: 'building', updatedAt: 700 }),
      },
    });
    await render([]);

    for (const id of [
      'running',
      'dispatching',
      'background',
      'race-planning',
      'race-building',
      'race-judging-preview',
      'race-mixed',
    ]) {
      const orbit = document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`);
      expect(orbit, `${id} 必须显示星轨`).not.toBeNull();
      expect(orbit?.querySelectorAll('.brand-sparkle')).toHaveLength(3);
    }
    for (const id of ['race-awaiting', 'race-interrupted', 'idle']) {
      expect(
        document.body.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`),
        `${id} 不得显示星轨`,
      ).toBeNull();
    }
  });

  it('Project 组头样式呈现为独立 Section Header，包含 Accent 文件夹图标与微胶囊选择计数', async () => {
    useRemoteStore.setState({
      sessions: [
        mkSession({ id: 's1', title: '会话1', chatMode: 'work', cwd: 'D:/alpha-proj', updatedAt: NOW }),
      ] as never,
    });
    await render(['s1']);

    const [header] = groupHeaders();
    expect(header).toBeDefined();
    expect(header.textContent).toContain('alpha-proj');
    // 具有选择计数胶囊
    expect(header.textContent).toContain('1/1');
    // 包含金色 Accent 文件夹图标
    const folderIcon = header.querySelector('svg.lucide-folder');
    expect(folderIcon).toBeTruthy();
    // 组头具有独立背景底衬样式与圆角
    expect(header.className).toContain('rounded-xl');
  });

  it('树形导轨线精密几何：各层级 paddingLeft 梯级递进，导轨干线与父级 Checkbox 中心绝对对齐且无缝贴合子级 Checkbox', async () => {
    const s0 = mkSession({ id: 'p0', title: '根会话', engine: 'codex', chatMode: 'work', cwd: 'D:/geo-proj', updatedAt: NOW });
    const s1 = mkSession({ id: 'c1', parentId: 'p0', title: '一级分支', engine: 'codex', chatMode: 'work', cwd: 'D:/geo-proj', updatedAt: NOW - 1000 });
    const s2 = mkSession({ id: 'c2', parentId: 'c1', title: '二级分支', engine: 'codex', chatMode: 'work', cwd: 'D:/geo-proj', updatedAt: NOW - 2000 });

    useRemoteStore.setState({ sessions: [s0, s1, s2] as never });
    await render([]);

    const rows = Array.from(document.body.querySelectorAll('div.relative.flex.w-full.items-center')) as HTMLDivElement[];
    expect(rows.length).toBe(3);

    // depth=0, depth=1, depth=2 的 paddingLeft 分别为 8px, 28px, 48px
    expect(rows[0].style.paddingLeft).toBe('8px');
    expect(rows[1].style.paddingLeft).toBe('28px');
    expect(rows[2].style.paddingLeft).toBe('48px');

    // 父节点 rows[0] 具有展开的子节点，因而具有在 left: 24px 从 Checkbox 底边向下引出的出线
    const parentDownwardLine = rows[0].querySelector('span.pointer-events-none.absolute') as HTMLSpanElement;
    expect(parentDownwardLine).toBeTruthy();
    expect(parentDownwardLine.style.left).toBe('24px');

    // 一级子分支 rows[1] 的导轨容器
    const rail1 = rows[1].querySelector('div[aria-hidden="true"]') as HTMLDivElement;
    expect(rail1).toBeTruthy();
    const spans1 = Array.from(rail1.querySelectorAll('span')) as HTMLSpanElement[];
    // spans1 包含：顶部进线 (left: 24px), 拐角引线 (left: 24px, width: 12px), 底部下延线 (left: 24px)
    expect(spans1.some((s) => s.style.left === '24px' && s.style.width === '12px')).toBe(true);

    // 二级子分支 rows[2] 的导轨容器：干线在 left: 44px
    const rail2 = rows[2].querySelector('div[aria-hidden="true"]') as HTMLDivElement;
    expect(rail2).toBeTruthy();
    const spans2 = Array.from(rail2.querySelectorAll('span')) as HTMLSpanElement[];
    expect(spans2.some((s) => s.style.left === '44px' && s.style.width === '12px')).toBe(true);
    // rows[2] 作为末尾子分支（isLastChild=true），仅有进线与拐角 2 个 span，绝无多余的第 3 个下延刺穿竖线
    expect(spans2.length).toBe(2);
    // 顶部进线在拐角顶端（50% - 7px）结束，拐角高 8px 底边锁定在 50%，绝不向下穿透多出一截
    expect(spans2[0].style.height).toBe('calc(50% - 7px)');
    expect(spans2[1].style.height).toBe('8px');
  });

  it('工作区分组：多目录命名工作区聚合成单一组头并显示 Layers 图标，孤儿 workspaceId 回落 cwd 项目组', async () => {
    useRemoteStore.setState({
      settings: {
        workspaces: [
          { id: 'ws-team', name: '协同工作区', folderCount: 2, folders: ['alpha', 'beta'] },
        ],
      } as never,
      sessions: [
        mkSession({ id: 'w1', title: '工作区甲', workspaceId: 'ws-team', chatMode: 'work', cwd: 'D:\\ws\\alpha', updatedAt: NOW }),
        mkSession({ id: 'w2', title: '工作区乙', workspaceId: 'ws-team', chatMode: 'work', cwd: 'D:/ws/beta', updatedAt: NOW - 1000 }),
        mkSession({ id: 'o1', title: '孤儿项目', workspaceId: 'ws-deleted', chatMode: 'work', cwd: 'D:\\solo\\gamma', updatedAt: NOW - 2000 }),
      ] as never,
    });
    await render();

    const headers = groupHeaders();
    expect(headers).toHaveLength(2);
    expect(headers[0].textContent).toContain('协同工作区');
    expect(headers[0].textContent).toContain('0/2');
    expect(headers[0].querySelector('svg.lucide-layers')).toBeTruthy();

    expect(headers[1].textContent).toContain('gamma');
    expect(headers[1].textContent).toContain('0/1');
    expect(headers[1].querySelector('svg.lucide-folder')).toBeTruthy();
  });
});
