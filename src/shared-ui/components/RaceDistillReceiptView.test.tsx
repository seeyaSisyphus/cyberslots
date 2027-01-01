/**
 * @vitest-environment jsdom
 *
 * RaceDistillReceiptView · 双行精致状态卡契约测试：
 *  ① idle / running / done 第一行：引擎图标插槽 + 目录短模型名 + 思考深度胶囊，右边「提炼需求」四字（running 为取消）；
 *  ② running 第二行（对齐 subagent 卡）：✦ + 等宽单行过程流；短句靠左紧跟 ✦，溢出才靠右贴尾并开左缘渐隐遮罩；
 *  ③ 无有效档位时省略胶囊；未传新 prop 时平滑退回既有形态；
 *  ④ done 态有待确认/历史图徽标时收进单行不折行第二行（无徽标仅单行），零 border / ring / card-sweep；
 *  ⑤ 预览节点 aria-hidden，外层保留静态 aria-label。
 */
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RaceDistillReceiptView, type RaceDistillReceiptLabels } from './RaceDistillReceiptView';

const LABELS: RaceDistillReceiptLabels = {
  trigger: '提炼需求',
  running: '正在提炼需求规格…',
  cancel: '取消',
  done: '已提炼',
  redistill: '重新提炼',
  undo: '撤销',
  retry: '重试',
  contaminated: '提炼被污染',
  errorPrefix: '提炼失败：',
  offerHint: '有可用的提炼稿',
  apply: '应用',
  dismiss: '忽略',
  pendingConfirm: (n) => `${n} 项待确认`,
  confirmOverwriteHint: '覆盖现有草稿？',
  confirmOverwriteAction: '覆盖',
};

const BASE_PROPS = {
  status: 'running' as const,
  showTrigger: false,
  hasPendingOffer: false,
  canUndo: false,
  pendingConfirmCount: 0,
  labels: LABELS,
  onStart: () => {},
  onCancel: () => {},
  onUndo: () => {},
  onApplyOffer: () => {},
  onDismissOffer: () => {},
};

describe('RaceDistillReceiptView · running 状态条', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => {
      root.unmount();
    });
    container.remove();
  });

  const render = (node: JSX.Element): void => {
    act(() => {
      root.render(node);
    });
  };

  const row = (): HTMLElement => container.querySelector('[data-testid="race-distill-running"]') as HTMLElement;
  const header = (): HTMLElement =>
    container.querySelector('[data-testid="race-distill-running-header"]') as HTMLElement;
  const previewBox = (): HTMLElement =>
    container.querySelector('[data-testid="race-distill-running-preview"]') as HTMLElement;

  it('running 双行卡：第一行身份锚点 + 取消，第二行 ✦ 等宽最新输出，零边框零扫光线', () => {
    const onCancel = vi.fn();
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        onCancel={onCancel}
        runningMeta={{ engine: 'codex', modelLabel: 'Gemini Hydrogen', effortLabel: 'Low' }}
        streamPreview="正在整理目标范围与待确认项"
        renderEngineIcon={(engine) => <span data-testid="fake-engine-icon" data-engine={engine} />}
      />,
    );

    const el = row();
    const hdr = header();
    expect(el).not.toBeNull();
    expect(hdr).not.toBeNull();
    // 第一行：身份锚点 + 右段取消
    const icon = hdr.querySelector('[data-testid="fake-engine-icon"]') as HTMLElement;
    expect(icon.getAttribute('data-engine')).toBe('codex');
    expect(hdr.querySelector('[data-testid="race-distill-running-model"]')?.textContent).toBe('Gemini Hydrogen');
    expect(hdr.querySelector('[data-testid="race-distill-running-effort"]')?.textContent).toBe('Low');
    const cancelBtn = [...hdr.querySelectorAll('button')].find((b) => b.textContent === '取消') as HTMLButtonElement;
    expect(cancelBtn).toBeTruthy();
    act(() => {
      cancelBtn.click();
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(hdr.className).toContain('h-7');
    expect(hdr.className).toContain('flex-nowrap');

    // 第二行：subagent 卡同款 ✦ + 等宽预览 + 细光标（短句靠左，不悬在最右）
    expect(previewBox().textContent).toContain('正在整理目标范围与待确认项');
    expect(previewBox().parentElement?.textContent).toContain('✦');
    expect(previewBox().parentElement?.className).toContain('font-mono');
    expect(previewBox().parentElement?.className).not.toContain('border-t');
    expect(el.querySelector('[data-testid="race-distill-running-cursor"]')).not.toBeNull();

    // 外壳零框中框、零扫光线
    const cls = el.className;
    expect(cls).toContain('overflow-hidden');
    expect(cls).toContain('basis-full');
    expect(cls).not.toContain('border');
    expect(cls).not.toContain('ring');
    expect(cls).not.toContain('card-sweep');
    // 高频预览节点对读屏隐藏；外层保留静态 aria-label
    expect(el.getAttribute('role')).toBe('status');
    expect(el.getAttribute('aria-label')).toContain('正在提炼需求规格…');
    expect(el.getAttribute('aria-label')).toContain('Gemini Hydrogen');
    expect(el.getAttribute('aria-label')).toContain('Low');
    expect(previewBox().querySelector('[aria-hidden="true"]')).not.toBeNull();
  });

  it('compact（移动端）第一行行高 h-8，模型短名弹性截断占满剩余宽度（不硬锁 96px）', () => {
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        compact
        runningMeta={{ engine: 'kimi', modelLabel: 'Gemini Hydrogen', effortLabel: 'Max' }}
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    expect(header().className).toContain('h-8');
    const model = container.querySelector('[data-testid="race-distill-running-model"]') as HTMLElement;
    expect(model.className).toContain('truncate');
    expect(model.className).toContain('min-w-0');
    expect(model.className).not.toContain('max-w-[96px]');
    expect(model.className).not.toContain('overflow');
  });

  it('等待首字阶段用 .activity-text 双层流光；流式到达后切实色滚尾并撤掉流光', () => {
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        runningMeta={{ engine: 'codex', modelLabel: 'GPT-5' }}
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    const waiting = previewBox().querySelector('.activity-text') as HTMLElement;
    expect(waiting).not.toBeNull();
    expect(waiting.getAttribute('data-text')).toBe(LABELS.running);
    expect(container.querySelector('[data-testid="race-distill-running-cursor"]')).toBeNull();

    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        runningMeta={{ engine: 'codex', modelLabel: 'GPT-5' }}
        streamPreview="首字已到"
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    expect(previewBox().querySelector('.activity-text')).toBeNull();
    expect(previewBox().textContent).toContain('首字已到');
    // 内层只做 nowrap，不与外层 overflow-hidden 混写 truncate（ui-guard U6）
    const inner = previewBox().firstElementChild as HTMLElement;
    expect(inner.className).toContain('whitespace-nowrap');
    expect(inner.className).not.toContain('truncate');
    expect(previewBox().className).toContain('overflow-hidden');
  });

  it('无有效档位时省略思考深度胶囊（不留空胶囊 / 悬空占位）', () => {
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        runningMeta={{ engine: 'codex', modelLabel: 'GPT-5', effortLabel: '   ' }}
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    expect(container.querySelector('[data-testid="race-distill-running-effort"]')).toBeNull();
    // aria-label 只拼接存在的段：不得留悬空分隔符
    expect(row().getAttribute('aria-label')).toBe('正在提炼需求规格… · Codex · GPT-5');

    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        runningMeta={{ engine: 'codex' }}
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    expect(container.querySelector('[data-testid="race-distill-running-effort"]')).toBeNull();
    expect(container.querySelector('[data-testid="race-distill-running-model"]')).toBeNull();
    expect(row().getAttribute('aria-label')).toBe(`${LABELS.running} · Codex`);
  });

  it('未传新 prop 时平滑退回既有纯等待文案形态', () => {
    render(<RaceDistillReceiptView {...BASE_PROPS} />);
    const el = row();
    expect(el).not.toBeNull();
    expect(el.querySelector('[data-testid="race-distill-running-model"]')).toBeNull();
    expect(el.querySelector('[data-testid="race-distill-running-effort"]')).toBeNull();
    expect(el.querySelector('[data-testid="race-distill-running-cursor"]')).toBeNull();
    expect(previewBox().querySelector('.activity-text')?.textContent).toBe(LABELS.running);
    expect([...el.querySelectorAll('button')].some((b) => b.textContent === '取消')).toBe(true);
  });

  it('左缘渐隐遮罩按「内层文本盒 vs 容器盒」实测宽度判定（scrollWidth 不统计 inline-start 溢出）', () => {
    const originalRect = Object.getOwnPropertyDescriptor(Element.prototype, 'getBoundingClientRect');
    const originalScrollWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'scrollWidth');
    const originalClientWidth = Object.getOwnPropertyDescriptor(Element.prototype, 'clientWidth');
    const BOX_WIDTH = 100;
    /**
     * 还原真实 Chromium 的关键事实：`justify-content:flex-end` 的 flex 行把溢出放在
     * inline-start 侧，`scrollWidth` **不统计**该侧 —— 容器 scrollWidth 恒等于 clientWidth。
     * 只有比较内层文本盒与容器盒的实测宽度才能判出溢出。
     */
    const stubGeometry = (textWidth: number): void => {
      Object.defineProperty(Element.prototype, 'scrollWidth', { configurable: true, get: () => BOX_WIDTH });
      Object.defineProperty(Element.prototype, 'clientWidth', { configurable: true, get: () => BOX_WIDTH });
      Object.defineProperty(Element.prototype, 'getBoundingClientRect', {
        configurable: true,
        value: function getRect(this: Element): DOMRect {
          const isBox = (this as HTMLElement).dataset?.testid === 'race-distill-running-preview';
          const width = isBox ? BOX_WIDTH : textWidth;
          return {
            width,
            height: 20,
            top: 0,
            left: 0,
            right: width,
            bottom: 20,
            x: 0,
            y: 0,
            toJSON: () => ({}),
          } as DOMRect;
        },
      });
    };
    const restore = (name: 'getBoundingClientRect' | 'scrollWidth' | 'clientWidth', desc: PropertyDescriptor | undefined): void => {
      if (desc) Object.defineProperty(Element.prototype, name, desc);
      else delete (Element.prototype as unknown as Record<string, unknown>)[name];
    };

    try {
      // 短句：文本盒 60 < 容器盒 100 → 靠左紧跟 ✦ 且不开遮罩
      stubGeometry(60);
      render(
        <RaceDistillReceiptView
          {...BASE_PROPS}
          runningMeta={{ engine: 'codex', modelLabel: 'GPT-5' }}
          streamPreview="短句"
        />,
      );
      expect(previewBox().style.maskImage).toBe('');
      expect(previewBox().className).toContain('justify-start');

      // 超宽句：文本盒 400 > 容器盒 100 → 靠右贴尾并开左缘渐隐（旧 scrollWidth 判定在此恒 false）
      stubGeometry(400);
      render(
        <RaceDistillReceiptView
          {...BASE_PROPS}
          runningMeta={{ engine: 'codex', modelLabel: 'GPT-5' }}
          streamPreview="超宽长句超宽长句超宽长句超宽长句超宽长句超宽长句"
        />,
      );
      expect(previewBox().style.maskImage).toContain('linear-gradient');
      expect(previewBox().className).toContain('justify-end');
      // 遮罩挂在外层容器（承担 overflow-hidden + 左缘 mask），内层 span 只做 nowrap
      expect(previewBox().className).toContain('overflow-hidden');
      expect((previewBox().firstElementChild as HTMLElement).className).not.toContain('truncate');
    } finally {
      restore('getBoundingClientRect', originalRect);
      restore('scrollWidth', originalScrollWidth);
      restore('clientWidth', originalClientWidth);
    }
  });

  it('idle 态单行展示引擎图标 + 模型 + 思考深度，右边纯四字「提炼需求」（无额外图标）', () => {
    const onStart = vi.fn();
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        status="idle"
        showTrigger
        onStart={onStart}
        runningMeta={{ engine: 'codex', modelLabel: 'Gemini Hydrogen', effortLabel: 'Low' }}
        renderEngineIcon={(engine) => <span data-testid="fake-engine-icon" data-engine={engine} />}
      />,
    );
    const idleRow = container.querySelector('[data-testid="race-distill-idle"]') as HTMLElement;
    expect(idleRow).not.toBeNull();
    expect(idleRow.className).toContain('h-7');
    expect(idleRow.querySelector('[data-testid="race-distill-model"]')?.textContent).toBe('Gemini Hydrogen');
    expect(idleRow.querySelector('[data-testid="race-distill-effort"]')?.textContent).toBe('Low');
    const trigger = idleRow.querySelector('[data-testid="race-distill-trigger"]') as HTMLButtonElement;
    expect(trigger.textContent).toBe('提炼需求');
    expect(trigger.querySelector('svg')).toBeNull();
    act(() => {
      trigger.click();
    });
    expect(onStart).toHaveBeenCalledTimes(1);
  });

  it('done 态保持第一行身份 + 撤销 + 四字「提炼需求」；徽标收进单行第二行不换行', () => {
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        status="done"
        canUndo
        pendingConfirmCount={5}
        onJumpPendingConfirm={() => {}}
        inheritedImages={{
          count: 1,
          limit: 10,
          remaining: 10,
          mode: 'all',
          onChangeMode: () => {},
        }}
        labels={{
          ...LABELS,
          inheritedImages: (n) => `含 ${n} 张历史图`,
          inheritedImagesDrop: '不带历史图',
        }}
        runningMeta={{ engine: 'codex', modelLabel: 'Gemini Hydrogen', effortLabel: 'Low' }}
        renderEngineIcon={() => <span data-testid="fake-engine-icon" />}
      />,
    );
    const doneCard = container.querySelector('[data-testid="race-distill-done"]') as HTMLElement;
    expect(doneCard).not.toBeNull();
    // 第一行：身份锚点 + 撤销 + 提炼需求（非「重新提炼」）
    expect(doneCard.querySelector('[data-testid="race-distill-model"]')?.textContent).toBe('Gemini Hydrogen');
    expect(doneCard.querySelector('[data-testid="race-distill-effort"]')?.textContent).toBe('Low');
    expect(doneCard.querySelector('[data-testid="race-distill-trigger"]')?.textContent).toBe('提炼需求');
    expect(doneCard.textContent).not.toContain('重新提炼');
    expect(doneCard.textContent).toContain('撤销');
    // 第二行：单行横向微标条（flex-nowrap），不折行
    const metaRow = doneCard.querySelector('[data-testid="race-distill-done-meta"]') as HTMLElement;
    expect(metaRow).not.toBeNull();
    expect(metaRow.className).toContain('flex-nowrap');
    expect(metaRow.textContent).toContain('5 项待确认');
    expect(metaRow.textContent).toContain('含 1 张历史图');

    // 无徽标时只渲染第一行，不留空第二行
    render(
      <RaceDistillReceiptView
        {...BASE_PROPS}
        status="done"
        canUndo
        runningMeta={{ engine: 'codex', modelLabel: 'Gemini Hydrogen', effortLabel: 'Low' }}
      />,
    );
    expect(container.querySelector('[data-testid="race-distill-done-meta"]')).toBeNull();
  });
});
