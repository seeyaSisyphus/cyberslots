// @vitest-environment jsdom
/**
 * RaceCircuit 行为测试（「统计」终点节点契约）：
 * - 六节点：五阶段 + 📊 统计终点，中文标签渲染
 * - done：六节点全部打勾定格，无进行中脉冲
 * - 「统计」节点可达即可点：done 时点击 = 跳完成页（onPick('done')）；
 *   未到达时不可点；回看中点它等价返回当前环节（同一 onPick 语义）
 * - 修复回环轮次标注挂在审计节点下方
 */

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { RaceStage } from '@shared/race';

import RaceCircuit from './RaceCircuit';

const roots: Root[] = [];

async function mount(props: { stage: RaceStage; repairRound?: number; hasRacerC?: boolean; onPick?: (s: RaceStage) => void }): Promise<{ container: HTMLDivElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(<RaceCircuit stage={props.stage} repairRound={props.repairRound ?? 0} hasRacerC={props.hasRacerC} onPick={props.onPick} />);
  });
  return { container };
}

afterEach(async () => {
  for (const root of roots.splice(0)) {
    await act(async () => {
      root.unmount();
    });
  }
  document.body.innerHTML = '';
});

/** 六个节点 = 六个 w-16 可点击簇（label 在其内）。 */
function nodes(container: HTMLDivElement): HTMLElement[] {
  return Array.from(container.querySelectorAll<HTMLElement>('div.w-16'));
}

describe('RaceCircuit · 「统计」终点节点', () => {
  it('渲染六个节点，末位为「统计」', async () => {
    const { container } = await mount({ stage: 'building' });
    const labels = nodes(container).map((n) => n.textContent ?? '');
    expect(labels).toHaveLength(6);
    // textContent 含节点图标字形（⚑/🔨/🛡/📊），按包含匹配。
    expect(labels[0]).toContain('双规划');
    expect(labels[1]).toContain('交叉反驳');
    expect(labels[2]).toContain('裁判');
    expect(labels[3]).toContain('执行');
    expect(labels[4]).toContain('审计');
    expect(labels[5]).toContain('统计');
  });

  it('有三个选手时（hasRacerC=true），首节点呈现「三规划」', async () => {
    const { container } = await mount({ stage: 'building', hasRacerC: true });
    const labels = nodes(container).map((n) => n.textContent ?? '');
    expect(labels[0]).toContain('三规划');
    expect(labels[1]).toContain('交叉反驳');
    expect(labels[2]).toContain('裁判');
    expect(labels[3]).toContain('执行');
    expect(labels[4]).toContain('审计');
    expect(labels[5]).toContain('统计');
  });

  it('done：六节点全部打勾定格，无脉冲（终局不闪烁）', async () => {
    const { container } = await mount({ stage: 'done' });
    const circles = nodes(container).map((n) => n.firstElementChild as HTMLElement);
    for (const c of circles) {
      expect(c.querySelector('svg.lucide-check')).not.toBeNull();
      expect(c.className).not.toContain('animate-pulse');
    }
  });

  it('done：「统计」节点可点击，onPick 收到 done（回看中点它 = 返回完成页）', async () => {
    const onPick = vi.fn();
    const { container } = await mount({ stage: 'done', onPick });
    const list = nodes(container);
    await act(async () => {
      list[5]!.click();
    });
    expect(onPick).toHaveBeenCalledWith('done');
    await act(async () => {
      list[0]!.click();
    });
    expect(onPick).toHaveBeenCalledWith('planning');
  });

  it('未到达「统计」时不可点（planning 阶段点击无效果）', async () => {
    const onPick = vi.fn();
    const { container } = await mount({ stage: 'planning', onPick });
    const list = nodes(container);
    await act(async () => {
      list[5]!.click();
      list[0]!.click();
    });
    // 只有已到达的双规划节点触发；统计不可点。
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith('planning');
  });

  it('修复回环：轮次标注出现在审计节点下方', async () => {
    const { container } = await mount({ stage: 'repairing', repairRound: 2 });
    expect(container.textContent).toContain('2');
    const auditNode = nodes(container)[4]!;
    expect(auditNode.textContent).toContain('2');
  });
});
