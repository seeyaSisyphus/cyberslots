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

async function mount(props: {
  stage: RaceStage;
  repairRound?: number;
  repairEnd?: 'passed' | 'failed';
  hasRacerC?: boolean;
  onPick?: (s: RaceStage) => void;
  onPickRepair?: () => void;
}): Promise<{ container: HTMLDivElement }> {
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  roots.push(root);
  await act(async () => {
    root.render(
      <RaceCircuit
        stage={props.stage}
        repairRound={props.repairRound ?? 0}
        repairEnd={props.repairEnd}
        hasRacerC={props.hasRacerC}
        onPick={props.onPick}
        onPickRepair={props.onPickRepair}
      />,
    );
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

/** 回环支线（无回环时不存在）。 */
function queryLoop(container: HTMLDivElement): HTMLElement | null {
  return container.querySelector<HTMLElement>('div.absolute.flex.flex-col.items-center');
}

function loop(container: HTMLDivElement): HTMLElement {
  const el = queryLoop(container);
  if (!el) throw new Error('repair loop branch not rendered');
  return el;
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

  it('节点标签强制单行不折行（避免英文 Dual/Triple planning、Cross-rebuttal 在 w-16 簇内换行）', async () => {
    const { container } = await mount({ stage: 'building', hasRacerC: true });
    for (const node of nodes(container)) {
      const label = node.querySelector('span');
      expect(label?.className).toContain('whitespace-nowrap');
    }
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
      // 第 0 个节点是**当前进行中**的节点 → 按新契约不可点（点了会立刻被判成
      // 回看，横幅说只读而内容是现场）。改点第 1 个（未到达）验证同样无效果。
      list[1]!.click();
    });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('进行中的节点不可点（回看入口只对已完成节点开放）', async () => {
    const onPick = vi.fn();
    const { container } = await mount({ stage: 'building', onPick });
    await act(async () => {
      nodes(container)[3]!.click(); // 执行 = 当前节点
    });
    expect(onPick).not.toHaveBeenCalled();
    await act(async () => {
      nodes(container)[0]!.click(); // 双规划 = 已完成 → 可回看
    });
    expect(onPick).toHaveBeenCalledWith('planning');
  });

  it('修复回环：轮次标注挂在回环支线上（审计节点下方），不再挤在审计节点内', async () => {
    const { container } = await mount({ stage: 'repairing', repairRound: 2 });
    // 审计节点自身只承载标签，不承载轮次（归属修正：轮次属于回环支线）。
    const auditNode = nodes(container)[4]!;
    expect(auditNode.textContent).not.toContain('⟲');
    expect(loop(container).textContent).toContain('修复第 2 轮');
  });

  it('修复回环：未发生过回环时整条支线不渲染（电路与无回环时逐像素一致）', async () => {
    const { container } = await mount({ stage: 'building', repairRound: 0 });
    expect(queryLoop(container)).toBeNull();
  });

  it('修复回环：回环进行中审计节点呈回环态（err 配色 + 🛡，不打勾、不脉冲）', async () => {
    const { container } = await mount({ stage: 'repairing', repairRound: 1 });
    const orb = nodes(container)[4]!.firstElementChild as HTMLElement;
    expect(orb.className).toContain('border-err');
    expect(orb.className).not.toContain('animate-pulse');
    expect(orb.textContent).toContain('🛡');
    expect(orb.querySelector('svg.lucide-check')).toBeNull();
  });

  it('修复回环：已收场时标注结局，且仍可点进逐轮回看', async () => {
    const onPickRepair = vi.fn();
    const { container } = await mount({
      stage: 'done',
      repairRound: 1,
      repairEnd: 'passed',
      onPickRepair,
    });
    expect(loop(container).textContent).toContain('修复 1 轮');
    expect(loop(container).textContent).toContain('后通过');
    // 收官后回看回环是主要用途之一 —— 必须仍可点。
    await act(async () => {
      loop(container).click();
    });
    expect(onPickRepair).toHaveBeenCalledTimes(1);
  });

  it('修复回环：未通过结局如实标注', async () => {
    const { container } = await mount({ stage: 'done', repairRound: 5, repairEnd: 'failed' });
    expect(loop(container).textContent).toContain('修复 5 轮');
    expect(loop(container).textContent).toContain('未通过');
  });

  it('修复回环：支线上扬处与执行/审计图标中心对齐（非 3.5×格宽误算）', async () => {
    const { container } = await mount({ stage: 'repairing', repairRound: 1 });
    const arc = loop(container);
    // jsdom 的 cssstyle 会把 calc((100% - 64px) * 0.6 + 31.5px) 规范化为加法交换顺序
    expect([
      'calc((100% - 64px) * 0.6 + 31.5px)',
      'calc(31.5px + 0.6 * (100% - 64px))',
    ]).toContain(arc.style.left);
    expect([
      'calc((100% - 64px) * 0.2 + 1px)',
      'calc(1px + 0.2 * (100% - 64px))',
    ]).toContain(arc.style.width);
    // 验证典型容器宽度下描边中线（left+0.5 / left+width-0.5）严格等于 i=3,4 图标圆心 (i*S + 32)
    for (const width of [480, 720, 960]) {
      const slot = (width - 64) / 5;
      const leftPx = (width - 64) * 0.6 + 31.5;
      const widthPx = (width - 64) * 0.2 + 1;
      expect(leftPx + 0.5).toBeCloseTo(3 * slot + 32, 6);
      expect(leftPx + widthPx - 0.5).toBeCloseTo(4 * slot + 32, 6);
    }
  });

  it('修复回环：支线可点进逐轮回看（含键盘 Enter）', async () => {
    const onPickRepair = vi.fn();
    const { container } = await mount({ stage: 'auditing', repairRound: 2, onPickRepair });
    const arc = loop(container);
    expect(arc.getAttribute('role')).toBe('button');
    await act(async () => {
      arc.click();
    });
    expect(onPickRepair).toHaveBeenCalledTimes(1);
    await act(async () => {
      arc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    expect(onPickRepair).toHaveBeenCalledTimes(2);
  });

  it('修复回环：无可回看轮次时不传 onPickRepair → 弧线只展示、不可点（第 1 轮正在跑）', async () => {
    // 父层在「无已收笔轮次」时根本不传 onPickRepair（见 RaceView 的
    // repairReviewTarget）—— 弧线仍展示以表达「正在返工」，但不可交互。
    const { container } = await mount({ stage: 'repairing', repairRound: 1 });
    const arc = loop(container);
    expect(arc.getAttribute('role')).toBeNull();
    expect(arc.className).not.toContain('cursor-pointer');
    // 轮次文案仍在（弧线的存在本身是信息）。
    expect(arc.textContent).toContain('修复第 1 轮');
  });

  it('修复回环：回环期间「执行」节点不可点（它是当前位置，回看入口在支线）', async () => {
    const onPick = vi.fn();
    const { container } = await mount({ stage: 'repairing', repairRound: 1, onPick });
    const buildNode = nodes(container)[3]!;
    await act(async () => {
      buildNode.click();
    });
    expect(onPick).not.toHaveBeenCalled();
    // 审计节点同样不可点：它正处回环态（本轮的触发报告已由支线承载）。
    await act(async () => {
      nodes(container)[4]!.click();
    });
    expect(onPick).not.toHaveBeenCalled();
  });

  it('修复回环：已收场时「执行」节点可点回看', async () => {
    const onPick = vi.fn();
    const { container } = await mount({ stage: 'done', repairRound: 1, onPick });
    await act(async () => {
      nodes(container)[3]!.click();
    });
    expect(onPick).toHaveBeenCalledWith('building');
  });
});
