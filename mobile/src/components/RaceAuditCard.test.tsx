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
