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

import RaceAuditCard from './RaceAuditCard';
import { useI18nStore } from '../i18n';
import { useRemoteStore } from '../store/remoteStore';
import type { RemoteRaceGroup } from '../rpc/protocol';

function makeRace(overrides: Partial<RemoteRaceGroup> = {}): RemoteRaceGroup {
  return {
    id: 'race-audit-1',
    prompt: '审计卡 markdown 渲染',
    stage: 'repairing',
    repairRound: 1,
    roles: { auditor: { engine: 'codex', modelId: 'gpt-5' } },
    sessions: { auditor: 's-auditor' },
    roleViews: {},
    artifacts: {},
    finalPlanVersion: 0,
    hasFinalPlan: false,
    awaitingDecision: false,
    awaitingFinalize: false,
    preJudgeReviewing: false,
    maxRepairRounds: 3,
    interrupted: false,
    createdAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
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
            audit: { passed: false, issues: ['`QuestionPin.tsx` 的 `onJump` 改为必填'], hasBody: true },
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
            audit: { passed: false, issues: ['在 `mobile/src` 全量 grep **零命中**'], hasBody: true },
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
            audit: { passed: false, issues: ['问题一', '问题二'], hasBody: true },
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
          race={makeRace({ stage: 'done', audit: { passed: true, issues: [], hasBody: true } })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    expect(container.querySelector('code')).toBeNull();
    expect(container.textContent).not.toContain('·');
  });
});

/**
 * 审计中的**实时进展**回归锚点 —— 2026-09-29 用户报障「审计中怎么看不到实时进展」
 * （桌面同批修，此处锁手机端口径）。
 *
 * 事故：审计卡在审计中只渲染一行静态「审计中…」转圈，用户看不到审计员在干什么。
 * 审计是本流程里唯一完全依赖会话上下文、提示词不自包含的长回合（常跑数分钟）。
 */
describe('RaceAuditCard · 审计中实时进展', () => {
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

  it('审计中展示审计员的实时活动行（同 roleViews.auditor.activity 单一真源）', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            stage: 'auditing',
            audit: undefined,
            roleViews: { auditor: { status: 'running', finished: false, active: true, activity: '⚙ Read…' } },
          })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    // 实时活动必须可见 —— 此前只有静态「审计中…」一行
    expect(container.textContent).toContain('⚙ Read…');
  });

  it('点活动行打开该角色执行过程抽屉（手机端「点开看完整实时流」形态）', async () => {
    const onOpenLane = vi.fn();
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            stage: 'auditing',
            audit: undefined,
            roleViews: { auditor: { status: 'running', finished: false, active: true, activity: '⚙ Read…' } },
          })}
          onViewArtifact={vi.fn()}
          onOpenLane={onOpenLane}
        />,
      );
    });

    const btn = Array.from(container.querySelectorAll('button')).find((b) =>
      (b.textContent ?? '').includes('审计中'),
    );
    expect(btn).toBeTruthy();
    await act(async () => {
      btn!.click();
    });
    expect(onOpenLane).toHaveBeenCalledWith('auditor');
  });

  it('无活动行时仍展示审计中（不因缺 activity 而空白）', async () => {
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({ stage: 'auditing', audit: undefined, roleViews: {} })}
          onViewArtifact={vi.fn()}
        />,
      );
    });

    expect(container.textContent).toContain('审计中');
  });

  it('重审窗口（stage=auditing 且 audit 仍是旧 FAIL）也必须显示实时进展', async () => {
    // 修复后 stage 回到 'auditing'，而 `race.audit` 仍是打回本轮的那份旧 FAIL。
    // 若现场门写成 `stage === 'auditing' && !audit`，该窗口会落进 audit 分支：
    // 展示旧 FAIL 摘要 + 放行按钮，无实时活动行 —— 旧 FAIL 在视觉上与「新一轮
    // 审出 FAIL」不可区分，而重审每次修复后都有、且是分钟级。
    await act(async () => {
      root.render(
        <RaceAuditCard
          race={makeRace({
            stage: 'auditing',
            audit: { passed: false, issues: ['上一轮的旧问题'], hasBody: true },
            roleViews: { auditor: { status: 'running', finished: false, active: true, activity: '⚙ Read…' } },
          })}
          onViewArtifact={vi.fn()}
          onOpenLane={vi.fn()}
        />,
      );
    });

    // 现场实时进展可见
    expect(container.textContent).toContain('⚙ Read…');
    // 旧 FAIL 摘要不占位（它仍可经头部「查看报告」直达）
    expect(container.textContent).not.toContain('上一轮的旧问题');
  });
});
