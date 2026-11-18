/**
 * @vitest-environment node
 *
 * 录制「模型口径」纯逻辑测试：语义定位器打分（含自动 ID 排除）与动作归并。
 *
 * 这两条是产物可读性的承重墙：
 *  - 定位器若把 `el-id-9385-1322` 这类计数器 ID 当首选，流程换个人/换次构建就复现不了；
 *  - 归并若判据松了（例如只要是 click 就吸收），产物会把「点开又关掉」写成「选了值」，
 *    模型会照着错信息改代码 —— 所以负对照必须证明「不该合的不合」。
 */

import { describe, expect, it } from 'vitest';

import type { WebRecordingStep } from './webBrowser';
import { generatePlaywrightScript, isAutoId, isStableCss, locatorForStep, mergeRecordingActions } from './webRecordingDigest';

const step = (over: Partial<WebRecordingStep> = {}): WebRecordingStep => ({
  id: 'r1',
  action: 'click',
  ownership: 'external',
  createdAt: 0,
  ...over,
});

describe('isAutoId（组件自动 ID 主动降级）', () => {
  it('计数器/GUID/纯数字 ID 判为自动', () => {
    expect(isAutoId('el-id-9385-1322')).toBe(true); // Element Plus
    expect(isAutoId(':r1:')).toBe(true); // React useId
    expect(isAutoId('mui-3')).toBe(true);
    expect(isAutoId('radix-:r5:')).toBe(true);
    expect(isAutoId('12345')).toBe(true);
    expect(isAutoId('a1b2c3d4e5f6')).toBe(true);
    expect(isAutoId('row-20240101')).toBe(true);
  });

  it('语义化 ID 不误伤', () => {
    for (const id of ['publish-btn', 'main', 'app', 'user-42', 'login_form', 'chat2']) {
      expect(isAutoId(id), id).toBe(false);
    }
  });
});

describe('locatorForStep（语义优先，CSS 兜底）', () => {
  it('data-testid 是第一优先级', () => {
    const loc = locatorForStep(step({ testId: 'publish-btn', role: 'button', accessibleName: '发布' }));
    expect(loc).toMatchObject({ expr: "getByTestId('publish-btn')", source: 'testid', stable: true });
  });

  it('role + 可访问名 → getByRole（引号转义）', () => {
    const loc = locatorForStep(step({ role: 'combobox', accessibleName: "发布'依赖" }));
    expect(loc?.expr).toBe("getByRole('combobox', { name: '发布\\'依赖' })");
    expect(loc?.source).toBe('role');
  });

  it('只有文本 → getByText；只有 CSS → locator() 且按自动 ID 标不可移植', () => {
    expect(locatorForStep(step({ elementText: '发布' }))?.expr).toBe("getByText('发布')");
    const auto = locatorForStep(step({ selector: '#el-id-9385-1322' }));
    expect(auto).toMatchObject({ source: 'css', stable: false });
    const stable = locatorForStep(step({ selector: '#publish-btn' }));
    expect(stable).toMatchObject({ source: 'css', stable: true });
  });

  it('navigate 没有目标元素 → 不出定位器', () => {
    expect(locatorForStep(step({ action: 'navigate', url: 'https://a.b/c' }))).toBeNull();
  });

  it('isStableCss：深链与自动 ID 都不稳', () => {
    expect(isStableCss('body > div:nth-of-type(1) > div:nth-of-type(2) > span:nth-of-type(1)')).toBe(false);
    expect(isStableCss('#el-id-1-2 > span')).toBe(false);
    expect(isStableCss('#app > span')).toBe(true);
  });
});

describe('mergeRecordingActions（保守归并）', () => {
  it('combobox 点击 + 选项 → 合成一步 select', () => {
    const out = mergeRecordingActions([
      step({ id: 'a', action: 'click', role: 'combobox' }),
      step({ id: 'b', action: 'select', value: 'main branch' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.step.id).toBe('b');
    expect(out[0]?.absorbed).toBe(1);
  });

  it('aria 快照里的 expanded 也算「展开了下拉」，可被吸收', () => {
    const out = mergeRecordingActions([
      step({ id: 'a', action: 'click', role: undefined, ariaSnapshot: 'combobox "分支" [expanded=true]' }),
      step({ id: 'b', action: 'select', value: 'main branch' }),
    ]);
    expect(out.map((x) => x.step.id)).toEqual(['b']);
  });

  it('负对照：普通按钮点击 + select 不得合并（点开又关不能写成「选了值」）', () => {
    const out = mergeRecordingActions([
      step({ id: 'a', action: 'click', role: 'button' }),
      step({ id: 'b', action: 'select', value: 'main branch' }),
    ]);
    expect(out.map((x) => x.step.id)).toEqual(['a', 'b']);
    expect(out.every((x) => x.absorbed === 0)).toBe(true);
  });

  it('负对照：combobox 点击后面不是 select（点外面收起）→ 两步都留', () => {
    const out = mergeRecordingActions([
      step({ id: 'a', action: 'click', role: 'combobox' }),
      step({ id: 'b', action: 'click', role: 'button' }),
    ]);
    expect(out.map((x) => x.step.id)).toEqual(['a', 'b']);
  });

  it('归并保真：被吸收步骤的 flow/ui/effect 转移到保留步', () => {
    const out = mergeRecordingActions([
      step({ id: 'a', action: 'click', role: 'combobox', effect: 'GET /api/opts → 200', flow: { req: '' }, ui: ['(none)'] }),
      step({ id: 'b', action: 'select', value: 'main branch' }),
    ]);
    expect(out).toHaveLength(1);
    expect(out[0]?.step.effect).toBe('GET /api/opts → 200');
    expect(out[0]?.step.flow).toEqual({ req: '' });
    expect(out[0]?.step.ui).toEqual(['(none)']);
  });

  it('没有前导 combobox 点击时 select 原样保留', () => {
    const out = mergeRecordingActions([step({ id: 'b', action: 'select', value: 'x' })]);
    expect(out).toHaveLength(1);
  });
});

describe('generatePlaywrightScript', () => {
  it('按语义定位器与归并结果生成可运行 Playwright 测试脚本，且屏蔽 redacted 敏感输入', () => {
    const script = generatePlaywrightScript([
      step({ id: 'n', action: 'navigate', url: 'https://example.com/login' }),
      step({ id: 'f', action: 'fill', testId: 'pwd', value: 'secret', redacted: true }),
      step({ id: 'c1', action: 'click', role: 'combobox', accessibleName: 'Role' }),
      step({ id: 's1', action: 'select', role: 'combobox', accessibleName: 'Role', value: 'admin' }),
      step({ id: 'btn', action: 'click', selector: '#el-id-9385-1322' }),
    ]);
    expect(script).toContain("import { test, expect } from '@playwright/test';");
    expect(script).toContain("await page.goto('https://example.com/login');");
    expect(script).toContain("await page.getByTestId('pwd').fill('/* REDACTED */');");
    expect(script).not.toContain('secret');
    expect(script).toContain("await page.getByRole('combobox', { name: 'Role' }).selectOption('admin');");
    expect(script).toContain('CSS fallback locator');
  });
});
