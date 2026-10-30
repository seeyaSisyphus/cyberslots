/**
 * @vitest-environment node
 *
 * selectionChips 共享纯逻辑测试：
 *  - 三类选区判定 / 行号标签 / 行数统计；
 *  - selectionChipMarker 与桌面 ChipInput 序列化格式逐字节一致
 *    （代码 `名#L起-止(路径)`、终端 `名 N 行(cwd)`、批注 `文案(url)`，zh/en 双语言）；
 *  - serializeAnnotationSelection 结构化块格式。
 */

import { describe, expect, it } from 'vitest';

import type { AnnotationSelection, ChatSelection, CodeSelection, TerminalSelection } from './types';
import type { WebRecordingStep } from './webBrowser';
import {
  buildRecordingSelectionText,
  compactSelector,
  isAnnotationSelection,
  isCodeSelection,
  isTerminalSelection,
  recordStepText,
  selectionChipMarker,
  selectionLineCount,
  selectionRangeLabel,
  serializeAnnotationSelection,
  serializeSelections,
  stripSelectionEnvelope,
  isRaceArtifactSelection,
  formatRaceArtifactSnippet,
  type SelectionChipLabelT,
} from './selectionChips';

const zhT: SelectionChipLabelT = (key, params) => {
  const table = { selLineCount: '{n} 行', annChipLabel: '页面批注：{text}' };
  let s = table[key];
  for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
};
const enT: SelectionChipLabelT = (key, params) => {
  const table = { selLineCount: '{n} lines', annChipLabel: 'Page annotation: {text}' };
  let s = table[key];
  for (const [k, v] of Object.entries(params)) s = s.replaceAll(`{${k}}`, String(v));
  return s;
};

const codeSel: CodeSelection = { id: 's1', path: 'D:/p/main.ts', fileName: 'main.ts', ext: 'ts', startLine: 10, endLine: 20, text: 'x' };
const termSel: TerminalSelection = { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'l1\nl2\nl3\n' };
const annSel: AnnotationSelection = { id: 's3', kind: 'annotation', instruction: '改这个按钮', url: 'https://a.b/c', selector: '#btn' };

describe('判定与标签', () => {
  it('三类选区判别', () => {
    expect(isCodeSelection(codeSel)).toBe(true);
    expect(isTerminalSelection(termSel)).toBe(true);
    expect(isAnnotationSelection(annSel)).toBe(true);
    expect(isCodeSelection(termSel)).toBe(false);
    expect(isTerminalSelection(codeSel)).toBe(false);
  });

  it('selectionRangeLabel：单行 #L10，跨行 #L10-20', () => {
    expect(selectionRangeLabel({ startLine: 10, endLine: 10 })).toBe('#L10');
    expect(selectionRangeLabel({ startLine: 10, endLine: 20 })).toBe('#L10-20');
  });

  it('selectionLineCount：代码按行号区间，终端按快照换行，批注恒 1', () => {
    expect(selectionLineCount(codeSel)).toBe(11);
    expect(selectionLineCount(termSel)).toBe(3);
    expect(selectionLineCount(annSel)).toBe(1);
  });
});

describe('selectionChipMarker 标记构建', () => {
  it('代码选区：名#L起-止(路径)', () => {
    const ref = selectionChipMarker(codeSel, zhT);
    expect(ref).toMatchObject({ id: 's1', kind: 'code', name: 'main.ts', rangeLabel: '#L10-20', path: 'D:/p/main.ts' });
    expect(ref.marker).toBe('main.ts#L10-20(D:/p/main.ts)');
  });

  it('终端选区：名 N 行(cwd)（副标签前导空格并入）', () => {
    const zh = selectionChipMarker(termSel, zhT);
    expect(zh.marker).toBe('p 3 行(D:/p)');
    const en = selectionChipMarker(termSel, enT);
    expect(en.marker).toBe('p 3 lines(D:/p)');
  });

  it('页面批注：文案(url)（zh/en 文案分流）', () => {
    expect(selectionChipMarker(annSel, zhT).marker).toBe('页面批注：改这个按钮(https://a.b/c)');
    expect(selectionChipMarker(annSel, enT).marker).toBe('Page annotation: 改这个按钮(https://a.b/c)');
  });
});

describe('serializeAnnotationSelection', () => {
  it('结构化块含 Request/Target/Page，无 box 时省略 Box 行', () => {
    const out = serializeAnnotationSelection(annSel);
    expect(out).toContain('<browser-annotation>');
    expect(out).toContain('Request: 改这个按钮');
    expect(out).toContain('Target: #btn');
    expect(out).toContain('Page: https://a.b/c');
    expect(out).not.toContain('Box:');
    expect(out.trim().endsWith('</browser-annotation>')).toBe(true);
  });

  it('有 box 时输出取整坐标行', () => {
    const out = serializeAnnotationSelection({ ...annSel, box: { x: 1.4, y: 2.6, width: 100.2, height: 50.8 } });
    expect(out).toContain('Box: 1,3 100×51 (CSS px)');
  });
});

/* ------------------------------------------------------------------ 录制步骤序列化 */

/** 实测同构夹具：外站深页 24 段兜底全链（无锚点）+ 80 字气泡正文 + box，无组件元数据。 */
const DEEP_SEL = ['body', ...Array.from({ length: 22 }, () => 'div'), 'span']
  .map((t) => `${t}:nth-of-type(1)`)
  .join(' > ');

const recStep = (over: Partial<WebRecordingStep> = {}): WebRecordingStep => ({
  id: 'r1',
  action: 'click',
  ownership: 'external',
  createdAt: 0,
  title: '对话',
  url: 'https://chat.example/1',
  selector: DEEP_SEL,
  elementText: '我来帮你生成一份 Word 文档。不过需要确认一下，你希望文档的内容是什么方向呢？比如工作总结、研究报告、会议纪要，或者其他特定主题？如果你…',
  box: { x: 308, y: 190, width: 741, height: 39 },
  ...over,
});

describe('compactSelector', () => {
  it('短选择器原样返回（阈值内不动）', () => {
    expect(compactSelector('#app > div > span')).toBe('#app > div > span');
    expect(compactSelector(undefined)).toBe('');
  });

  it('无锚点深链 → 末 3 段 + 前导省略号', () => {
    const out = compactSelector(DEEP_SEL);
    expect(out).toBe('… > div:nth-of-type(1) > div:nth-of-type(1) > span:nth-of-type(1)');
    expect(out.length).toBeLessThanOrEqual(80);
  });

  it('有锚点时从锚点起保留（锚点段 + 叶）', () => {
    const out = compactSelector(`body > div > #app > div > ${DEEP_SEL}`);
    expect(out.startsWith('… > #app')).toBe(true);
    expect(out.endsWith('span:nth-of-type(1)')).toBe(true);
  });

  it('超长单段兜底截断并补省略号', () => {
    const out = compactSelector('#x'.repeat(200));
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.endsWith('…')).toBe(true);
  });

  it('兜底刀口落在代理对中间 → 回退一位再补省略号（绝不劈开 emoji）', () => {
    // 😀 占 2 码元：默认档刀口（max-1=79）恰落在代理对前半 → 回退到 78 个 a。
    const out = compactSelector('a'.repeat(78) + '😀' + 'b'.repeat(5));
    expect(out).toBe('a'.repeat(78) + '…');
    expect(out.length).toBeLessThanOrEqual(80);
    expect(out.includes('\ud83d')).toBe(false);
  });
});

describe('recordStepText', () => {
  it('可访问名优先于元素文本，压平空白并限长 48', () => {
    expect(recordStepText({ accessibleName: ' 查询 ', elementText: '忽略我' })).toBe('查询');
    expect(recordStepText({ elementText: 'a\n  b' })).toBe('a b');
    const long = recordStepText({ elementText: 'x'.repeat(100) });
    expect(long.length).toBe(48);
    expect(long.endsWith('…')).toBe(true);
    expect(recordStepText({})).toBe('');
  });

  it('限长刀口落在代理对中间 → 回退一位（不产出孤立代理项）', () => {
    // 47 码元刀口恰落在 😀 前半 → cutText 回退到 46，加「…」共 47 码元。
    const out = recordStepText({ elementText: 'a'.repeat(46) + '😀' + 'b'.repeat(10) });
    expect(out).toBe('a'.repeat(46) + '…');
    expect(out.includes('\ud83d')).toBe(false);
  });
});

describe('buildRecordingSelectionText（模型口径）', () => {
  const steps = [recStep(), recStep({ id: 'r2', elementText: '图表', selector: DEEP_SEL.replace('span', 'a') })];

  it('实测场景：无 Box/Target、含 Site 与 Refs，整条压到 480 字符内', () => {
    const out = buildRecordingSelectionText(steps, true);
    expect(out).not.toContain('Box:');
    expect(out).not.toContain('Target:');
    expect(out).not.toContain('Page:');
    expect(out).toContain('Site: 对话 — https://chat.example/1');
    expect(out.split('Site:').length - 1).toBe(1); // 同站点只出一次
    expect(out).toContain('Refs: ');
    expect(out).toMatch(/## 1 click 「我来帮你生成一份 Word 文档/);
    expect(out).toContain('## 2 click 「图表」');
    // 每个 ref 的 selector 都是压缩后的提示（≤80 字符且带省略号）
    const refLine = out.split('\n').find((l) => l.startsWith('Refs: '))!;
    for (const ref of refLine.slice('Refs: '.length).split(' | ')) {
      expect(ref.slice(ref.indexOf('→ ') + 2).length).toBeLessThanOrEqual(80);
      expect(ref).toContain('… > ');
    }
    expect(out.length).toBeLessThanOrEqual(480);
    expect(out.trim().endsWith('</browser-recording>')).toBe(true);
    expect(out.startsWith('<browser-recording>')).toBe(true);
  });

  it('跨站/跨导航在变化处再出 Site 行，navigate 步无 selector 不入 Refs', () => {
    const out = buildRecordingSelectionText([
      recStep(),
      recStep({ id: 'r2', action: 'navigate', selector: undefined, url: 'https://chat.example/2' }),
    ]);
    expect(out.split('Site:').length - 1).toBe(2);
    expect(out).toContain('## 2 navigate');
    expect((out.split('\n').find((l) => l.startsWith('Refs: ')) ?? '').slice(6).split(' | ').length).toBe(1);
  });

  it('无 url/title 的旧数据不产出 Site 行', () => {
    const out = buildRecordingSelectionText([recStep({ title: undefined, url: undefined })]);
    expect(out).not.toContain('Site:');
  });

  it('role 与敏感哨兵：显式 role 才出；redacted 值只出哨兵、byAgent 保留', () => {
    const out = buildRecordingSelectionText([
      recStep({ action: 'fill', role: 'textbox', accessibleName: '密码', value: 'hunter2', redacted: true, byAgent: true }),
    ], true);
    expect(out).toContain('## 1 fill 「密码」 (textbox)');
    expect(out).toContain('Value: <redacted — sensitive field>');
    expect(out).not.toContain('hunter2');
    expect(out).toContain('该步由 AI 操作产生');
  });

  it('本地工程步骤仍带 Component/Source（框架元数据是既有能力，不因瘦身丢失）', () => {
    const out = buildRecordingSelectionText([
      recStep({ ownership: 'local', componentPath: 'App > FilterBar', componentSource: 'src/views/FilterBar.vue:23:5' }),
    ], true);
    expect(out).toContain('Component: App > FilterBar');
    expect(out).toContain('Source: src/views/FilterBar.vue:23:5');
    expect(out).toContain('（工程本地）');
    expect(out).toContain('follow this flow');
  });

  const many = (n: number) => Array.from({ length: n }, (_, i) =>
    recStep({ id: `r${i}`, selector: `${DEEP_SEL} > i${i}`.replace('span', `span[data-testid="very-long-anchor-${i}"]`) }));

  it('Refs 超预算两级收紧：折叠中间步为 …', () => {
    const out = buildRecordingSelectionText(many(24));
    const refs = out.split('\n').find((l) => l.startsWith('Refs: ')) ?? '';
    expect(refs.length).toBeLessThanOrEqual(240);
    expect(refs).toContain('|…|');
    // 折叠只省中间步，编号必须仍与 `## N` 对齐（首尾都在）
    expect(refs.startsWith('Refs: 1→')).toBe(true);
    expect(refs.includes('24→')).toBe(true);
  });
});

/* --------------------------------------------------- 信封序列化与剥离（逆运算） */

describe('serializeSelections 与 stripSelectionEnvelope', () => {
  const codeSel2: CodeSelection = {
    id: 's9', path: 'D:/p/a.ts', fileName: 'a.ts', ext: 'ts', startLine: 3, endLine: 4, text: 'const a = 1;\nconst b = 2;',
  };

  it('信封含出处与快照；无选区返回空串', () => {
    const out = serializeSelections([codeSel2]);
    expect(out).toContain('<selection path="D:/p/a.ts" lines="3-4">');
    expect(out).toContain('```ts');
    expect(out).toContain('const a = 1;');
    expect(out.endsWith('\n\n')).toBe(true);
    expect(serializeSelections([])).toBe('');
    expect(serializeSelections(undefined)).toBe('');
  });

  it('剥离：命中开头信封即剥净，只留提问', () => {
    const envelope = serializeSelections([codeSel2]);
    expect(stripSelectionEnvelope(envelope + '这里有必要初始化url吗', [codeSel2])).toBe('这里有必要初始化url吗');
  });

  it('剥离是幂等的', () => {
    const envelope = serializeSelections([codeSel2]);
    const once = stripSelectionEnvelope(envelope + '提问', [codeSel2]);
    expect(stripSelectionEnvelope(once, [codeSel2])).toBe('提问');
  });

  it('判据零启发式：开头不像信封 / 快照不匹配 / 无选区登记 → 原样返回', () => {
    const envelope = serializeSelections([codeSel2]);
    // 正文里复述信封文字（不是开头）
    expect(stripSelectionEnvelope(`我说过「${envelope}」`, [codeSel2])).toBe(`我说过「${envelope}」`);
    // 开头像信封但快照与登记不符（用户真话恰好以该句开头）
    expect(stripSelectionEnvelope(envelope + 'x', [{ ...codeSel2, text: '改过了' }])).toBe(envelope + 'x');
    // 无选区登记（无从判断）
    expect(stripSelectionEnvelope(envelope + 'x', undefined)).toBe(envelope + 'x');
    expect(stripSelectionEnvelope(envelope + 'x', [])).toBe(envelope + 'x');
    // 无信封的正常提问
    expect(stripSelectionEnvelope('普通提问', [codeSel2])).toBe('普通提问');
  });

  it('三类选区各自成篇：终端/批注信封同样可剥', () => {
    const term: TerminalSelection = { id: 's2', termId: 't1', cwd: 'D:/p', fileName: 'p', text: 'l1\nl2\n' };
    const ann: AnnotationSelection = { id: 's3', kind: 'annotation', instruction: '改这个按钮', url: 'https://a.b/c', selector: '#btn' };
    for (const sel of [term, ann] as ChatSelection[]) {
      const envelope = serializeSelections([sel]);
      expect(stripSelectionEnvelope(envelope + '正文', [sel])).toBe('正文');
    }
  });
});
describe('RaceArtifactSelection 赛马产物魔法贴', () => {
  const raceSel = {
    id: 'race-sel-1',
    kind: 'race_artifact' as const,
    raceId: 'race-100',
    artifactKind: 'planA' as const,
    title: '选手 A 规划方案',
    roleLabel: 'DeepSeek V3',
    text: '# 方案说明\n\n使用两阶段提交保证事务。',
  };

  it('判别函数 isRaceArtifactSelection', () => {
    expect(isRaceArtifactSelection(raceSel)).toBe(true);
    expect(isRaceArtifactSelection({ id: '1', kind: 'annotation', instruction: 'x', url: 'u' })).toBe(false);
  });

  it('构建胶囊标记与视图', () => {
    const marker = selectionChipMarker(raceSel, zhT);
    expect(marker.id).toBe('race-sel-1');
    expect(marker.kind).toBe('race_artifact');
    expect(marker.name).toBe('选手 A 规划方案');
    expect(marker.rangeLabel).toBe(' (DeepSeek V3)');
    expect(marker.path).toBe('race:race-100:planA');
    expect(marker.marker).toBe('选手 A 规划方案 (DeepSeek V3)(race:race-100:planA)');
  });

  it('序列化信封为 <race-artifact>', () => {
    const serialized = serializeSelections([raceSel]);
    expect(serialized).toContain('用户引用了以下赛马环节产物快照（来自赛马任务）：');
    expect(serialized).toContain('<race-artifact raceId="race-100" kind="planA" title="选手 A 规划方案">');
    expect(serialized).toContain('```markdown');
    expect(serialized).toContain('使用两阶段提交保证事务。');
  });

  it('格式化引用片段 formatRaceArtifactSnippet', () => {
    const snippet = formatRaceArtifactSnippet('选手 A 方案', '# 方案正文');
    expect(snippet).toContain('> 🏇 **选手 A 方案**');
    expect(snippet).toContain('```markdown\n# 方案正文\n```');
  });
});
