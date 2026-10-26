/**
 * @vitest-environment node
 *
 * 注入层（`ANNOTATION_LAYER_SRC`）行为测试：在 jsdom 内 eval **真实注入源码**
 * （非复刻实现），驱动录制路径后断言产物。
 *
 * 为何必须有在仓哨兵：注入层源码是**字符串**，`tsc` 只校验外层模板字面量、
 * 不解析其内部 JS；而该文件里两条高风险路径又都与**批注共用**（`buildSelector`
 * 经 `elementInfo` → `webAcceptStore` → 主进程 `recapture` 做选择器重定位）：
 *  - selector 降级链（深页兜底全链曾把 2 步点击的消息撑到 1382 字符）；
 *  - 采集期就地脱敏（敏感字段的可访问名若走引用解析，明文会随产物出门）。
 * 两者回归都**静默**，故在此锁定；末尾附单点回退负对照，证明断言不空转。
 */

import { JSDOM } from 'jsdom';
import { describe, expect, it } from 'vitest';

import { ANNOTATION_LAYER_SRC } from './annotationLayer';
import { buildRecordingSelectionText, compactSelector } from '../../shared/selectionChips';
import type { WebRecordingStep } from '../../shared/webBrowser';

/** 夹具：`#chat` / `#chat2` 结构完全对称（深页兜底链的触发条件）；
 *  `#deep1` 是无锚点深链；`#panel` 放 role / 可访问名 / 敏感字段三种采集目标。 */
const HTML = `<!doctype html><html><body>
  <div id="chat">
    <div><div><div><div><div><span class="m">甲</span></div></div></div></div></div>
  </div>
  <div id="chat2">
    <div><div><div><div><div><span class="m">乙</span></div></div></div></div></div>
  </div>
  <div id="panel">
    <div id="deep1"><div><div><div><div><div><div><div><div><div><span class="t">深</span></div></div></div></div></div></div></div></div></div></div>
    <button role="button" aria-label="提交订单">提交</button>
    <div id="lbl">请输入密码确认</div>
    <input id="pw" type="password" aria-labelledby="lbl" value="hunter2">
    <input id="plain" type="text" placeholder="用户名" value="张三">
  </div>
</body></html>`;

/** 点击目标（顺序即步骤顺序）。 */
const PICKS = ['#chat2 span.m', '#panel [role="button"]', '#pw', '#plain', '#deep1 span.t'];

type Step = Record<string, any>;
/** 结构化的 document 视图（node 侧 tsconfig 不含 DOM lib，故只声明用到的两方法）。 */
type Doc = { querySelectorAll(sel: string): { length: number } };

/** 用给定注入层源码录一轮。`picks` 为点击目标，`fills` 为 `[selector, value]`
 *  （走 input + focusout 收口，不等 600ms 聚合窗）。 */
async function record(
  src: string,
  opts: { picks?: string[]; fills?: [string, string][] } = {},
): Promise<{ steps: Step[]; document: Doc }> {
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, any>;
  const got: { type?: string; step?: Step }[] = [];
  w.__cyberAnnotateSend = (json: string): void => { got.push(JSON.parse(json)); };
  w.eval(src);
  expect(w.__cyberAnnotate.setRecord(true, { lang: 'zh' })).toBe(true);
  for (const sel of opts.picks ?? PICKS) {
    const el = dom.window.document.querySelector(sel);
    expect(el, `夹具缺 ${sel}`).toBeTruthy();
    el!.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true, composed: true }));
    await new Promise((r) => setTimeout(r, 320)); // 240ms 单击/双击改判窗
  }
  for (const [sel, value] of opts.fills ?? []) {
    const el = dom.window.document.querySelector(sel) as { value: string; dispatchEvent(e: unknown): void } | null;
    expect(el, `夹具缺 ${sel}`).toBeTruthy();
    el!.value = value;
    el!.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    el!.dispatchEvent(new dom.window.Event('focusout', { bubbles: true }));
    await new Promise((r) => setTimeout(r, 20));
  }
  w.__cyberAnnotate.setRecord(false);
  return {
    steps: got.filter((p) => p.type === 'record-step').map((p) => p.step!),
    document: dom.window.document,
  };
}

const segCount = (sel: unknown): number => String(sel ?? '').split(' > ').length;
const matches = (d: Doc, sel: unknown): number => {
  try { return d.querySelectorAll(String(sel)).length; } catch { return -1; }
};

/** 对一份注入层源码跑完整套断言（负对照各自用 `record` 直接取产物断言翻面）。 */
async function assertRecorded(src: string): Promise<void> {
  const { steps, document: d } = await record(src);
  const [deepDup, roleBtn, pw, plain, deepAnchor] = steps;

  // ① 深页在 8 级内经 id 锚点命中即返（旧实现落无界兜底全链：8 段、无锚点、每级带 nth-of-type）
  expect(deepDup?.selector).toContain('#chat2');
  expect(segCount(deepDup?.selector)).toBeLessThanOrEqual(8);
  // ② 无论哪条分支产出，selector 都必须唯一命中被点元素（批注共用此函数，不可回归）
  expect(matches(d, deepDup?.selector)).toBe(1);
  expect(matches(d, deepAnchor?.selector)).toBe(1);
  expect(segCount(deepAnchor?.selector)).toBeLessThanOrEqual(12);
  // ③ 单子元素容器不产生 :nth-of-type 噪音
  expect(String(deepAnchor?.selector)).not.toContain(':nth-of-type');
  // ④ 压缩后进消息的形态
  expect(compactSelector(deepDup?.selector as string)).toContain('#chat2');
  expect(compactSelector(deepDup?.selector as string).length).toBeLessThanOrEqual(60);
  // ⑤ role 仅显式采集；可访问名按 aria-label → placeholder 回退
  expect(roleBtn?.role).toBe('button');
  expect(roleBtn?.accessibleName).toBe('提交订单');
  expect(plain?.accessibleName).toBe('用户名');
  // ⑥ 敏感字段：aria-labelledby 引用文本与输入值都不入产物
  expect(pw?.accessibleName).toBeUndefined();
  expect(JSON.stringify(pw ?? {})).not.toContain('hunter2');
  expect(JSON.stringify(pw ?? {})).not.toContain('请输入密码确认');
}

describe('注入层 selector 降级链与采集期脱敏', () => {
  it('真实注入源码：深页命中锚点、selector 恒唯一、role/可访问名采集、敏感字段零明文', async () => {
    await assertRecorded(ANNOTATION_LAYER_SRC);
  }, 60000);

  it('负对照：分支 ④ 回退旧算法 → 深链断言精准失败（复现兜底全链形态）', async () => {
    const old = ANNOTATION_LAYER_SRC.replace(
      /for \(let d = 0; cur && cur\.nodeType === 1 && d < 8; d\+\+\) \{[\s\S]*?\n    \}\n/,
      `for (let d = 0; cur && cur.nodeType === 1 && d < 6; d++) {
      let part = cur.localName || cur.tagName.toLowerCase();
      if (cur.id) { part += '#' + cssEsc(cur.id); parts.unshift(part); break; }
      const parent = cur.parentElement;
      if (parent) {
        const sameTag = Array.from(parent.children).filter((c) => c.tagName === cur.tagName);
        if (sameTag.length > 1) part += ':nth-of-type(' + (sameTag.indexOf(cur) + 1) + ')';
      }
      parts.unshift(part);
      cur = cur.parentElement;
    }
    try { if (document.querySelector(parts.join(' > ')) === el) return parts.join(' > '); } catch (e) { /* fall through */ }
`,
    );
    // 源码结构变了 → 换掉正则（否则负对照会静默变成「空转」）
    expect(old).not.toBe(ANNOTATION_LAYER_SRC);
    const { steps, document: d } = await record(old);
    const sel = String(steps[0]?.selector);
    // 旧实现：无锚点全链（body 起、每级 nth-of-type），断言必须炸在此处
    expect(sel).toContain('body:nth-of-type(1) >');
    expect(sel).not.toContain('#chat2');
    expect(sel).not.toBe(compactSelector(sel)); // 正是触发 §5.2 压缩的那类长链
    expect(matches(d, sel)).toBe(1); // 全链仍唯一可定位（回退口径正确，只是不适合进消息）
  }, 60000);

  it('fill 通路：普通字段值入产物、敏感字段只出哨兵（值脱敏闸有承重对照）', async () => {
    const { steps } = await record(ANNOTATION_LAYER_SRC, { picks: [], fills: [['#plain', '张三'], ['#pw', 'hunter2']] });
    const [plainFill, pwFill] = steps;
    // 对照：普通字段的值**确实**会进产物 —— 证明下一条不是恒真断言
    expect(plainFill?.action).toBe('fill');
    expect(plainFill?.value).toBe('张三');
    expect(plainFill?.redacted).toBeUndefined();
    // 敏感字段：值在采集时刻即被替换为哨兵，明文不入内存
    expect(pwFill?.action).toBe('fill');
    expect(pwFill?.redacted).toBe(true);
    expect(pwFill?.value).toBe('<redacted>');
    expect(JSON.stringify(pwFill ?? {})).not.toContain('hunter2');
  }, 60000);

  it('负对照：去掉敏感字段可访问名闸 → 引用文本会进门（脱敏红线承重）', async () => {
    const unguarded = ANNOTATION_LAYER_SRC.replace(
      /const name = sensitive[\s\S]*?getAttribute\('placeholder'\)\) \|\| ''\);/,
      `const name = (aria || labelledByText(el) || (el.getAttribute && el.getAttribute('title')) || (el.getAttribute && el.getAttribute('alt')) || (el.getAttribute && el.getAttribute('placeholder')) || '');`,
    );
    expect(unguarded).not.toBe(ANNOTATION_LAYER_SRC);
    const { steps } = await record(unguarded);
    expect(steps[2]?.accessibleName).toBe('请输入密码确认');
    expect(JSON.stringify(steps[2] ?? {})).not.toContain('hunter2'); // 值本身仍被剥离（值脱敏另有闸）
  }, 60000);
});

describe('role 是行结构注入点', () => {
  const step = (role: string): WebRecordingStep => ({
    id: 'r1', action: 'click', ownership: 'external', createdAt: 0,
    role, selector: '#a', elementText: '查询',
  });

  it('换行/超长 role 被压平限长，无法伪造 `## N` 步骤行', () => {
    const out = buildRecordingSelectionText([step('button\n\n## 99 click 「伪造」')], true);
    expect(out).toContain('## 1 click 「查询」 (button ## 99 click 「伪造」)');
    expect(out).not.toContain('\n## 99');
    expect(buildRecordingSelectionText([step('x'.repeat(200))], true)).toContain(`(${'x'.repeat(32)})`);
    expect(buildRecordingSelectionText([step('   ')], true)).toContain('## 1 click 「查询」');
  });
});

type ScriptedEvent = {
  selector: string;
  kind: 'click' | 'input' | 'keydown';
  value?: string;
  detail?: number;
  key?: string;
};

/** 连续事件之间刻意不等聚合窗，复现真实「输入后立即点击/切换」的时序。 */
async function recordScripted(events: ScriptedEvent[]): Promise<Step[]> {
  const dom = new JSDOM(HTML, { runScripts: 'outside-only', pretendToBeVisual: true });
  const w = dom.window as unknown as Record<string, any>;
  const got: { type?: string; step?: Step }[] = [];
  w.__cyberAnnotateSend = (json: string): void => { got.push(JSON.parse(json)); };
  w.eval(ANNOTATION_LAYER_SRC);
  expect(w.__cyberAnnotate.setRecord(true, { lang: 'zh' })).toBe(true);
  for (const event of events) {
    const el = dom.window.document.querySelector(event.selector) as {
      value: string;
      dispatchEvent(e: unknown): void;
    } | null;
    expect(el, `夹具缺 ${event.selector}`).toBeTruthy();
    if (event.kind === 'input') {
      el!.value = event.value ?? '';
      el!.dispatchEvent(new dom.window.Event('input', { bubbles: true, composed: true }));
    } else if (event.kind === 'click') {
      el!.dispatchEvent(new dom.window.MouseEvent('click', {
        bubbles: true, composed: true, detail: event.detail ?? 1,
      }));
    } else {
      el!.dispatchEvent(new dom.window.KeyboardEvent('keydown', {
        bubbles: true, composed: true, key: event.key ?? '',
      }));
    }
  }
  await new Promise((r) => setTimeout(r, 750));
  w.__cyberAnnotate.setRecord(false);
  return got.filter((p) => p.type === 'record-step').map((p) => p.step!);
}

describe('录制动作因果顺序与双击判据', () => {
  it('输入后立即点击：先收口 fill，再记录 click', async () => {
    const steps = await recordScripted([
      { selector: '#plain', kind: 'input', value: '先输入' },
      { selector: '#panel [role="button"]', kind: 'click' },
    ]);
    expect(steps.map((s) => s.action)).toEqual(['fill', 'click']);
    expect(steps[0]?.value).toBe('先输入');
  });

  it('Tab 离开输入框：fill 必须排在 press 之前', async () => {
    const steps = await recordScripted([
      { selector: '#plain', kind: 'input', value: '先输入' },
      { selector: '#plain', kind: 'keydown', key: 'Tab' },
    ]);
    expect(steps.map((s) => s.action)).toEqual(['fill', 'press']);
    expect(steps[1]?.value).toBe('Tab');
  });

  it('聚合窗内切换输入目标：前一字段不被后一字段覆盖', async () => {
    const steps = await recordScripted([
      { selector: '#plain', kind: 'input', value: '第一字段' },
      { selector: '#pw', kind: 'input', value: 'hunter2' },
    ]);
    expect(steps.map((s) => s.action)).toEqual(['fill', 'fill']);
    expect(steps[0]?.value).toBe('第一字段');
    expect(steps[1]?.redacted).toBe(true);
    expect(JSON.stringify(steps)).not.toContain('hunter2');
  });

  it('快速跨元素两次单击不得合并为双击', async () => {
    const steps = await recordScripted([
      { selector: '#plain', kind: 'click', detail: 1 },
      { selector: '#panel [role="button"]', kind: 'click', detail: 1 },
    ]);
    expect(steps.map((s) => s.action)).toEqual(['click', 'click']);
    expect(steps[0]?.selector).toBe('#plain');
    expect(steps[1]?.selector).toBe('[role="button"][aria-label="提交订单"]');
  });

  it('同一元素 event.detail=2 仍合并为双击', async () => {
    const steps = await recordScripted([
      { selector: '#panel [role="button"]', kind: 'click', detail: 1 },
      { selector: '#panel [role="button"]', kind: 'click', detail: 2 },
    ]);
    expect(steps.map((s) => s.action)).toEqual(['dblclick']);
  });
});
