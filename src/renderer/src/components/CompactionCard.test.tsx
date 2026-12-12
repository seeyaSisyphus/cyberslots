/**
 * @vitest-environment jsdom
 */
import { createRoot, type Root } from 'react-dom/client';
import { act } from 'react';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CompactionCard } from './CompactionCard';
import { setI18nLang } from '../i18nLang';

describe('CompactionCard (桌面端)', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    // 全新安装默认语言已改为 en（df276b09e）；本用例锚定中文文案，显式切 zh。
    setI18nLang('zh');
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    setI18nLang('en');
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  it('渲染进行中状态（含 BrandSpinner 与流光文字）', () => {
    act(() => {
      root.render(<CompactionCard title="正在压缩上下文…" status="in_progress" />);
    });
    expect(container.textContent).toContain('正在压缩上下文…');
    expect(container.querySelector('.activity-text')).not.toBeNull();
  });

  it('渲染完整对称百分比完成态（含释放胶囊与前后对比轨）', () => {
    act(() => {
      root.render(
        <CompactionCard
          title="已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k"
          status="completed"
        />,
      );
    });
    expect(container.textContent).toContain('已压缩上下文');
    expect(container.textContent).toContain('−922k');
    expect(container.textContent).toContain('(92.2%)');
    expect(container.textContent).toContain('释放');
    expect(container.textContent).toContain('932k');
    expect(container.textContent).toContain('(93.2%)');
    expect(container.textContent).toContain('10.4k');
    expect(container.textContent).toContain('(1.0%)');
  });

  it('渲染自动压缩标题', () => {
    act(() => {
      root.render(
        <CompactionCard
          title="已自动压缩上下文：194k (97.1%) → 93.5k (46.8%) · 释放 101k"
          status="completed"
        />,
      );
    });
    expect(container.textContent).toContain('已自动压缩上下文');
    expect(container.textContent).toContain('−101k');
    expect(container.textContent).toContain('(50.3%)');
  });
  it('兼容处理存量多行纯文本（自动剥离前置正在压缩行）', () => {
    act(() => {
      root.render(
        <CompactionCard
          text={'正在压缩上下文...\n\n已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k'}
        />,
      );
    });
    expect(container.textContent).toContain('已压缩上下文');
    expect(container.textContent).toContain('−922k');
    expect(container.textContent).toContain('932k');
    expect(container.textContent).toContain('10.4k');
    expect(container.textContent).not.toContain('正在压缩上下文...');
  });

  // ── 兜底正文（无指标形态）───────────────────────────────────────────────
  it('无指标但带附加说明 → 原文完整铺出且保留换行（严禁单行截断吞正文）', () => {
    act(() => {
      root.render(<CompactionCard text={'已压缩上下文\n第一行说明\n第二行说明'} />);
    });
    const body = container.querySelector('.whitespace-pre-wrap');
    expect(body).not.toBeNull();
    expect(body!.textContent).toBe('已压缩上下文\n第一行说明\n第二行说明');
  });

  it('纯标记 → 只由标题标签呈现一次，不重复双写', () => {
    act(() => {
      root.render(<CompactionCard text="已压缩上下文" />);
    });
    expect(container.textContent).toBe('已压缩上下文');
    expect(container.querySelector('.whitespace-pre-wrap')).toBeNull();
  });

  // ── 失败 / 未压缩（2026-09-30 事故：上游 400 超窗时压缩回合报错）────────────
  it('★ 压缩失败态：出「上下文压缩失败」而**不得**落到「已压缩上下文」（失败是红，不是完成）', () => {
    act(() => {
      root.render(<CompactionCard title="上下文压缩失败" status="failed" />);
    });
    expect(container.textContent).toContain('上下文压缩失败');
    expect(container.textContent).not.toContain('已压缩上下文');
    expect(container.querySelector('.text-err')).not.toBeNull();
  });

  it('回合正常结束却无压缩结果：出「未发生压缩」（灰，非完成态）', () => {
    act(() => {
      root.render(<CompactionCard title="未发生压缩" status="canceled" />);
    });
    expect(container.textContent).toContain('未发生压缩');
    expect(container.textContent).not.toContain('已压缩上下文');
  });

  it('★ 终态卡标题仍是进行态文案（重启/中断留下的那张）：仍按终态渲染，不得再转圈', () => {
    // 加载期收敛把 in_progress 改成 canceled 但**不改标题**，而 parseCompaction
    // 对「正在压缩上下文…」判进行态 —— 终态分支必须排在 in_progress 判定之前，
    // 否则事故那张卡在用户手机上永远转圈（审核实证的死角）。
    act(() => {
      root.render(<CompactionCard title="正在压缩上下文…" status="canceled" />);
    });
    expect(container.textContent).toContain('未发生压缩');
    expect(container.querySelector('.activity-text')).toBeNull();
    expect(container.textContent).not.toContain('正在压缩上下文');
  });

  it('★ 桌面端进行态与完成态统一声明 w-full 与 rounded-2xl（满宽整行对齐，彻底消除孤儿窄卡与尺寸跳变）', () => {
    // 1. 进行态：声明 w-full、rounded-2xl、px-3.5，严禁被 max-w-xl 约束或未声明满宽退化为小气泡
    act(() => {
      root.render(<CompactionCard title="正在压缩上下文…" status="in_progress" />);
    });
    const inProgressEl = container.firstElementChild as HTMLElement;
    expect(inProgressEl.className).toContain('w-full');
    expect(inProgressEl.className).toContain('rounded-2xl');
    expect(inProgressEl.className).toContain('px-3.5');
    expect(inProgressEl.className).not.toContain('max-w-xl');
    expect(inProgressEl.className).not.toContain('max-w-lg');

    // 2. 完成态：声明 w-full、rounded-2xl、px-3.5，严禁被 max-w-lg 截断在 512px
    act(() => {
      root.render(
        <CompactionCard
          title="已压缩上下文：932k (93.2%) → 10.4k (1.0%) · 释放 922k"
          status="completed"
        />,
      );
    });
    const completedEl = container.firstElementChild as HTMLElement;
    expect(completedEl.className).toContain('w-full');
    expect(completedEl.className).toContain('rounded-2xl');
    expect(completedEl.className).toContain('px-3.5');
    expect(completedEl.className).not.toContain('max-w-lg');
    expect(completedEl.className).not.toContain('max-w-xl');
  });

  // ── 不可解析标题：绝不冒认成功（2026-10-03 omp 事故）──────────────────────
  it('★ 事故锚点：失败原文 + status=completed → 如实铺原文，**不得**出现「已压缩上下文」', () => {
    // 事故落库实证：omp 把 `Compaction failed: Nothing to compact (session too small)`
    // 当成 completed 卡发出（适配器 catch-all 硬编码）。旧实现在此处渲染出
    // 折角图标 +「已压缩上下文」并把原文整个丢弃 —— 失败静默伪装成功。
    act(() => {
      root.render(
        <CompactionCard
          title="Compaction failed: Nothing to compact (session too small)"
          status="completed"
        />,
      );
    });
    expect(container.textContent).toContain('Nothing to compact (session too small)');
    expect(container.textContent).not.toContain('已压缩上下文');
  });

  it('failed 卡带引擎原文 → 通用标签与「原因行」同时可见（原因不再被丢弃）', () => {
    act(() => {
      root.render(
        <CompactionCard
          title="Compaction failed: Nothing to compact (session too small)"
          status="failed"
        />,
      );
    });
    expect(container.textContent).toContain('上下文压缩失败');
    expect(container.textContent).toContain('Nothing to compact (session too small)');
  });

  it('failed 卡标题就是通用标签 → 不重复铺原因行（零双写）', () => {
    act(() => {
      root.render(<CompactionCard title="上下文压缩失败" status="failed" />);
    });
    expect(container.textContent).toBe('上下文压缩失败');
  });

  it('空白标题且不可解析 → 不渲染（严禁只有边框没有内容的空壳）', () => {
    act(() => {
      root.render(<CompactionCard title="   " status="completed" />);
    });
    expect(container.firstElementChild).toBeNull();
  });

  it('原因为纯标记（中断留下的进行态文案）→ 不铺原因行，也不得复读进行态文案', () => {
    act(() => {
      root.render(<CompactionCard title="正在压缩上下文…" status="canceled" />);
    });
    expect(container.textContent).toBe('未发生压缩');
  });
});
