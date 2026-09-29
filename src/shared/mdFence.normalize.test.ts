/**
 * mdFence 判定层单测（2026-09-30 根治）：analyzeFences / 内容判据 /
 * normalizeMarkdownForRender 的不变量。
 *
 * 与 `mdFence.test.ts`（既有 46 例，钉死旧口径四个导出的语义）**分文件**：
 * 那边一行不动，这里只加新判据与新入口的用例。
 */

import { describe, expect, it } from 'vitest';

import {
  MD_FENCE_MAX_ROUNDS,
  PROSE_EXEMPT_LANGS,
  analyzeFences,
  detectProseSignals,
  hasUnclosedFence,
  isFenceOnlyText,
  isEngineBookkeepingText,
  looksLikeProseBlock,
  mdTextHash,
  normalizeMarkdownForRender,
  repairStrayFence,
  setMdFenceObserver,
  shouldRenderCodeBlockAsProse,
  type MdFenceEvent,
} from './mdFence';
import {
  MD_FENCE_INCIDENT_EXPECTED,
  MD_FENCE_INCIDENT_LEGACY,
  MD_FENCE_INCIDENT_META,
  MD_FENCE_INCIDENT_TEXT,
} from './mdFenceIncident';

const L = (...lines: string[]): string => lines.join('\n');

describe('事故固件自证（逐字节原文 + 旧逻辑重放证据）', () => {
  it('固件是事故消息 text 的逐字节原文（97 行 / 3359 字符）', () => {
    expect(MD_FENCE_INCIDENT_TEXT.split('\n')).toHaveLength(MD_FENCE_INCIDENT_META.lines);
    expect(MD_FENCE_INCIDENT_TEXT.length).toBe(MD_FENCE_INCIDENT_META.chars);
    expect(MD_FENCE_INCIDENT_META.lines).toBe(97);
    expect(MD_FENCE_INCIDENT_META.chars).toBe(3359);
    // 首行：``` 直接粘着整句中文（这就是被当成 info string 的那句）
    expect(MD_FENCE_INCIDENT_TEXT.split('\n')[0]).toBe(
      '```现在赛马选手（规划方案、交叉反驳、裁判融合、审计）在**底层架构与运行协议上已经完全支持 DSH 标准模式（standard preset）**，只是在**前端界面层保留了历史的禁选闸门**。',
    );
  });

  it('旧逻辑重放：hasUnclosedFence=false 且 repairStrayFence=UNCHANGED（配平≠意图正确）', () => {
    expect(hasUnclosedFence(MD_FENCE_INCIDENT_TEXT)).toBe(MD_FENCE_INCIDENT_LEGACY.hasUnclosedFence);
    expect(hasUnclosedFence(MD_FENCE_INCIDENT_TEXT)).toBe(false);
    expect(repairStrayFence(MD_FENCE_INCIDENT_TEXT)).toBe(MD_FENCE_INCIDENT_TEXT);
    expect(MD_FENCE_INCIDENT_LEGACY.repairUnchanged).toBe(true);
  });
});

describe('analyzeFences', () => {
  it('配平与否都产出配对（不再以「是否未闭合」作为分析前置）', () => {
    const a = analyzeFences(L('前文', '', '```ts', 'const a = 1;', '```', '', '后文'));
    expect(a.pairs).toHaveLength(1);
    expect(a.pairs[0]!.open.index).toBe(2);
    expect(a.pairs[0]!.close.index).toBe(4);
    expect(a.pairs[0]!.open.info).toBe('ts');
    expect(a.unpaired).toHaveLength(0);
    expect(a.hasUnclosed).toBe(false);
  });

  it('未配对开栏进入 unpaired，且 hasUnclosed 与 hasUnclosedFence 恒等价', () => {
    const samples = [
      '前文\n\n```js\nconst a = 1;\n```\n\n后文段落',
      '看这段：\n```ts\nconst a = 1;',
      '```py\nprint(1)\n',
      '~~~~md\n# hi\n',
      '````md\n```js\nx\n```\n',
      '```',
      '纯文本没有任何围栏',
      '',
      '正文：\n\n    ```js\n    x\n\n后续',
      '```a`b\nx\n\n尾',
      '```js\r\nlet x = 1;\r\n',
      '````````````### 一、文字下那块背景色条是什么？\n\n```tsx\nx\n```\n',
    ];
    for (const s of samples) {
      expect(analyzeFences(s).hasUnclosed, JSON.stringify(s)).toBe(hasUnclosedFence(s));
      expect(analyzeFences(s).unpaired.length > 0, JSON.stringify(s)).toBe(hasUnclosedFence(s));
    }
  });

  it('codeLines = 已配平块的开闭栏之间 + 未配对开栏之后的全部行', () => {
    const a = analyzeFences(L('```ts', 'a', '```', '', '```', 'tail1', 'tail2'));
    expect([...a.codeLines].sort((x, y) => x - y)).toEqual([1, 5, 6]);
  });

  it('事故原文：三个配对全部产出，外层开栏 info 是整句中文', () => {
    const a = analyzeFences(MD_FENCE_INCIDENT_TEXT);
    expect(a.unpaired).toHaveLength(0); // 旧判据正是因为「无未闭合」而早退
    expect(a.pairs).toHaveLength(3);
    expect(a.pairs[0]!.open.index).toBe(0);
    expect(a.pairs[0]!.open.info).toContain('现在赛马选手');
    // 外层开栏吞掉了内层 ```ts，故原始文本里它**不是**独立配对（info 为空的裸块）
    expect(a.pairs[1]!.open.index).toBe(38);
    expect(a.pairs[1]!.open.info).toBe('');
    // 归一后外层围栏被摘除，内层 ts 才浮出来成为独立配对（这正是修复的可见结果）
    const norm = analyzeFences(normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT));
    expect(norm.pairs.map((p) => p.open.info)).toEqual(['ts', '', '']);
  });
});

describe('内容判据 looksLikeProseBlock / detectProseSignals', () => {
  it('纯代码块不算正文', () => {
    expect(looksLikeProseBlock(L('const a = 1;', 'const b = 2;', 'export default a;'))).toBe(false);
    expect(looksLikeProseBlock(L('function f(): void {', '  return;', '}'))).toBe(false);
    expect(looksLikeProseBlock('')).toBe(false);
    expect(looksLikeProseBlock('   \n  ')).toBe(false);
  });

  it('事故正文块算正文（ATX 标题 + 有序列表两类齐中）', () => {
    const body = L(
      '### 一、现状：底层已通，前端为什么还锁着？',
      '',
      '1. **历史包袱（已失效）**：',
      '   最早 DSH 仅支持 `minimal` 模式（单持久 Shell）。',
      '2. **底层已解决**：',
      '   2026-09-26 接入 `standard` 模式后问题已消除。',
    );
    const sig = detectProseSignals(body);
    expect(sig.headingLines).toEqual([0]);
    expect(sig.listLines.length).toBeGreaterThanOrEqual(2);
    expect(looksLikeProseBlock(body)).toBe(true);
  });

  it('单类命中不够（ASCII 示意图的中文线框不得被判成正文）', () => {
    // 仅「长自然语言段落」一类命中 → hits=1 < 2 → 不是正文（保护裸围栏示意图）
    const ascii = L(
      '  ┌───────────────────────────┐',
      '  │ 🐋 选手 A   deepseek-r1 ▾ │  ← 保持优雅单行',
      '  └───────────────────────────┘',
    );
    expect(detectProseSignals(ascii).hits).toBeLessThan(2);
    expect(looksLikeProseBlock(ascii)).toBe(false);
  });

  it('代码语境行不计入正文结构：# 注释 / diff 头 / YAML front matter', () => {
    // 英文注释四连（≥4 词也需绕开——这里用 # 开头的注释）
    expect(looksLikeProseBlock(L('# install dependencies first', '# then run the build step'))).toBe(false);
    expect(
      looksLikeProseBlock(L('diff --git a/x.ts b/x.ts', 'index 1111111..2222222 100644', '@@ -1,3 +1,3 @@')),
    ).toBe(false);
    expect(looksLikeProseBlock(L('---', 'title: some document', 'date: 2026-09-30', '---'))).toBe(false);
  });

  it('# 注释语言：`#` 行按注释处理而非 ATX 标题', () => {
    const body = L('# 这是一行 shell 注释却不是标题', 'echo hello');
    expect(detectProseSignals(body, 'bash').headingLines).toEqual([]);
    // 未知语言（无语言标签）时 `##`+ 才认标题，单 `#` 一律不认（保守）
    expect(detectProseSignals(L('# 单个井号不算标题'), '').headingLines).toEqual([]);
    expect(detectProseSignals(L('## 两个井号才算'), '').headingLines).toEqual([0]);
  });

  it('表格分隔行 / 连续无序列表项都能命中', () => {
    expect(detectProseSignals(L('| 项 | 值 |', '| --- | --- |', '| a | b |')).tableLines).toEqual([1]);
    expect(detectProseSignals(L('- 第一条说明文字', '- 第二条说明文字')).listLines.length).toBe(2);
  });
});

describe('normalizeMarkdownForRender — 事故修复', () => {
  it('事故原文被修复：摘掉外层开栏，标题/列表归位，嵌套 ts 块原样保留', () => {
    const out = normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT);
    expect(out).not.toBe(MD_FENCE_INCIDENT_TEXT);

    const lines = out.split('\n');
    // 只摘掉事故首行那 3 个反引号，其余行逐字节不动
    expect(lines[0]).toBe(
      '现在赛马选手（规划方案、交叉反驳、裁判融合、审计）在**底层架构与运行协议上已经完全支持 DSH 标准模式（standard preset）**，只是在**前端界面层保留了历史的禁选闸门**。',
    );
    expect(MD_FENCE_INCIDENT_TEXT.length - out.length).toBe(MD_FENCE_INCIDENT_EXPECTED.removedFenceChars);
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i], `第 ${i + 1} 行不得改动`).toBe(MD_FENCE_INCIDENT_TEXT.split('\n')[i]);
    }

    // 结构：h3 与列表脱离代码块，嵌套 ts 块仍是代码块
    const a = analyzeFences(out);
    expect(a.unpaired).toHaveLength(0);
    expect(a.pairs).toHaveLength(MD_FENCE_INCIDENT_EXPECTED.pres);
    expect(a.pairs[0]!.open.info).toBe('ts'); // 内层 ts 浮出为独立配对
    expect(a.codeLines.has(6)).toBe(false); // ### 一、现状…
    expect(a.codeLines.has(8)).toBe(false); // 1. **历史包袱…
    expect(a.codeLines.has(13)).toBe(true); // function resolveRoleAgentPreset 仍在 ts 块内
    expect(out).toContain('function resolveRoleAgentPreset');
  });

  it('幂等：normalize(normalize(x)) === normalize(x)', () => {
    const once = normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT);
    expect(normalizeMarkdownForRender(once)).toBe(once);
  });

  it('单向不变量 post ⊆ pre：归一绝不把原本正文的行变成代码块内容', () => {
    const before = analyzeFences(MD_FENCE_INCIDENT_TEXT);
    const after = analyzeFences(normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT));
    for (const i of after.codeLines) expect(before.codeLines.has(i), `行 ${i}`).toBe(true);
  });
});

/**
 * 适用面边界（方案 §7.7 / 约束 6）：**新增的内容校验只作用于已配平块**，
 * 严禁对「未配对开栏」做转义/删除之类会在流式期间逐帧翻转的处置。
 *
 * 背景：未配对开栏在流式期间是常态（闭栏还没到达）。若对它动手，同一行会在
 * 「这一帧被判为正文被吞 → 摘掉围栏」与「下一帧闭栏到达 → 该行本应是代码块」之间
 * 反复翻转，视觉闪烁且不可预测。存量保守处理由旧口径支①（repairStrayFence 的
 * A/B 形态）承担，新判据不得越界。
 */
describe('normalizeMarkdownForRender — 适用面：只动已配平块，不碰未配对开栏', () => {
  const UNPAIRED_CASES: Array<[string, string]> = [
    // 审计给出的样例：未配对 + info 非法（整句中文）
    [
      '未配对 + bogus info',
      L('前言', '', '```中文说明', '', '## 标题', '', '这是一段足够长的自然语言正文内容说明。这是一段足够长的自然语言正文内容说明。', '', '1. 第一项', '2. 第二项', ''),
    ],
    // 未配对 + 裸围栏 + 紧贴上一非空行（形态 A 的签名，但未配平）
    ['未配对 + 裸围栏紧贴上文', L('正文一句', '```', '## 小标题', '', '又是一段足够长的自然语言正文段落内容。又是一段足够长的自然语言正文段落内容。', '1. 甲', '2. 乙')],
    // 未配对 + 文首 + info 非法
    ['未配对 + 文首 info 非法', L('```粘上来的整句中文说明', '', '## 标题', '', '长自然语言段落内容说明。长自然语言段落内容说明。', '1. 一', '2. 二')],
  ];

  it('未配对开栏一律不被新判据摘除（新分支只认已配平块）', () => {
    for (const [name, text] of UNPAIRED_CASES) {
      const a = analyzeFences(text);
      // 前置：这些样例确实只有未配对开栏、没有已配平块
      expect(a.pairs, name).toHaveLength(0);
      expect(a.unpaired.length, name).toBeGreaterThan(0);
    }
  });

  it('新分支对未配对开栏零贡献：摘除数完全由旧口径支① 解释', () => {
    // 判据是「归一的摘除数 === 旧口径的摘除数」—— 差额即新分支越界摘除的字符数。
    // 这条不依赖样例名单：无论旧口径动不动它，新分支都不许再多摘一个字符。
    for (const [name, text] of UNPAIRED_CASES) {
      const removedByNormalize = text.length - normalizeMarkdownForRender(text).length;
      const removedByLegacy = text.length - repairStrayFence(text).length;
      expect(removedByNormalize, `${name}：新分支不得额外摘除任何字符`).toBe(removedByLegacy);
      // 且结果必须逐字节等于旧口径结果（新分支此时恒为恒等）
      expect(normalizeMarkdownForRender(text), name).toBe(repairStrayFence(text));
    }
  });

  it('旧口径 A/B 形态（未配对开栏的存量保守处理）语义原样保留，未被收窄波及', () => {
    // 形态 A/B 由支①（repairStrayFence）承担 —— 收窄的是**新分支**，不是旧口径。
    const aForm = '正文一句\n```\n### 小标题\n后续段落';
    expect(repairStrayFence(aForm)).toBe('正文一句\n\n### 小标题\n后续段落');
    expect(normalizeMarkdownForRender(aForm)).toBe('正文一句\n\n### 小标题\n后续段落');
  });

  it('收窄不损失本次事故的修复能力（事故本体是已配平块）', () => {
    const a = analyzeFences(MD_FENCE_INCIDENT_TEXT);
    expect(a.pairs.length).toBeGreaterThan(0);
    expect(a.unpaired).toHaveLength(0); // ← 正因如此，收窄后仍能修复
    expect(normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT)).not.toBe(MD_FENCE_INCIDENT_TEXT);
  });
});

describe('normalizeMarkdownForRender — 零误伤红线', () => {
  it('带合法语言标签的已配平真代码块：逐字节相等（改动计数 = 0）', () => {
    const blocks = [
      L('前文段落', '', '```ts', 'const a = 1;', '### 这行在代码块里', '1. 看起来像列表', '```', '', '后文'),
      L('```python', '# 注释行', '## 也像标题', 'print(1)', '```'),
      L('```markdown', '## 教程里的标题示例', '', '1. 教程列表项', '2. 第二项', '```'),
      L('```md', '# 标题', '- 列表项甲', '- 列表项乙', '```'),
      L('```text', '## 纯文本示例', '1. 第一', '2. 第二', '```'),
      L('```diff', '--- a/x.ts', '+++ b/x.ts', '@@ -1 +1 @@', '-old', '+new', '```'),
      L('```mermaid', 'graph TD', 'A-->B', '```'),
      L('```html', '<div class="x">', '  <h1>hi</h1>', '</div>', '```'),
    ];
    for (const b of blocks) {
      expect(normalizeMarkdownForRender(b), `块不得被改动：${b.slice(0, 40)}`).toBe(b);
    }
  });

  it('豁免语言集是写死的白名单（保护「合法展示 markdown 源码」教程块）', () => {
    for (const lang of ['markdown', 'md', 'text', 'txt', 'diff', 'mermaid', 'html']) {
      expect(PROSE_EXEMPT_LANGS.has(lang)).toBe(true);
    }
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'markdown')).toBe(false);
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'md')).toBe(false);
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'text')).toBe(false);
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'diff')).toBe(false);
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'html')).toBe(false);
    // 非豁免语言 + 正文结构 → 兜底降级
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), 'ts')).toBe(true);
    // 裸围栏一律不降级（ASCII 示意图 / 线框稿的合法展示形态）
    expect(shouldRenderCodeBlockAsProse(L('## 标题', '1. 第一', '2. 第二'), '')).toBe(false);
  });

  it('无围栏 / 纯正文 / 已配平裸块自成一块（前有空行）→ 一律原样返回', () => {
    const samples = [
      '纯正文，含 `行内代码` 与 ~ 符号。',
      '## 标题\n\n正文段落，没有围栏。',
      '正文\n\n```\n### 在代码块里\n正文\n```\n',
      '正文\n\n```\n1. 甲\n2. 乙\n```\n',
      '前文\n\n```tsx\nconst a = 1;\n```\n\n### 后文标题\n正文',
      '',
      '   \n\t\n',
    ];
    for (const s of samples) expect(normalizeMarkdownForRender(s), JSON.stringify(s)).toBe(s);
  });

  it('旧口径 A/B 形态仍被修复（normalize 的一支，与 repairStrayFence 同源）', () => {
    const aForm = '正文一句\n```\n### 小标题\n后续段落';
    expect(normalizeMarkdownForRender(aForm)).toBe('正文一句\n\n### 小标题\n后续段落');

    const bForm = L(
      '````````````### 一、文字下那块背景色条是什么？',
      '',
      '这块深色条是桌面端任务卡（`TaskCard`）在…',
      '',
      '```tsx',
      '{transcript.length > 0 ? (',
      '  <SubagentTranscript ... />',
      ')}',
      '```',
      '',
      '#### 为什么取消后会变成一个空色条？',
      '1. 原先的代码使用了简单的三元运算。',
    );
    const out = normalizeMarkdownForRender(bForm);
    expect(out.startsWith('### 一、文字下那块背景色条是什么？')).toBe(true);
    expect(out).toContain('```tsx\n{transcript.length > 0 ? (');
    expect(out).toContain('#### 为什么取消后会变成一个空色条？');
  });

  it('脏数据：null / undefined 抛 TypeError（与同族函数一致）', () => {
    expect(() => normalizeMarkdownForRender(null as unknown as string)).toThrow(TypeError);
    expect(() => normalizeMarkdownForRender(undefined as unknown as string)).toThrow(TypeError);
    expect(() => analyzeFences(null as unknown as string)).toThrow(TypeError);
    expect(() => looksLikeProseBlock(null as unknown as string)).toThrow(TypeError);
  });

  it('既有三个导出语义未变（本次不改它们的行为）', () => {
    expect(isFenceOnlyText('```\n~~~\n')).toBe(true);
    expect(isFenceOnlyText('```js\nx\n```')).toBe(false);
    expect(isEngineBookkeepingText('<analysis>x</analysis>')).toBe(true);
    expect(isEngineBookkeepingText('普通正文')).toBe(false);
  });
});

describe('normalizeMarkdownForRender — 观测（scope md.fence）', () => {
  it('归一发生动作时打点：字段只有 hash/计数/路径，无正文', () => {
    const events: MdFenceEvent[] = [];
    setMdFenceObserver((e) => events.push(e));
    try {
      normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT, { sessionId: 's1', messageId: 'm1' });
    } finally {
      setMdFenceObserver(null);
    }
    expect(events.length).toBeGreaterThan(0);
    const e = events[0]!;
    expect(e.action).toBe('normalize');
    expect(e.path).toBe('bogus-info');
    expect(e.removed).toBe(MD_FENCE_INCIDENT_EXPECTED.removedFenceChars);
    expect(e.hash).toBe(mdTextHash(MD_FENCE_INCIDENT_TEXT));
    expect(e.chars).toBe(MD_FENCE_INCIDENT_TEXT.length);
    expect(e.sessionId).toBe('s1');
    expect(e.messageId).toBe('m1');
    // 事件里绝不能出现正文片段
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('现在赛马选手');
    expect(serialized).not.toContain('resolveRoleAgentPreset');
  });

  it('未发生动作时绝不打点（无噪音）', () => {
    const events: MdFenceEvent[] = [];
    setMdFenceObserver((e) => events.push(e));
    try {
      normalizeMarkdownForRender('普通正文，无围栏。');
      normalizeMarkdownForRender('```ts\nconst a = 1;\n```');
    } finally {
      setMdFenceObserver(null);
    }
    expect(events).toHaveLength(0);
  });

  it('mdTextHash 稳定且不泄漏正文（不同文本 hash 不同）', () => {
    expect(mdTextHash('abc')).toBe(mdTextHash('abc'));
    expect(mdTextHash('abc')).not.toBe(mdTextHash('abd'));
    expect(mdTextHash(MD_FENCE_INCIDENT_TEXT)).toMatch(/^[0-9a-f]{16}$/);
  });
});

/**
 * 性能口径（方案验收 7：O(n) 行级扫描 + 与既有实现同规模实测对比，不用无据绝对阈值）。
 *
 * 实测依据（2026-09-30，本机隔离态、重复取最小值，脚本见收尾报告）：
 *   · 141789 字符 / 6002 行 合法代码块：normalize 0.46ms vs repairStrayFence 0.23ms → **2.03x**
 *   · 3359 字符 / 97 行 事故文本：     normalize 0.06ms vs repairStrayFence 0.007ms → 9.2x
 *
 * 口径说明（回应审计问题 6）：方案原文「不劣化」指的是**不劣化到影响使用的量级**，
 * 而非「常数倍为 1」。归一必然比旧实现重 —— 它多做三件事：全配对扫描（旧实现
 * 只要一个布尔）、内容判据逐行分析、逐轮自证重扫。故本用例的口径分两层：
 *   ① **绝对开销**：>100KB 长消息也必须 ≪ 一帧预算（16.7ms）—— 这是真正要守的线；
 *   ② **相对量级**：不得进入数量级劣化（取 12x 作宽阈值，实测 2.03x，留有 5.9x 余量）。
 * 两层都过才算不劣化；只守相对值会让「两者都极慢」蒙混过关，只守绝对值会掩盖量级退化。
 */
describe('性能口径：线级 O(n) 扫描（与既有 repairStrayFence 同规模对比）', () => {
  it('>100KB 长消息：绝对开销 ≪ 一帧预算，且相对量级不劣化', () => {
    const big = L(
      '```ts',
      ...Array.from({ length: 5000 }, (_, i) => `const value${i} = ${i};`),
      '```',
    );
    expect(big.length).toBeGreaterThan(100_000);

    // 预热 + 重复取最小值：单次测量会被 JIT/GC 抖动主导（实测同一实现可在 0.5~2.1ms 间跳）
    const best = (fn: (t: string) => unknown): number => {
      for (let i = 0; i < 20; i++) fn(big);
      let lo = Infinity;
      for (let i = 0; i < 50; i++) {
        const t = performance.now();
        fn(big);
        lo = Math.min(lo, performance.now() - t);
      }
      return lo;
    };
    const normalized = best(normalizeMarkdownForRender);
    const legacy = best(repairStrayFence);

    // ① 绝对线：>100KB 也必须远低于一帧（实测 ~0.46ms）
    expect(normalized, `>100KB 归一 ${normalized.toFixed(2)}ms 应 ≪ 一帧 16.7ms`).toBeLessThan(8);
    // ② 相对线：不得数量级劣化（实测 2.03x；12x 为宽阈值，留 5.9x 余量）
    expect(normalized, `归一 ${normalized.toFixed(2)}ms vs 旧实现 ${legacy.toFixed(2)}ms`).toBeLessThan(
      Math.max(legacy * 12, 2),
    );
    expect(MD_FENCE_MAX_ROUNDS).toBe(3);
    expect(MD_FENCE_MAX_ROUNDS).toBe(3);
  });
});
