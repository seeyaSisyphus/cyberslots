/**
 * webRecordingDigest — 录制步骤的「模型口径」纯逻辑（零平台依赖，跨端唯一真源）。
 *
 * 三件事：
 *  1. **语义定位器打分**（testid → role+name → text → CSS 兜底），并主动识别组件自动 ID
 *     （`el-id-9385-1322` / `:r1:` / `mui-…` / 长 hex）—— 这类 ID 一换构建就漂，
 *     绝不能作为首选定位。
 *  2. **动作归并**：`click combobox` + `select option` 合成一步 `select`
 *     （用户心智里「选了 X」是一步；两步 click 只是实现细节）。
 *  3. **定位器可信度**：能否被 Playwright 语义 API 直接解析；纯 CSS 兜底明确标为不可移植。
 *
 * 与注入层 `buildSelector` 的关系：**selector 是回放口径**（唯一 CSS，批注 recapture
 * 与后续 replay 依赖它），本模块只产出**模型口径** locator，两者互不替换 —— 模型口径
 * 进消息，回放口径留在步骤对象里（契约 151「模型口径与回放口径分离」）。
 */

import type { WebRecordingStep } from './webBrowser';
import { cutText } from './text';

/** 定位器来源（可信度从高到低；只有 role/text 是语义定位）。 */
export type RecordingLocatorSource = 'testid' | 'role' | 'text' | 'css';

export interface RecordingLocator {
  /** Playwright 形态的定位表达式（不带 `page.` 前缀，也不带动作方法）。 */
  expr: string;
  source: RecordingLocatorSource;
  /** false = 只能靠 CSS 兜底，且该 CSS 含自动 ID/深链（换构建或换组件实例即漂）。 */
  stable: boolean;
}

/** 自动/序号型 ID：组件库的计数器 ID、React `:r1:`、GUID、长 hex、纯数字。 */
const AUTO_ID_RES = [
  /^el-id-\d+(-\d+)?$/i, // Element Plus
  /^:r[0-9a-z]+:$/i, // React useId
  /^mui-\d+$/i, // MUI
  /^radix-[:a-z0-9]+$/i, // Radix
  /^headlessui-/i, // Headless UI
  /^react-select-\d+/i, // react-select
  /^downshift-\d+/i,
  /^rc[-_][a-z]+[-_]\d+$/i, // rc-* / antd 内部
  /^\d+$/,
  /^[0-9a-f]{8,}$/i, // 长 hex（uuid 去横线 / nanoid 片段）
  /^[0-9a-z_-]*\d{4,}[0-9a-z_-]*$/i, // 「主体 + 4 位以上数字」的实例号
];

/** 组件自动 ID 判定（`el-id-9385-1322` 这类绝不能进语义定位）。 */
export function isAutoId(id: string): boolean {
  const v = (id ?? '').trim();
  if (!v) return false;
  return AUTO_ID_RES.some((re) => re.test(v));
}

/** 定位器单引号转义（Playwright 表达式里的字符串实参）。 */
function quote(s: string): string {
  return `'${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
}

/** 压平空白并去首尾（引号内的换行能伪造 `## N` 行，必须在拼接前压平）。 */
export function flattenText(s: string | undefined, max: number): string {
  const v = (s ?? '').replace(/\s+/g, ' ').trim();
  return v.length > max ? cutText(v, max - 1) + '…' : v;
}

/** 步骤可读文本上限：消息里 `## N` 行与 locator 的 name 共用同一口径。 */
export const STEP_TEXT_MAX = 48;

/** 步骤的可读名（可访问名优先于元素文本）。`recordStepText` 直接复用它，防两处漂移。 */
export function stepDisplayName(s: Pick<WebRecordingStep, 'accessibleName' | 'elementText'>): string {
  return flattenText(s.accessibleName || s.elementText, STEP_TEXT_MAX);
}

/** 消息里 locator 行是否值得出：navigate 没有目标元素，纯 CSS 也会退化。 */
export function locatorForStep(step: WebRecordingStep): RecordingLocator | null {
  if (step.action === 'navigate') return null;
  const name = stepDisplayName(step);
  if (step.testId) {
    // testId 也是页面可控内容：压平空白并剥尖括号，避免伪造步骤行/闭合不可信块
    const tid = flattenText(step.testId, 64).replace(/[<>]/g, '');
    if (tid) return { expr: `getByTestId(${quote(tid)})`, source: 'testid', stable: true };
  }
  const role = flattenText(step.role, 32).toLowerCase();
  if (role && name) {
    return { expr: `getByRole(${quote(role)}, { name: ${quote(name)} })`, source: 'role', stable: true };
  }
  if (!role && name) {
    return { expr: `getByText(${quote(name)})`, source: 'text', stable: true };
  }
  const css = (step.selector ?? '').trim();
  if (!css) return null;
  return { expr: `locator(${quote(css)})`, source: 'css', stable: isStableCss(css) };
}

/** CSS 兜底是否「相对可移植」：无自动 ID、无位置型 `:nth-of-type` 长链、链路不深。 */
export function isStableCss(selector: string): boolean {
  const segs = selector.split(' > ');
  if (segs.length > 4) return false;
  if (segs.filter((s) => s.includes(':nth-of-type')).length > 1) return false;
  for (const seg of segs) {
    const hash = /#([^\s.#:[>]+)/.exec(seg);
    if (hash && isAutoId(hash[1] ?? '')) return false;
  }
  return true;
}

/** 归并后的一个「动作」（可能代表多个原始步骤）。 */
export interface RecordingAction {
  step: WebRecordingStep;
  /** 被吸收的原始步数（>0 = 这一步代表多步）。 */
  absorbed: number;
}

/** 该 click 步是不是「展开了某个下拉/弹层」的 combobox 点击（可被后续 select 吸收）。 */
function isComboboxLike(step: WebRecordingStep): boolean {
  if (step.role === 'combobox' || step.role === 'listbox') return true;
  return /expansion|expanded=|haspopup/i.test(step.ariaSnapshot ?? '');
}

/**
 * 被吸收的前一步（combobox 点击）可能承载「点开时才发的懒加载请求」与「点开时的 UI 变化」。
 * 这些信息若留在被丢弃的步骤上就会静默消失，因此**转移到保留步**（保留步已有则不覆盖）。
 */
function mergeAbsorbed(absorbed: WebRecordingStep, kept: WebRecordingStep): WebRecordingStep {
  return {
    ...kept,
    flow: kept.flow ?? absorbed.flow,
    effect: kept.effect ?? absorbed.effect,
    ui: kept.ui ?? absorbed.ui,
  };
}

/**
 * 动作归并：`click combobox` 紧跟 `select` → 只保留 `select` 一步。
 *
 * **保守判据**：必须「前一步是 combobox 点击」且「后一步是 select（来自选项点击或原生
 * change）」。用户点开下拉又点外面收起（无选项）时两步都保留 —— 归并本身是一种解释，
 * 解释错了模型会照着错信息改代码。
 */
export function mergeRecordingActions(steps: WebRecordingStep[]): RecordingAction[] {
  const out: RecordingAction[] = [];
  for (let i = 0; i < steps.length; i++) {
    const step = steps[i];
    if (!step) continue;
    const next = steps[i + 1];
    if (step.action === 'click' && isComboboxLike(step) && next?.action === 'select') {
      out.push({ step: mergeAbsorbed(step, next), absorbed: 1 });
      i += 1;
      continue;
    }
    out.push({ step, absorbed: 0 });
  }
  return out;
}

/** 将录制步骤编译为可直接粘贴运行的 Playwright `@playwright/test` 用例脚本（已复用动作归并与语义定位打分）。 */
export function generatePlaywrightScript(steps: WebRecordingStep[]): string {
  const merged = mergeRecordingActions(steps);
  const lines: string[] = [
    "import { test, expect } from '@playwright/test';",
    '',
    "test('recorded flow', async ({ page }) => {",
  ];

  if (merged.length === 0) {
    lines.push('  // No recorded steps');
    lines.push('});');
    return lines.join('\n');
  }

  for (const { step } of merged) {
    if (step.action === 'navigate') {
      if (step.url) lines.push(`  await page.goto(${quote(step.url)});`);
      continue;
    }
    const loc = locatorForStep(step);
    if (!loc) {
      lines.push(`  // skipped ${step.action}: missing locator`);
      continue;
    }
    if (step.framePath?.length) {
      lines.push(`  // frame: ${step.framePath.join(' > ')}`);
    }
    if (!loc.stable) {
      lines.push('  // note: CSS fallback locator (consider adding data-testid)');
    }
    const target = `page.${loc.expr}`;
    switch (step.action) {
      case 'click': {
        const opts =
          step.button === 'right'
            ? "{ button: 'right' }"
            : step.button === 'middle'
              ? "{ button: 'middle' }"
              : '';
        lines.push(`  await ${target}.click(${opts});`);
        break;
      }
      case 'dblclick':
        lines.push(`  await ${target}.dblclick();`);
        break;
      case 'fill':
        lines.push(`  await ${target}.fill(${step.redacted ? quote('/* REDACTED */') : quote(step.value ?? '')});`);
        break;
      case 'select':
        lines.push(`  await ${target}.selectOption(${quote(step.value ?? '')});`);
        break;
      case 'press':
        lines.push(`  await ${target}.press(${quote(step.value || 'Enter')});`);
        break;
      case 'check':
        lines.push(`  await ${target}.check();`);
        break;
      case 'uncheck':
        lines.push(`  await ${target}.uncheck();`);
        break;
      case 'setInputFiles':
        lines.push(`  await ${target}.setInputFiles(${quote(step.value || 'path/to/file')});`);
        break;
    }
  }

  lines.push('  void expect;');
  lines.push('});');
  return lines.join('\n');
}
