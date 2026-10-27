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
  endsWithToolCallEcho,
  hasUnclosedFence,
  isFenceOnlyText,
  isEngineBookkeepingText,
  isProseScopeInfo,
  hasInScopeProseBlock,
  looksLikeProseBlock,
  looksLikeReportBlock,
  mdTextHash,
  normalizeMarkdownForRender,
  repairStrayFence,
  setMdFenceObserver,
  shouldRenderCodeBlockAsProse,
  splitGluedFenceOpeners,
  stripToolCallEchoFences,
  type MdFenceEvent,
} from './mdFence';
import {
  MD_FENCE_ECHO_BALANCED_EXPECTED,
  MD_FENCE_ECHO_BALANCED_TEXT,
  MD_FENCE_ECHO_META,
  MD_FENCE_ECHO_UNPAIRED_EXPECTED,
  MD_FENCE_ECHO_UNPAIRED_TEXT,
} from './mdFenceEchoIncident';
import {
  MD_FENCE_INCIDENT_EXPECTED,
  MD_FENCE_INCIDENT_LEGACY,
  MD_FENCE_INCIDENT_META,
  MD_FENCE_INCIDENT_TEXT,
} from './mdFenceIncident';
import {
  MD_FENCE_OUTER_INCIDENT_EXPECTED,
  MD_FENCE_OUTER_INCIDENT_LEGACY,
  MD_FENCE_OUTER_INCIDENT_META,
  MD_FENCE_OUTER_INCIDENT_TEXT,
} from './mdFenceOuterIncident';
import {
  MD_FENCE_GLUED_INCIDENT_REPORT_LINE,
  MD_FENCE_GLUED_INCIDENT_TEXT,
} from './mdFenceGluedIncident';

const L = (...lines: string[]): string => lines.join('\n');

/** 固件指纹（FNV-1a 64）—— 本地纯函数而非 node:crypto：src/shared/** 受 check-reuse
 *  R2「零平台依赖」门禁约束（同 engineGlyphs.test.ts 手法）。 */
function fnv1a64(input: string): string {
  let h = 0xcbf29ce484222325n;
  for (let i = 0; i < input.length; i += 1) {
    h ^= BigInt(input.charCodeAt(i));
    h = BigInt.asUintN(64, h * 0x100000001b3n);
  }
  return h.toString(16).padStart(16, '0');
}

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

describe('报告行判据 looksLikeReportBlock（裸围栏验证摘要 → 兜底降级）', () => {
  it('验证摘要（用户报障原文）→ 报告块，裸围栏降级为文本段落', () => {
    const body = L(
      '测试：55 passed (8 files)',
      'typecheck：node / web / mobile 三组全部零错误',
      'scope:check：0 越界',
    );
    expect(looksLikeReportBlock(body)).toBe(true);
    expect(shouldRenderCodeBlockAsProse(body, '')).toBe(true);
    // 两类齐中的「真正文」块在裸围栏下也仍然只走报告判据：ATX 标题 + 列表不是报告行
    expect(looksLikeReportBlock(L('## 标题', '1. 第一', '2. 第二'))).toBe(false);
  });

  it('半角冒号 / 英文标签 + 中文值同样算报告行（typecheck:node 零错误）', () => {
    expect(looksLikeReportBlock(L('测试 30 passed（processDiagnosis 19 + diagnostics 5）', 'typecheck:node 零错误', 'scope:check：0 越界'))).toBe(true);
    expect(looksLikeReportBlock(L('账号: user@example.com', '区域: example-region（示例区域）· 可用区 example-region-a'))).toBe(true);
  });

  it('单行报告不够（真代码块里的注释 / 字符串常量同样长这样）', () => {
    expect(looksLikeReportBlock(L('测试：55 passed (8 files)'))).toBe(false);
    expect(looksLikeReportBlock(L('// 测试：55 passed', 'let b = 2;'))).toBe(false);
  });

  it('等宽对齐守卫：框线 / 块元素字符 → 绝不判报告块（ASCII 示意图）', () => {
    const ascii = L(
      '  ┌───────────────────────────┐',
      '  │ 🐋 选手 A   deepseek-r1 ▾ │  ← 保持优雅单行',
      '  └───────────────────────────┘',
    );
    expect(looksLikeReportBlock(ascii)).toBe(false);
    expect(shouldRenderCodeBlockAsProse(ascii, '')).toBe(false);
    // 框线字符单独钉住（多空格分支被别的用例覆盖，这里必须让框线分支自己可失败）：
    // 三行报告行 + 一条框线 → 仍不判报告块。
    const boxed = L('测试：55 passed (8 files)', 'typecheck：node / web / mobile 三组零错误', 'scope:check：0 越界', '└──────────────┘');
    expect(looksLikeReportBlock(boxed)).toBe(false);
    expect(shouldRenderCodeBlockAsProse(boxed, '')).toBe(false);
  });

  it('等宽对齐守卫：≥2 行多空格列对齐 → 绝不判报告块（日志时间线）', () => {
    const timeline = L(
      '14:36:14  cron task fired          任务1 ▶',
      '14:36:22  task queued (session busy)   ← 你点 ▶ 时任务1正占着会话',
    );
    expect(looksLikeReportBlock(timeline)).toBe(false);
  });

  it('代码味字符（引号 / 括号 / 井号 / 双斜杠 / 反引号）→ 不判报告块', () => {
    expect(looksLikeReportBlock(L('"deepseek-flash":     200000      ← 走 haiku 槽位时报的', '"deepseek-flash[1M]": 1000000     ← 走 fable 槽位时报的'))).toBe(false);
    expect(looksLikeReportBlock(L('# 注释：别把注释当报告', '# 再一条：同样不算'))).toBe(false);
    expect(looksLikeReportBlock(L('// 注释：不算报告行', '// 再一条：不算'))).toBe(false);
    expect(looksLikeReportBlock(L('路径：`src/shared/mdFence.ts`', '状态：`ok`'))).toBe(false);
  });

  it('带合法语言标签的块不适用报告判据（显式语言 = 模型意图，仍走既有正文口径）', () => {
    const report = L('测试：55 passed (8 files)', 'scope:check：0 越界');
    expect(shouldRenderCodeBlockAsProse(report, 'ts')).toBe(false);
    expect(shouldRenderCodeBlockAsProse(report, '')).toBe(true);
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

describe('形态 C：工具调用回执围栏（call-echo）', () => {
  it('固件自证：逐字节原文与机械推导的期望输出（fingerprint/行数/字符数三重指纹）', () => {
    const { balanced, unpaired } = MD_FENCE_ECHO_META;
    expect(MD_FENCE_ECHO_BALANCED_TEXT.length).toBe(balanced.chars);
    expect(MD_FENCE_ECHO_BALANCED_TEXT.split('\n')).toHaveLength(balanced.lines);
    expect(fnv1a64(MD_FENCE_ECHO_BALANCED_TEXT)).toBe(balanced.fnv1a64);
    expect(MD_FENCE_ECHO_BALANCED_EXPECTED.length).toBe(balanced.expectedChars);
    expect(fnv1a64(MD_FENCE_ECHO_BALANCED_EXPECTED)).toBe(balanced.expectedFnv1a64);
    expect(MD_FENCE_ECHO_UNPAIRED_TEXT.length).toBe(unpaired.chars);
    expect(MD_FENCE_ECHO_UNPAIRED_TEXT.split('\n')).toHaveLength(unpaired.lines);
    expect(fnv1a64(MD_FENCE_ECHO_UNPAIRED_TEXT)).toBe(unpaired.fnv1a64);
    expect(MD_FENCE_ECHO_UNPAIRED_EXPECTED.length).toBe(unpaired.expectedChars);
    expect(fnv1a64(MD_FENCE_ECHO_UNPAIRED_EXPECTED)).toBe(unpaired.expectedFnv1a64);
    // 原文首行 = 开栏粘回执行头；期望首行 = 回执行头（摘掉行首 3 个反引号）
    expect(MD_FENCE_ECHO_BALANCED_TEXT.split('\n')[0]).toMatch(/^```call:default_api:edit\{/);
    expect(MD_FENCE_ECHO_BALANCED_EXPECTED.split('\n')[0]).toMatch(/^call:default_api:edit\{/);
    // 两形态的期望都不再含围栏行（缺陷 = 这些围栏把回执变成代码卡）
    expect(MD_FENCE_ECHO_BALANCED_EXPECTED).not.toMatch(/^ {0,3}`{3,}/m);
    expect(MD_FENCE_ECHO_UNPAIRED_EXPECTED).not.toMatch(/^ {0,3}`{3,}/m);
  });

  it('配平形态（双写收尾）：normalize 输出逐字节等于期望；旧口径对它一行不改', () => {
    // 红线前置：旧口径对本形态是漏修的（这就是本分支存在的理由）
    expect(repairStrayFence(MD_FENCE_ECHO_BALANCED_TEXT)).toBe(MD_FENCE_ECHO_BALANCED_TEXT);
    expect(normalizeMarkdownForRender(MD_FENCE_ECHO_BALANCED_TEXT)).toBe(MD_FENCE_ECHO_BALANCED_EXPECTED);

    // 结构：摘除后全文零围栏 —— 回执头/块体归位为正文文本
    const a = analyzeFences(MD_FENCE_ECHO_BALANCED_EXPECTED);
    expect(a.pairs).toHaveLength(0);
    expect(a.unpaired).toHaveLength(0);
  });

  it('未配平形态（仅粘尾收尾）：normalize 输出逐字节等于期望；旧口径同样漏修', () => {
    expect(repairStrayFence(MD_FENCE_ECHO_UNPAIRED_TEXT)).toBe(MD_FENCE_ECHO_UNPAIRED_TEXT);
    expect(normalizeMarkdownForRender(MD_FENCE_ECHO_UNPAIRED_TEXT)).toBe(MD_FENCE_ECHO_UNPAIRED_EXPECTED);

    const a = analyzeFences(MD_FENCE_ECHO_UNPAIRED_EXPECTED);
    expect(a.pairs).toHaveLength(0);
    expect(a.unpaired).toHaveLength(0);
  });

  it('未配平形态的缺陷面（修复前）：整段块体被吞进代码块', () => {
    const before = analyzeFences(MD_FENCE_ECHO_UNPAIRED_TEXT);
    expect(before.pairs).toHaveLength(0);
    expect(before.unpaired).toHaveLength(1); // 开栏 + 粘尾闭栏（CommonMark 不认后者）
    // 19 行块体全部落在 codeLines（修复后必须归零）
    expect(before.codeLines.size).toBe(MD_FENCE_ECHO_UNPAIRED_TEXT.split('\n').length - 1);
    expect(analyzeFences(MD_FENCE_ECHO_UNPAIRED_EXPECTED).codeLines.size).toBe(0);
  });

  it('幂等：normalize(normalize(x)) === normalize(x)（两形态；strip 单独调用同样幂等）', () => {
    for (const t of [MD_FENCE_ECHO_BALANCED_TEXT, MD_FENCE_ECHO_UNPAIRED_TEXT]) {
      const once = normalizeMarkdownForRender(t);
      expect(normalizeMarkdownForRender(once)).toBe(once);
      expect(stripToolCallEchoFences(stripToolCallEchoFences(t))).toBe(stripToolCallEchoFences(t));
    }
  });

  it('post ⊆ pre：归一绝不把原本正文的行变成代码块内容', () => {
    for (const t of [MD_FENCE_ECHO_BALANCED_TEXT, MD_FENCE_ECHO_UNPAIRED_TEXT]) {
      const pre = analyzeFences(t).codeLines;
      const post = analyzeFences(normalizeMarkdownForRender(t)).codeLines;
      for (const i of post) expect(pre.has(i), `行 ${i}`).toBe(true);
      expect(post.size).toBe(0);
    }
  });

  it('零误伤：单行裸 dump / 合法语言块 / 正文提及 call: / 引号内嵌套 —— 一律逐字节不动', () => {
    const samples = [
      // 语料 17 条单行裸 dump 形态：仅开栏、无收尾令牌 → 渲染为空块，刻意不动
      '```call:default_api:read{path:src/x.ts}',
      '```call:default_api:grep{i:Check,pattern:x}Generation failed with finish reason: MALFORMED_FUNCTION_CALL',
      // 合法语言标识真代码块：正文里出现 call: 字样不是回执
      L('前文', '', '```ts', 'const s = "call:foo{bar}";', '```', '', '后文'),
      L('```bash', 'echo "call:x{y}"', '```'),
      // 围栏**内容**里引用回执行（模型解释缺陷时）——不是行首围栏 info，绝不触碰
      L('正文。', '', '```', '  ```call:default_api:edit{a}', '  PUT 1.=1:', '  ```', '```', ''),
    ];
    for (const s of samples) {
      expect(stripToolCallEchoFences(s), JSON.stringify(s.slice(0, 60))).toBe(s);
      expect(normalizeMarkdownForRender(s), JSON.stringify(s.slice(0, 60))).toBe(s);
    }
  });

  it('无收尾令牌不制造半摘：开栏 + 块体 + 独立闭栏（无粘尾）仍可配平摘除', () => {
    // 变体：闭栏是普通独立行（无双写）——同样应被摘（配对路径）
    const t = L('```call:default_api:edit{i:x}', 'PUT 1.=1:', '+>- 内容', '```', '');
    const out = normalizeMarkdownForRender(t);
    expect(out).toBe(L('call:default_api:edit{i:x}', 'PUT 1.=1:', '+>- 内容', '', ''));
    expect(analyzeFences(out).pairs).toHaveLength(0);
  });

  it('自证护栏：摘除会让内层围栏重新配平吞掉尾行时，整体回退（post ⊆ pre）', () => {
    // 回执行开栏与它「看似」的收尾之间有一条非裸 info 的围栏（` ```ts `）——
    // 它在 CommonMark 口径下不是回执行的闭栏（info 非空），因此回执配对到更后的
    // 裸围栏行；若摘掉回执开闭栏，` ```ts ` 会变成新开栏、把尾行吞进代码块
    // （post ⊄ pre）。护栏必须整体回退，宁可漏修不可误修。
    const t = L('```call:foo:bar{i:x}', '```ts', 'const a = 1;', '```', 'tail');
    expect(stripToolCallEchoFences(t)).toBe(t);
    expect(normalizeMarkdownForRender(t)).toBe(t);
  });

  it('观测：路径 call-echo、removed 为摘除数且事件不含正文', () => {
    const events: MdFenceEvent[] = [];
    setMdFenceObserver((e) => events.push(e));
    try {
      normalizeMarkdownForRender(MD_FENCE_ECHO_BALANCED_TEXT, { sessionId: 's-echo', messageId: 'm-echo' });
    } finally {
      setMdFenceObserver(null);
    }
    const e = events.find((x) => x.path === 'call-echo');
    expect(e, '应发出 call-echo 归一事件').toBeTruthy();
    expect(e!.action).toBe('normalize');
    expect(e!.removed).toBe(MD_FENCE_ECHO_BALANCED_TEXT.length - MD_FENCE_ECHO_BALANCED_EXPECTED.length);
    expect(e!.hash).toBe(mdTextHash(MD_FENCE_ECHO_BALANCED_TEXT));
    expect(e!.chars).toBe(MD_FENCE_ECHO_BALANCED_TEXT.length);
    expect(e!.sessionId).toBe('s-echo');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('最后更新');
    expect(serialized).not.toContain('default_api');
  });

  it('零噪音：无回执行的消息绝不打 call-echo 点', () => {
    const events: MdFenceEvent[] = [];
    setMdFenceObserver((e) => events.push(e));
    try {
      normalizeMarkdownForRender('普通正文，含 `行内代码`。');
      normalizeMarkdownForRender('```ts\nconst a = 1;\n```');
      normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT);
    } finally {
      setMdFenceObserver(null);
    }
    expect(events.filter((e) => e.path === 'call-echo')).toHaveLength(0);
  });
});

/**
 * 形态 D（错位外层围栏）：文首/紧贴处 bogus info 开栏抢占内层合法闭栏 → 正文被吞。
 *
 * 事故原文（会话 af0ab84c…／消息 7de407fc…，73 行 / 2422 字符）：第 0 行 ` ``` `
 * 粘着正文首句，与第 21 行合法闭栏错误配对，吞掉 1–20 行正文；模型本意的两个
 * ASCII 线框图（21–27、43–49）整体错位。**正确修法 = 只摘第 0 行**。
 *
 * 本组用例是该形态的**唯一回归锚点**：既有三支（call-echo / legacy-ab / content）
 * 对它全部漏修（见 `MD_FENCE_OUTER_INCIDENT_LEGACY`）。
 */
describe('形态 D：错位外层围栏（outer-misplaced）', () => {
  it('固件自证：逐字节原文三重指纹（hash / 行数 / 字符数）', () => {
    expect(MD_FENCE_OUTER_INCIDENT_TEXT.split('\n')).toHaveLength(MD_FENCE_OUTER_INCIDENT_META.lines);
    expect(MD_FENCE_OUTER_INCIDENT_TEXT.length).toBe(MD_FENCE_OUTER_INCIDENT_META.chars);
    expect(MD_FENCE_OUTER_INCIDENT_META.lines).toBe(73);
    expect(MD_FENCE_OUTER_INCIDENT_META.chars).toBe(2422);
    expect(mdTextHash(MD_FENCE_OUTER_INCIDENT_TEXT)).toBe(MD_FENCE_OUTER_INCIDENT_META.hash);
    // 首行：``` 直接粘着整句中文（这就是被当成 info string 的那句）
    expect(MD_FENCE_OUTER_INCIDENT_TEXT.split('\n')[0]!.startsWith('```您观察得非常敏锐')).toBe(true);
  });

  it('旧逻辑重放：三支漏修 —— repairStrayFence 摘错对象（第 49 行），巨型块仍在', () => {
    // 原文围栏行与配对：0/21 与 27/43 配对，49 未配对。
    const a = analyzeFences(MD_FENCE_OUTER_INCIDENT_TEXT);
    expect(a.pairs.map((p) => [p.open.index, p.close.index])).toEqual([
      [0, 21],
      [27, 43],
    ]);
    expect(a.unpaired.map((u) => u.index)).toEqual([49]);
    // 旧口径摘的是第 49 行（错位对象），非第 0 行 —— 钉死「摘错了」。
    const legacy = repairStrayFence(MD_FENCE_OUTER_INCIDENT_TEXT);
    expect(legacy).not.toBe(MD_FENCE_OUTER_INCIDENT_TEXT);
    expect(MD_FENCE_OUTER_INCIDENT_TEXT.length - legacy.length).toBe(MD_FENCE_OUTER_INCIDENT_LEGACY.legacyRemovedChars);
    expect(legacy.split('\n')[49]).toBe(''); // 第 49 行围栏被摘
    expect(legacy.split('\n')[0]!.startsWith('```')).toBe(true); // 第 0 行**未**被摘
  });

  it('修复：只摘第 0 行那 3 个反引号 → 内层重配为 21/27、43/49，正文归位', () => {
    const out = normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT);
    expect(out).not.toBe(MD_FENCE_OUTER_INCIDENT_TEXT);
    // 只摘首行 3 个反引号，其余行逐字节不动
    const lines = out.split('\n');
    expect(lines[0]!.startsWith('您观察得非常敏锐')).toBe(true);
    expect(MD_FENCE_OUTER_INCIDENT_TEXT.length - out.length).toBe(MD_FENCE_OUTER_INCIDENT_EXPECTED.removedFenceChars);
    for (let i = 1; i < lines.length; i++) {
      expect(lines[i], `第 ${i + 1} 行不得改动`).toBe(MD_FENCE_OUTER_INCIDENT_TEXT.split('\n')[i]);
    }
    // 结构：重配为两个 5 行示意图；正文（标题/列表）脱离代码块
    const a = analyzeFences(out);
    expect(a.unpaired).toHaveLength(0);
    expect(a.pairs.map((p) => [p.open.index, p.close.index])).toEqual(
      MD_FENCE_OUTER_INCIDENT_EXPECTED.pairs.map((p) => [p[0], p[1]]),
    );
    let maxSpan = 0;
    for (const p of a.pairs) maxSpan = Math.max(maxSpan, p.close.index - p.open.index - 1);
    expect(maxSpan).toBe(MD_FENCE_OUTER_INCIDENT_EXPECTED.maxCodeBodyLines);
    expect(a.codeLines.has(4)).toBe(false); // ### 一、问题根因剖析
    expect(a.codeLines.has(7)).toBe(false); // 1. **为什么离 Key 太远？**
    expect(a.codeLines.has(22)).toBe(true); // 示意图 1 仍在代码块内
    expect(hasInScopeProseBlock(out)).toBe(false);
  });

  it('修复后幂等：normalize(normalize(x)) === normalize(x)', () => {
    const once = normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT);
    expect(normalizeMarkdownForRender(once)).toBe(once);
  });

  it('post ⊄ pre 是形态 D 的结构性必然：本支**不**取该断言（否则自我否决）', () => {
    // 修好后示意图行（22–26、44–48）进入代码块，而它们在原文里不是代码行 ——
    // 若自证含 post ⊆ pre，正确修复会被否决（前任会话正是因此列入白名单）。
    const pre = analyzeFences(MD_FENCE_OUTER_INCIDENT_TEXT).codeLines;
    const post = analyzeFences(normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT)).codeLines;
    const violators = [...post].filter((i) => !pre.has(i));
    expect(violators.length).toBeGreaterThan(0); // 确有「正文→代码」转变
    // 且这些新增行**全部**落在「内容非正文」的块内（= 伪正文还原为真代码，合法）。
    const out = normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT);
    const lines = out.split('\n');
    for (const p of analyzeFences(out).pairs) {
      const body = lines.slice(p.open.index + 1, p.close.index).join('\n');
      expect(looksLikeProseBlock(body, p.open.info), `块 ${p.open.index} 不应被判为正文`).toBe(false);
    }
  });

  it('观测：路径 outer-misplaced，removed 为摘除数且事件不含正文', () => {
    const events: MdFenceEvent[] = [];
    setMdFenceObserver((e) => events.push(e));
    try {
      normalizeMarkdownForRender(MD_FENCE_OUTER_INCIDENT_TEXT, { sessionId: 's-outer', messageId: 'm-outer' });
    } finally {
      setMdFenceObserver(null);
    }
    const e = events.find((x) => x.path === 'outer-misplaced');
    expect(e, '应发出 outer-misplaced 归一事件').toBeTruthy();
    expect(e!.action).toBe('normalize');
    expect(e!.removed).toBe(MD_FENCE_OUTER_INCIDENT_EXPECTED.removedFenceChars);
    expect(e!.hash).toBe(mdTextHash(MD_FENCE_OUTER_INCIDENT_TEXT));
    expect(e!.sessionId).toBe('s-outer');
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain('您观察得非常敏锐');
    expect(serialized).not.toContain('justify-between');
  });

  it('零误伤：真代码块 / 双 bogus 候选 / 空 info 紧贴 / 带 bogus info 的真代码 → 逐字节不动', () => {
    const samples = [
      // 真代码块开栏紧贴正文（info 是合法语言标识 → 非候选）
      L('some prose line', '```ts', 'const a = 1;', '```'),
      // 双 bogus 候选（候选数 ≠ 1 → 保守不动手）
      L('prose', '```粘A', '## H1', '', 'text text text text here', '1. a', '2. b', '```', '', 'mid', '```粘B', '## H2', '', 'more text text text', '1. c', '2. d', '```'),
      // 带 bogus info 但自身对不是正文（真代码被误加中文 info）→ 非候选
      L('```实现如下', 'const x = 1;', '```'),
    ];
    for (const s of samples) {
      expect(normalizeMarkdownForRender(s), JSON.stringify(s.slice(0, 50))).toBe(s);
    }
    // 空 info 紧贴（形态 A）由**既有支①**处理，本支不得额外多摘一个字符：
    const aForm = L('正文一句', '```', '### 小标题', '后续段落');
    expect(normalizeMarkdownForRender(aForm)).toBe(repairStrayFence(aForm));
  });

  it('自证护栏（可失败性钉死）：候选自身非正文 / 重配后吞薄正文 → 均逐字节回退', () => {
    // 候选自身的对不是正文（bogus info + 真代码 body）+ 尾部未配对围栏：
    // 本支判据④（body 须像正文）拦下 → 逐字节不动（缺此判据会把被误加中文 info 的真代码摘掉）。
    const bogusRealCode = L(
      '```实现如下',
      'const a = 1;',
      'function f() { return a; }',
      '```',
      '',
      '尾部一句正文。',
      '```',
    );
    expect(normalizeMarkdownForRender(bogusRealCode)).toBe(bogusRealCode);

    // ⑤d：重配后的裸块**不含框线/列对齐**却吞进了薄正文行 → 回退（对抗评审构造的实证窗口）。
    //    删掉 ⑤d 断言此用例即转红（会摘开栏并把 `好的如下图所示：` 吞进重配块）。
    const thinProseSwallow = L(
      '```您看这个方案对比',
      '',
      '## 标题一',
      '',
      '## 标题二',
      '',
      '1. 甲',
      '2. 乙',
      '```',
      '',
      '好的如下图所示：',
      '```',
    );
    expect(normalizeMarkdownForRender(thinProseSwallow)).toBe(thinProseSwallow);

    // 反面对照：示意图（含框线）重配进代码块是**意图内**，本支照常修复。
    const diagramRestore = L(
      '```您看这个界面',
      '',
      '## 标题',
      '1. 甲',
      '2. 乙',
      '```',
      '┌────┐',
      '│ 界面 │',
      '└────┘',
      '```',
    );
    const fixed = normalizeMarkdownForRender(diagramRestore);
    expect(fixed).not.toBe(diagramRestore);
    expect(analyzeFences(fixed).unpaired).toHaveLength(0);
  });

  it('形态 B 固件（202deffe，unpaired=0）不受本支影响：仍由支② 修复且逐字节不变', () => {
    // unpaired>0 前置使本支跳过 202deffe —— 它仍走既有支②，输出与「无本支时」一致。
    const out = normalizeMarkdownForRender(MD_FENCE_INCIDENT_TEXT);
    expect(out).not.toBe(MD_FENCE_INCIDENT_TEXT);
    const a = analyzeFences(out);
    expect(a.unpaired).toHaveLength(0);
    expect(hasInScopeProseBlock(out)).toBe(false);
  });

  it('hasInScopeProseBlock 与 isProseScopeInfo 口径自洽（与审计脚本同源）', () => {
    expect(isProseScopeInfo('')).toBe(true); // 裸围栏
    expect(isProseScopeInfo('中文说明')).toBe(true); // 非语言标识
    expect(isProseScopeInfo('ts')).toBe(false); // 合法语言标识
    expect(isProseScopeInfo('markdown')).toBe(false);
    // 适用面内正文块 → true；带合法语言的正文示例块 → false
    expect(hasInScopeProseBlock(L('```', '## 标题', '1. 甲', '2. 乙', '```'))).toBe(true);
    expect(hasInScopeProseBlock(L('```markdown', '## 教程标题示例', '1. 甲', '2. 乙', '```'))).toBe(false);
    expect(hasInScopeProseBlock('普通正文，无围栏。')).toBe(false);
  });
});

/**
 * 末位回执 dump 判据（`endsWithToolCallEcho`）—— OmpAdapter 假正常收尾改判的
 * 第二判据（2026-09-30 事故：模型把「想发起工具调用」序列化成正文吐出后，omp 按
 * end_turn 正常收尾，文档任务静默停摆）。本组用例是该判据的**唯一回归锚点**：
 * 引擎侧单测只驱动 `detectGenerationFailure`，判据本身的行为全部钉在这里。
 */
describe('endsWithToolCallEcho — 末位回执 dump 判据', () => {
  it('固件两形态（配平 / 未配平）都判 true —— 事故回合的真实 text 原文', () => {
    expect(endsWithToolCallEcho(MD_FENCE_ECHO_BALANCED_TEXT)).toBe(true);
    expect(endsWithToolCallEcho(MD_FENCE_ECHO_UNPAIRED_TEXT)).toBe(true);
  });

  it('dump 之后仍有正文 → false（只认末位；中途 dump 是自愈续跑，不是停摆）', () => {
    const t = L(
      '```call:default_api:write{i:x,j:y}',
      'PUT 1.=1:',
      '```',
      '',
      'dump 之后我继续把剩下的工作做完，下面是结论。',
    );
    expect(endsWithToolCallEcho(t)).toBe(false);
  });

  it('真代码块内展示回执（```txt / 未配对 info）→ false（示例引用不是 dump）', () => {
    // 已配平的非回执围栏
    expect(endsWithToolCallEcho(L('```txt', 'call:default_api:edit{i:x}', '```'))).toBe(false);
    // 未配对非回执开栏（回执行落其后）
    expect(endsWithToolCallEcho(L('```txt', 'call:x{y}'))).toBe(false);
  });

  it('无签名 / 签名只在行内提及 → false（行首锚定排除正文提及）', () => {
    expect(endsWithToolCallEcho('普通正文，不含任何签名。')).toBe(false);
    expect(endsWithToolCallEcho('前文提到 call:default_api:edit{i:x} 这个形态，不做展开。')).toBe(false);
  });

  it('长前文 + 固件尾（dump 跨帧拼接）→ true（尾沿判据不被前文长度吃掉）', () => {
    expect(endsWithToolCallEcho(`${'B'.repeat(70 * 1024)}\n${MD_FENCE_ECHO_UNPAIRED_TEXT}`)).toBe(true);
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
    // 裸围栏 + 非报告正文（标题/列表）→ 不降级（ASCII 示意图 / 线框稿的合法展示形态）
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

describe('normalizeMarkdownForRender — 形态 E：粘在正文行尾的开栏', () => {
  const reportLineIndex = (text: string): number =>
    text.split('\n').findIndex((line) => line === MD_FENCE_GLUED_INCIDENT_REPORT_LINE);

  it('事故固件：修复前报告被吞进代码块，修复后回到正文', () => {
    const before = analyzeFences(MD_FENCE_GLUED_INCIDENT_TEXT);
    const beforeLine = reportLineIndex(MD_FENCE_GLUED_INCIDENT_TEXT);
    expect(beforeLine).toBeGreaterThan(0);
    // 事故形态：粘尾开栏不被 CommonMark 识别 → 配对错位一格 → 报告落在代码块内。
    expect(before.codeLines.has(beforeLine)).toBe(true);

    const out = normalizeMarkdownForRender(MD_FENCE_GLUED_INCIDENT_TEXT);
    expect(out).not.toBe(MD_FENCE_GLUED_INCIDENT_TEXT);
    // 粘尾开栏被拆成「正文行 + 独立开栏行」，只插入换行、不改字符内容。
    expect(out).toContain("Let's verify git status after commit:\n```cmd");
    expect(out).not.toContain("Let's verify git status after commit:```cmd");

    const after = analyzeFences(out);
    const afterLine = reportLineIndex(out);
    expect(afterLine).toBeGreaterThan(0);
    expect(after.codeLines.has(afterLine)).toBe(false);
    // 报告后的列表内缩进代码块仍是代码块（不误伤）。
    const listFence = out.split('\n').findIndex((line) => line.trim() === '```text');
    expect(listFence).toBeGreaterThan(0);
    expect(after.codeLines.has(listFence + 1)).toBe(true);
  });

  it('幂等：归一后的文本再次归一回恒等', () => {
    const once = normalizeMarkdownForRender(MD_FENCE_GLUED_INCIDENT_TEXT);
    expect(normalizeMarkdownForRender(once)).toBe(once);
  });

  it('行内提及（标记前有空白）不拆：`use ```ts` 保持原样', () => {
    const text = L('use ```ts to open a fence', '```ts', 'const a = 1;', '```');
    expect(splitGluedFenceOpeners(text)).toBe(text);
    expect(normalizeMarkdownForRender(text)).toBe(text);
  });

  it('孤立粘尾开栏（没有可配对闭栏）不拆，避免制造新的未闭合围栏', () => {
    const text = L('Let us write:```cmd', 'echo hi');
    expect(splitGluedFenceOpeners(text)).toBe(text);
    expect(normalizeMarkdownForRender(text)).toBe(text);
  });

  it('空 info 的粘尾标记不拆（`text```` 可能是行内字面量）', () => {
    const text = L('literal:```', 'plain', '```');
    expect(splitGluedFenceOpeners(text)).toBe(text);
  });

  it('代码块内部的粘尾样式不拆（不改代码内容）', () => {
    const text = L('```ts', 'const s = "text```cmd";', '```');
    expect(splitGluedFenceOpeners(text)).toBe(text);
    expect(normalizeMarkdownForRender(text)).toBe(text);
  });

  it('多行正文里只有最后一个合法语言标识被拆（保留行内反引号）', () => {
    const text = L(
      "Let's check `docs/index.md` and `docs/changelog.md` to see the style.```cmd",
      'read "docs/index.md"',
      '```',
      '```',
      'docs/index.md',
      '```',
      '### 报告',
      '',
      '正文。',
    );
    const out = splitGluedFenceOpeners(text);
    expect(out).toContain("Let's check `docs/index.md` and `docs/changelog.md` to see the style.\n```cmd");
    expect(analyzeFences(out).codeLines.has(out.split('\n').findIndex((l) => l === '### 报告'))).toBe(false);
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

/**
 * 形态 F：未闭合 ```reasoning 独白块（2026-10-22 会话 14e2371a…，手机端截图）。
 * 模型把「Let's inspect …」写成 reasoning 围栏正文且未闭合，引擎已有 thinking
 * 通道承载推理；渲染层应摘开栏行、正文段落保留，而非显示成灰色代码卡。
 */
describe('normalizeMarkdownForRender — 形态 F：未闭合 reasoning 独白块', () => {
  it('事故形态：未闭合 reasoning 开栏被摘除，正文保留', () => {
    const t = L(
      '```reasoning',
      'The user wants to know how to make the "HTML生成中" state clearer.',
      "Let's see where `htmlPreviewGenerating` is used in desktop and mobile.",
    );
    const out = normalizeMarkdownForRender(t);
    expect(out).not.toBe(t);
    expect(out).toContain('The user wants to know');
    expect(out).not.toContain('```reasoning');
    expect(out.split('\n')[0]).toContain('The user wants to know');
    // 幂等
    expect(normalizeMarkdownForRender(out)).toBe(out);
  });

  it('闭合的 reasoning 块不动（可能是合法示例）', () => {
    const t = L('```reasoning', 'some note', '```');
    expect(normalizeMarkdownForRender(t)).toBe(t);
  });

  it('行内提及 ```reasoning 不动', () => {
    const t = '用 ```reasoning 写思考过程\n';
    expect(normalizeMarkdownForRender(t)).toBe(t);
  });

  it('非 reasoning 的未闭合块不动（保护裸围栏示意图）', () => {
    const t = L('```', '│ box │', '└───┘');
    expect(normalizeMarkdownForRender(t)).toBe(t);
  });

  it('开栏行粘正文时不处理（交粘尾开栏支）', () => {
    const t = L('正文:```reasoning', 'some thinking');
    expect(normalizeMarkdownForRender(t)).toBe(t);
  });
});
