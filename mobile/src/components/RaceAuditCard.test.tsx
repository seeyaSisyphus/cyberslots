// @vitest-environment jsdom
/**
 * RaceAuditCard 手机端审计卡测试：
 * - 未通过时的问题条目是**从审计正文提取的 markdown 片段**（含 `路径`、**加粗** 等），
 *   必须走行内 markdown 管线渲染 —— 严禁纯文本直出（否则用户看到裸反引号/星号）。
 *   实测事故：手机端审计卡把 `QuestionPin.tsx`、`**零命中**` 原样吐给用户，
 *   与「查看报告」抽屉里的渲染结果不一致。
 */

import { act } from 'react';
import type { Root } from 'react-dom/client';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RaceViewModel } from '@shared/raceViewModel';
import {
  makeTestRaceViewModel,
  type MakeTestRaceViewModelOptions,
  type TestRaceGroupOverrides,
} from '@test/raceViewModelFixture';
import RaceAuditCard from './RaceAuditCard';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';

function makeRace(
  overrides: TestRaceGroupOverrides = {},
  options: MakeTestRaceViewModelOptions = {},
): RaceViewModel<string> {
  return makeTestRaceViewModel(
    {
      id: 'race-audit-1',
      prompt: '审计卡 markdown 渲染',
      stage: 'repairing',
      repairRound: 1,
      roles: { auditor: { engine: 'codex', modelId: 'gpt-5' } },
      sessions: { auditor: 's-auditor' },
      maxRepairRounds: 3,
      createdAt: 1000,
      updatedAt: 2000,
      ...overrides,
    },
    {},
    { includeBodies: false, ...options },
  );
}

describe('RaceAuditCard · 问题条目行内 markdown', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      overrideRaceAudit: vi.fn().mockResolvedValue(true),
      showToast: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('行内代码渲染为 <code> 胶囊，不再把反引号原样吐给用户', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            audit: { passed: false, issues: ['`QuestionPin.tsx` 的 `onJump` 改为必填'], body: 'full' },
          })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    // 1. 反引号必须已被 markdown 解析吃掉，正文里不能出现裸反引号
    expect(container.textContent).not.toContain('`');
    // 2. 行内代码走 <code> 元素，且保留原文
    const code = container.querySelector('code');
    expect(code).not.toBeNull();
    expect(code?.textContent).toBe('QuestionPin.tsx');
    // 3. 文本仍完整可读
    expect(container.textContent).toContain('的');
    expect(container.textContent).toContain('onJump');
  });

  it('加粗语法渲染为 <strong>，不再把星号原样吐给用户', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            audit: { passed: false, issues: ['在 `mobile/src` 全量 grep **零命中**'], body: 'full' },
          })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    expect(container.textContent).not.toContain('**');
    const strong = container.querySelector('strong');
    expect(strong).not.toBeNull();
    expect(strong?.textContent).toBe('零命中');
  });

  it('问题条目保留项目符号前缀，逐条独立成行', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            audit: { passed: false, issues: ['问题一', '问题二'], body: 'full' },
          })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    const rows = Array.from(container.querySelectorAll('div')).filter((d) =>
      (d.className ?? '').includes('items-start'),
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]?.textContent).toContain('·');
    expect(rows[0]?.textContent).toContain('问题一');
    expect(rows[1]?.textContent).toContain('问题二');
  });

  it('通过态不渲染问题列表（只有一行结论）', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({ stage: 'done', audit: { passed: true, issues: [], body: 'full' } })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('code')).toBeNull();
    expect(container.textContent).not.toContain('·');
  });

  it('问题超过 5 条时仅保留右上角单一「查看报告」入口，不再在人工放行上方重复渲染', async () => {
    const onViewArtifact = vi.fn();
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            audit: {
              passed: false,
              issues: ['问题 1', '问题 2', '问题 3', '问题 4', '问题 5', '问题 6', '问题 7'],
              body: '审计报告正文',
            },
          })}
          onViewArtifact={onViewArtifact}
        />,
      );
    });

    const viewButtons = Array.from(container.querySelectorAll('button')).filter((b) =>
      b.textContent?.includes('查看报告'),
    );
    expect(viewButtons).toHaveLength(1);
    expect(viewButtons[0]?.textContent?.trim()).toBe('查看报告');
    expect(container.textContent).not.toContain('查看报告 →');
    expect(container.textContent).toContain('人工放行');

    await act(async () => {
      viewButtons[0]?.click();
    });
    expect(onViewArtifact).toHaveBeenCalledTimes(1);
    expect(onViewArtifact).toHaveBeenCalledWith('audit', '审计报告');
  });
});

/**
 * 审计进行中的实时进展**归属审计角色卡**（2026-10-27 用户裁决）：
 * 审计卡此前自带一条可点活动行，与「裁决与实施」区的审计角色卡同播同一会话 ——
 * 同屏两张卡、两套采样节奏。现统一为：
 *  - `stage='auditing'` → 审计卡不渲染（返回 null），实时活动行与「点开执行过程
 *    抽屉」由审计角色卡承担（RacePage 的 executionRoles 已含 auditor）；
 *  - 重审窗口（旧 FAIL 仍在 `race.audit`）同样让位：旧报告经产物区「审计报告」
 *    芯片直达，现场只看角色卡，杜绝「旧 FAIL 被当成新一轮结论」。
 *  - 结论/放行/查看报告仍在审计卡（repairing/done）。
 */
describe('RaceAuditCard · 审计中让位给审计角色卡', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    useI18nStore.setState({ locale: 'zh' });
    useRemoteStore.setState({
      overrideRaceAudit: vi.fn().mockResolvedValue(true),
      showToast: vi.fn(),
    });
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
    vi.restoreAllMocks();
  });

  it('审计中（无结论）：审计卡不渲染，不再重复播实时活动行', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace(
            { stage: 'auditing', audit: undefined },
            { sessionStatuses: { auditor: 'running' }, activities: { auditor: '⚙ Read…' } },
          )}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toBe('');
  });

  it('重审窗口（旧 FAIL 仍在）：审计卡同样让位，旧报告走产物芯片', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace(
            {
              stage: 'auditing',
              audit: { passed: false, issues: ['上一轮的旧问题'], body: 'full' },
            },
            { sessionStatuses: { auditor: 'running' }, activities: { auditor: '⚙ Read…' } },
          )}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    // 同屏只允许一个实时流出口：审计卡整卡让位（角色卡在 RacePage 里播）。
    expect(container.textContent).toBe('');
  });

  it('修复回环（repairing）：审计卡恢复为结论/放行面（无实时活动行）', async () => {
    const onViewArtifact = vi.fn();
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace(
            {
              stage: 'repairing',
              audit: { passed: false, issues: ['需修复 A'], body: 'full' },
            },
            { sessionStatuses: { auditor: 'running' }, activities: { auditor: '⚙ Read…' } },
          )}
          onViewArtifact={onViewArtifact}
        />,
      );
    });

    expect(container.textContent).toContain('需修复 A');
    // 实时活动行不得出现在结论卡里（那是审计角色卡的事）。
    expect(container.textContent).not.toContain('⚙ Read…');
    expect(container.textContent).toContain('查看报告');
  });

  it('人工放行按钮走 3s 武装确认并在 race.id 切换时复位', async () => {
    vi.useFakeTimers();
    const overrideRaceAudit = vi.fn().mockResolvedValue(true);
    useRemoteStore.setState({ overrideRaceAudit });
    const race = makeRace({
      stage: 'repairing',
      audit: { passed: false, issues: ['需修复 A'], body: 'full' },
    });

    await act(async () => {
      root.render(<RaceAuditCard race={race} onViewArtifact={vi.fn()} />);
    });

    const findOverrideBtn = () =>
      Array.from(container.querySelectorAll('button')).find(
        (b) => b.textContent?.includes('人工放行') || b.textContent?.includes('确认放行'),
      )!;

    await act(async () => {
      findOverrideBtn().click();
    });
    expect(overrideRaceAudit).not.toHaveBeenCalled();
    expect(findOverrideBtn().textContent).toContain('确认放行？');

    await act(async () => {
      vi.advanceTimersByTime(3000);
    });
    expect(findOverrideBtn().textContent).toContain('人工放行');

    await act(async () => {
      findOverrideBtn().click();
    });
    expect(findOverrideBtn().textContent).toContain('确认放行？');

    await act(async () => {
      root.render(<RaceAuditCard race={{ ...race, id: 'race-audit-2' }} onViewArtifact={vi.fn()} />);
    });
    expect(findOverrideBtn().textContent).toContain('人工放行');

    await act(async () => {
      findOverrideBtn().click();
    });
    await act(async () => {
      findOverrideBtn().click();
    });
    expect(overrideRaceAudit).toHaveBeenCalledWith('race-audit-2');
    vi.useRealTimers();
  });
});
