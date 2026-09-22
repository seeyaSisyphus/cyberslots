/**
 * @vitest-environment jsdom
 */
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { describe, expect, it } from 'vitest';
import { changeStatCh, DiffStat } from './changeStats';

describe('mobile changeStats 纯函数与组件测试', () => {
  describe('changeStatCh 列宽计算', () => {
    it('空清单保底「+0」「-0」宽度（2ch）', () => {
      expect(changeStatCh([])).toEqual({ addsCh: 2, delsCh: 2 });
    });

    it('符号位计入列宽，两列各自独立取最大', () => {
      expect(changeStatCh([{ adds: 2, dels: 9 }])).toEqual({ addsCh: 2, delsCh: 2 });
      // 「+123123」= 符号 + 6 位 = 7ch，− 列不受 + 数位数影响
      expect(changeStatCh([{ adds: 123123, dels: 4 }])).toEqual({ addsCh: 7, delsCh: 2 });
      // − 数很长时只有 − 列变宽
      expect(changeStatCh([{ adds: 2, dels: 123123 }])).toEqual({ addsCh: 2, delsCh: 7 });
    });

    it('多行混排：列宽由最长者决定', () => {
      expect(
        changeStatCh([
          { adds: 46, dels: 0 },
          { adds: 34, dels: 0 },
        ]),
      ).toEqual({ addsCh: 3, delsCh: 2 });
    });
  });

  describe('DiffStat 渲染契约', () => {
    it('正确渲染增删行数，负号严格使用 U+2212 真减号，且具备双列网格与 baseline 对齐', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<DiffStat adds={46} dels={0} ch={{ addsCh: 3, delsCh: 2 }} />);
      });

      const container = host.querySelector('span') as HTMLSpanElement;
      expect(container).toBeTruthy();
      expect(container.className).toContain('inline-grid');
      expect(container.className).toContain('items-baseline');
      expect(container.className).toContain('gap-x-2');
      expect(container.className).toContain('font-mono');
      expect(container.className).toContain('leading-none');
      expect(container.className).toContain('tabular-nums');
      expect(container.style.gridTemplateColumns).toBe('3ch 2ch');

      // 验证文本内容与符号
      expect(host.textContent).toContain('+46');
      expect(host.textContent).toContain('−0');
      // 严禁包含 ASCII 连字符 -0
      expect(host.textContent).not.toMatch(/(^|[^+])-[0-9]/);

      await act(async () => root.unmount());
      host.remove();
    });

    it('hideZero=true 时，0 的一侧渲染 invisible 占位保列位不塌缩', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<DiffStat adds={15} dels={0} hideZero={true} />);
      });

      const spans = host.querySelectorAll('span > span');
      expect(spans.length).toBe(2);
      // adds 显示
      expect(spans[0].className).not.toContain('invisible');
      expect(spans[0].textContent).toBe('+15');
      // dels 为 0 时 invisible 占位
      expect(spans[1].className).toContain('invisible');
      expect(spans[1].getAttribute('aria-hidden')).toBe('true');
      expect(spans[1].textContent).toBe('−0');

      await act(async () => root.unmount());
      host.remove();
    });

    it('加号列挂载 relative top-px，消除移动端 Android 等宽字体因 U+2212 触发 Fallback 带来的 1px 基线裂痕', async () => {
      const host = document.createElement('div');
      document.body.appendChild(host);
      const root = createRoot(host);

      await act(async () => {
        root.render(<DiffStat adds={4} dels={1} />);
      });

      const spans = host.querySelectorAll('span > span');
      expect(spans.length).toBe(2);
      // adds 拥有 relative top-px 下移 1px 补偿，与右列 dels 绝对对齐
      expect(spans[0].className).toContain('relative');
      expect(spans[0].className).toContain('top-px');
      // dels 不挂载多余偏移
      expect(spans[1].className).not.toContain('top-px');

      await act(async () => root.unmount());
      host.remove();
    });
  });
});
