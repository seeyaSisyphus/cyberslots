/**
 * @vitest-environment jsdom
 *
 * CronSheet.boundTree — 手机端定时任务「绑定对话」目标树回归：
 * 1. 按工作区（Layers）/ 项目（Folder，正反斜杠与 worktreeSource 归一）/ 聊天分组；
 * 2. 复用 sessionTree（arrangeSessions / filterCollapsedBranches / computeMobileRailProps / CompactBranchRail），
 *    呈现父子层级缩进（8px / 28px / 48px）、祖先穿透导轨线与 ⇄ 切引擎徽标（无 ↳）；
 * 3. 穿过未绑定/已归档中间祖先重挂最近已绑定祖先，孤儿平滑兜底 root；
 * 4. 分支折叠、位置组折叠与单条移除 ✕。
 */

import { createRoot } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

vi.mock('../services/stt/STTClient', () => {
  class MockSTTClient {
    start = vi.fn(async () => undefined);
    stop = vi.fn();
    abort = vi.fn();
  }
  return { STTClient: MockSTTClient };
});

vi.mock('../rpc/client', async (importOriginal) =>
  (await import('@test/rpcClientMock')).mockRpcClientModule(await importOriginal()),
);

import CronSheet from './CronSheet';
import { client, useRemoteStore } from '../store/remoteStore';
import { useMobileXAgentStore } from '../store/xagentRemoteActions';
import { useI18nStore } from '../i18n';
import type { RemoteCronTask, SessionSummary } from '../rpc/protocol';
import { activityRace } from '@test/sessionActivityHookFixture';

function typeNative(el: HTMLInputElement | HTMLTextAreaElement, value: string): void {
  const prototype = el instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(prototype, 'value')?.set;
  act(() => {
    setter?.call(el, value);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

const mkSession = (over: Partial<SessionSummary>): SessionSummary => ({
  id: 's1',
  engine: 'codex',
  title: '会话',
  cwd: 'D:/repo/alpha',
  status: 'idle',
  chatMode: 'work',
  modelId: '',
  permissionMode: 'default',
  planMode: false,
  pinned: false,
  updatedAt: 1000,
  createdAt: 1000,
  ...over,
} as SessionSummary);

describe('CronSheet · 手机端绑定目标树形分组与导轨同构', () => {
  let host: HTMLDivElement;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({ raceViewModels: {}, digests: {}, dispatching: {} });
    useMobileXAgentStore.setState({ parentSignals: {} });
    (client.call as ReturnType<typeof vi.fn>).mockClear();
    host = document.createElement('div');
    document.body.appendChild(host);
  });

  afterEach(() => {
    host.remove();
    document.body.innerHTML = '';
  });

  async function openTaskEdit(beforeEdit?: () => void): Promise<ReturnType<typeof createRoot>> {
    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} onClose={() => undefined} />);
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    // 面板挂载会 refreshAll()（含 race.list）；夹具在树打开前一刻写入，模拟「打开前
    // 赛马已在跑」的首帧场景，而不是等树渲染后再靠 store 跳变点亮。
    beforeEdit?.();
    const editBtn = [...host.querySelectorAll('button')].find((b) => b.getAttribute('aria-label') === '编辑');
    expect(editBtn).toBeDefined();
    await act(async () => {
      editBtn!.click();
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    return root;
  }

  it('按工作区/项目/聊天分组并呈现父子层级缩进、祖先穿透线与 ⇄ 切引擎符号', async () => {
    const sWs = mkSession({ id: 'w1', title: '工作区目标', workspaceId: 'ws-a', cwd: 'D:/ws/1', updatedAt: 5000 });
    const sRoot = mkSession({ id: 'r1', title: '根对话', cwd: 'D:/repo/solo', updatedAt: 4000 });
    const sChild1 = mkSession({ id: 'c1', parentId: 'r1', title: '子分支一', engine: 'kimi', cwd: 'D:\\repo\\solo\\', updatedAt: 3500 });
    const sGrand = mkSession({ id: 'g1', parentId: 'c1', title: '孙分支', engine: 'kimi', cwd: 'D:/repo/solo', updatedAt: 3000 });
    const sChild2 = mkSession({ id: 'c2', parentId: 'r1', title: '子分支二', engine: 'codex', cwd: 'D:/repo/solo', updatedAt: 2000 });
    const sChat = mkSession({ id: 'ch1', title: '纯聊对话', chatMode: 'chat', cwd: '', updatedAt: 1000 });

    const task: RemoteCronTask = {
      id: 't-tree',
      name: '手机树任务',
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      prompt: 'test',
      engine: 'codex',
      cwd: '',
      enabled: true,
      createdAt: 1,
      sessionIds: ['g1', 'ch1', 'c2', 'c1', 'w1', 'r1'],
    };

    useRemoteStore.setState({
      settings: {
        workspaces: [{ id: 'ws-a', name: '移动工作区', folderCount: 2, folders: ['1', '2'] }],
      } as never,
      sessions: [sWs, sRoot, sChild1, sGrand, sChild2, sChat] as never,
      archivedSessions: [] as never,
      crons: [task] as never,
      cronRuns: [] as never,
    });

    const root = await openTaskEdit();

    const text = host.textContent ?? '';
    expect(text).toContain('移动工作区');
    expect(text).toContain('solo');
    expect(text).toContain('聊天');
    expect(text).toContain('⇄');
    expect(text).not.toContain('↳');

    // 父始终排在子前
    expect(text.indexOf('根对话')).toBeLessThan(text.indexOf('子分支一'));
    expect(text.indexOf('子分支一')).toBeLessThan(text.indexOf('孙分支'));
    expect(text.indexOf('孙分支')).toBeLessThan(text.indexOf('子分支二'));

    // paddingLeft 梯级缩进：8px / 28px / 48px
    const r1Row = host.querySelector('[data-session-id="r1"]') as HTMLElement;
    const c1Row = host.querySelector('[data-session-id="c1"]') as HTMLElement;
    const g1Row = host.querySelector('[data-session-id="g1"]') as HTMLElement;
    expect(r1Row.style.paddingLeft).toBe('8px');
    expect(c1Row.style.paddingLeft).toBe('28px');
    expect(g1Row.style.paddingLeft).toBe('48px');

    // g1 在有后续一级兄弟 c2 时含 left: 16px 穿透纵线
    const g1Rail = g1Row.querySelector('div[aria-hidden="true"]')!;
    const g1Spans = [...g1Rail.querySelectorAll('span')] as HTMLElement[];
    expect(g1Spans.some((s) => s.style.left === '16px' && s.className.includes('top-0') && s.className.includes('bottom-0'))).toBe(true);

    await act(async () => root.unmount());
  });

  it('已绑定目标中运行、投递、后台与宿主赛马活跃态挂载星芒；等待人工/被打断不挂载', async () => {
    const running = mkSession({ id: 'running', title: '运行目标', status: 'running', updatedAt: 9000 });
    const idle = mkSession({ id: 'idle', title: '空闲目标', updatedAt: 0 });
    const dispatching = mkSession({ id: 'dispatching', title: '投递目标', updatedAt: 8000 });
    const background = mkSession({ id: 'background', title: '后台目标', updatedAt: 7000 });
    const racePlanning = mkSession({ id: 'race-planning', title: '赛马规划', updatedAt: 5000 });
    const raceBuilding = mkSession({ id: 'race-building', title: '赛马构建', updatedAt: 4000 });
    const raceJudgingPreview = mkSession({ id: 'race-judging-preview', title: '赛马初审', updatedAt: 3000 });
    const raceAwaiting = mkSession({ id: 'race-awaiting', title: '赛马待定', updatedAt: 2000 });
    const raceInterrupted = mkSession({ id: 'race-interrupted', title: '赛马被打断', updatedAt: 1500 });
    const raceMixed = mkSession({ id: 'race-mixed', title: '赛马混合', updatedAt: 1000 });
    const targetIds = [
      'running',
      'idle',
      'dispatching',
      'background',
      'race-planning',
      'race-building',
      'race-judging-preview',
      'race-awaiting',
      'race-interrupted',
      'race-mixed',
    ];
    const task: RemoteCronTask = {
      id: 't-running',
      name: '运行星轨',
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      prompt: 'test',
      engine: 'codex',
      cwd: '',
      enabled: true,
      createdAt: 1,
      sessionIds: targetIds,
    };
    useRemoteStore.setState({
      settings: {} as never,
      sessions: [
        running,
        idle,
        dispatching,
        background,
        racePlanning,
        raceBuilding,
        raceJudgingPreview,
        raceAwaiting,
        raceInterrupted,
        raceMixed,
      ] as never,
      archivedSessions: [] as never,
      dispatching: { dispatching: true },
      digests: { background: { id: 'background', bg: { alive: 1, pending: 0 } } },
      crons: [task] as never,
      cronRuns: [] as never,
    });

    const root = await openTaskEdit(() => {
      // 赛马在绑定树打开前就已存在：首帧即点亮，不依赖树挂载后的状态跳变。
      useRemoteStore.setState({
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
    });
    for (const id of [
      'running',
      'dispatching',
      'background',
      'race-planning',
      'race-building',
      'race-judging-preview',
      'race-mixed',
    ]) {
      expect(
        host.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`),
        `${id} 必须显示星轨`,
      ).not.toBeNull();
      expect(host.querySelectorAll(`[data-session-id="${id}"] .brand-sparkle`)).toHaveLength(3);
    }
    for (const id of ['race-awaiting', 'race-interrupted', 'idle']) {
      expect(
        host.querySelector(`[data-session-id="${id}"] .engine-orbit-ring`),
        `${id} 不得显示星轨`,
      ).toBeNull();
    }
    await act(async () => root.unmount());
  });

  it('穿透已归档中间祖先挂载最近存活父级、折叠分支/分组与单条移除', async () => {
    const ancestor = mkSession({ id: 'anc', title: '存活祖先', cwd: 'D:/proj', updatedAt: 4000 });
    const archivedMid = mkSession({ id: 'mid', parentId: 'anc', title: '已归档中间层', cwd: 'D:/proj', archivedAt: 1, updatedAt: 3000 });
    const leaf = mkSession({ id: 'leaf', parentId: 'mid', title: '穿层孙分支', cwd: 'D:/proj', updatedAt: 2000 });
    const orphan = mkSession({ id: 'orp', parentId: 'no-such-id', title: '孤儿目标', cwd: 'D:/proj', updatedAt: 1000 });

    const task: RemoteCronTask = {
      id: 't-arch',
      name: '穿层归档任务',
      cron: '0 9 * * *',
      crons: ['0 9 * * *'],
      prompt: 'test',
      engine: 'codex',
      cwd: '',
      enabled: true,
      createdAt: 1,
      sessionIds: ['leaf', 'orp', 'anc'],
    };

    useRemoteStore.setState({
      settings: {} as never,
      sessions: [ancestor, leaf, orphan] as never,
      archivedSessions: [archivedMid] as never,
      crons: [task] as never,
      cronRuns: [] as never,
    });

    const root = await openTaskEdit();

    expect(host.textContent).not.toContain('已归档中间层');
    const ancRow = host.querySelector('[data-session-id="anc"]') as HTMLElement;
    const leafRow = host.querySelector('[data-session-id="leaf"]') as HTMLElement;
    const orpRow = host.querySelector('[data-session-id="orp"]') as HTMLElement;
    expect(ancRow.style.paddingLeft).toBe('8px');
    expect(leafRow.style.paddingLeft).toBe('28px');
    expect(orpRow.style.paddingLeft).toBe('8px');

    // 折叠分支
    const collapseBranchBtn = ancRow.querySelector('button[aria-label="折叠分支"]') as HTMLButtonElement;
    expect(collapseBranchBtn).toBeTruthy();
    await act(async () => {
      collapseBranchBtn.click();
    });
    expect(host.textContent).not.toContain('穿层孙分支');

    const expandBranchBtn = host.querySelector('[data-session-id="anc"] button[aria-label="展开分支"]') as HTMLButtonElement;
    await act(async () => {
      expandBranchBtn.click();
    });
    expect(host.textContent).toContain('穿层孙分支');

    // 折叠组头
    const groupBtn = [...host.querySelectorAll('button[aria-expanded]')].find((b) => b.textContent?.includes('proj')) as HTMLButtonElement;
    expect(groupBtn.getAttribute('aria-expanded')).toBe('true');
    await act(async () => {
      groupBtn.click();
    });
    expect(host.textContent).not.toContain('穿层孙分支');
    await act(async () => {
      groupBtn.click();
    });
    expect(host.textContent).toContain('穿层孙分支');

    // 单条移除只移除 leaf
    const removeLeaf = host.querySelector('[data-session-id="leaf"] button[aria-label="移除"]') as HTMLButtonElement;
    await act(async () => {
      removeLeaf.click();
    });
    expect(host.textContent).not.toContain('穿层孙分支');
    expect(host.textContent).toContain('存活祖先');

    await act(async () => root.unmount());
  });

  it('新建表单切引擎时载入并保存设置中的默认模型与思考深度', async () => {
    useRemoteStore.setState({
      sessions: [],
      archivedSessions: [],
      crons: [],
      cronRuns: [],
      settings: {
        engineOrder: ['codex', 'dsh'],
        engineDefaults: { dsh: { modelId: 'deepseek-default', effort: 'high' } },
      } as never,
    });
    vi.mocked(client.call).mockImplementation(async (method: string) => {
      if (method === 'engine.listAvailable') {
        return [
          { id: 'codex', label: 'Codex', available: true },
          { id: 'dsh', label: 'DeepSeek Harness', available: true },
        ];
      }
      if (method === 'engine.settingsCatalog') {
        return {
          dsh: {
            models: [{ value: 'deepseek-default', label: 'DeepSeek Default', efforts: ['low', 'high'] }],
            defaultEfforts: ['low', 'high'],
            presets: [],
          },
        };
      }
      if (method === 'workspace.list' || method === 'cron.save') return [];
      if (method === 'cron.runs') return { runs: [] };
      return undefined as never;
    });

    const root = createRoot(host);
    await act(async () => {
      root.render(<CronSheet open={true} initialCreate={true} onClose={() => undefined} />);
    });
    typeNative(host.querySelector('input') as HTMLInputElement, '默认配置任务');
    typeNative(host.querySelector('textarea') as HTMLTextAreaElement, 'test');
    const dshBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === 'DSH');
    expect(dshBtn).toBeTruthy();
    await act(async () => { dshBtn!.click(); });

    expect(host.textContent).toContain('DeepSeek Default');
    expect(host.textContent).toContain('High');
    const saveBtn = [...host.querySelectorAll('button')].find((b) => b.textContent?.trim() === '保存');
    expect(saveBtn).toBeTruthy();
    await act(async () => { saveBtn!.click(); });

    const saveCall = vi.mocked(client.call).mock.calls.findLast((c) => c[0] === 'cron.save');
    const payload = (saveCall?.[1] as { task?: RemoteCronTask } | undefined)?.task;
    expect(payload?.engine).toBe('dsh');
    expect(payload?.modelId).toBe('deepseek-default');
    expect(payload?.effort).toBe('high');
    await act(async () => root.unmount());
  });
});
