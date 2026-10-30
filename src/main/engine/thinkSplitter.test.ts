/**
 * ThinkSplitter 单测（src/main/engine/thinkSplitter.ts）。
 *
 * 主回归：2026-09-18 真实事故 —— omp / `google-antigravity/gemini-3.8-flash` 会话
 * d3018d31 的两段回答都断在半句（正文尾部被改判成 thinking 躲进折叠块）。事故原文里
 * 模型用行内代码引用 `<think>` 标签（讨论 titleGen 清洗逻辑），旧实现直接吞标签 +
 * 把其后整段可见正文翻成 thinking，且那段正文没有 `</think>` 永不回切。
 *
 * 另外固化三条口径不变量：
 *  1) 只有被识别的标签字符会被吞 → 去掉全部标签字面量后，输出与输入必须逐字相等
 *     （同时抓丢字与重复）；
 *  2) 任意分片方式（全部二分切点 / 逐字符 / 逐码元）与整体喂入等价；
 *  3) 围栏口径只允许「多显示」方向的偏差：绝不允许分流器认为「不在围栏内」而渲染层
 *     `hasUnclosedFence` 认为「在围栏内」（那一侧会把正文吞进 thinking）。
 */

import { describe, expect, it } from 'vitest';

import { hasUnclosedFence } from '@shared/mdFence';

import { ThinkSplitter, type SplitPart } from './thinkSplitter';

/** 整体喂入后的合并输出。 */
function feed(chunks: string[]): SplitPart[] {
  const s = new ThinkSplitter();
  const out: SplitPart[] = [];
  for (const c of chunks) out.push(...s.push(c));
  out.push(...s.flush());
  return merge(out);
}

function merge(parts: SplitPart[]): SplitPart[] {
  const out: SplitPart[] = [];
  for (const p of parts) {
    const last = out[out.length - 1];
    if (last && last.kind === p.kind) last.text += p.text;
    else out.push({ ...p });
  }
  return out;
}

/** 去掉标签字面量（被识别的标签按设计吞掉，其余字符一个都不许动）。 */
const stripTags = (t: string): string =>
  t
    .split('<thinking>').join('')
    .split('</thinking>').join('')
    .split('<think>').join('')
    .split('</think>').join('');

const texts = (parts: SplitPart[]): string[] => parts.filter((p) => p.kind === 'text').map((p) => p.text);
const thinks = (parts: SplitPart[]): string[] => parts.filter((p) => p.kind === 'thinking').map((p) => p.text);

/** 事故原文 1（turn 1）：行内代码引用 `<think>`，其后还有段落与代码围栏。 */
const ACCIDENT_1 =
  '4. **清洗管道截取了第一行**：\n' +
  '   主进程 `src/main/titleGen.ts` 原清洗逻辑仅移除了 `<think>` 标签和引号，' +
  '随后直接执行了按换行切分的第 0 行：\n' +
  '   ```ts\n   const title = (data.choices?.[0]?.message?.content ?? \'\').split(\'\\n\')[0];\n   ```\n' +
  '   于是首行被取成了 ```json，标题就成了代码标记。\n';

/** 事故原文 2（turn 2）：同一形态的第二个断口。 */
const ACCIDENT_2 =
  '\n   - 覆盖正常名词短语截断；\n' +
  '   - `<think>` / `<thought>` 思考块剔除；\n' +
  '   - ` ```json\n{\n  "title": "x"\n}\n``` ` 解包与提取；\n';

/** 2026-10-30 真机原文（会话 579dae67 turn 8，12:26:15 落库的 text 条目）：模型把整段推理
 *  用 `<thinking>` 长拼写写进**正文**，旧实现只认 `<think>` 故整块漏进正文。 */
const LEAKED_20261030 =
  '<thinking>\n用户希望我对这批 WIP 收容与恢复的代码进行审核。根据历史对话，这是第二批提交（11486889），' +
  '包含整检出 WIP 收容与应用内恢复的核心功能。我需要：\n\n1. 完整读取相关代码\n2. 深度理解逻辑流程\n' +
  '3. 进行独立、全面的静态审核\n\n让我先从架构层面开始，然后逐模块深入审查。\n</thinking>\n\n' +
  '我将对整检出 WIP 收容与恢复的代码进行全面独立审核。首先梳理代码结构：\n\n';

describe('ThinkSplitter 事故回归（正文不得被吞进 thinking）', () => {
  it('行内代码引用 `<think>` → 全段 text，标签字面保留', () => {
    const parts = feed([ACCIDENT_1]);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.kind).toBe('text');
    expect(parts[0]!.text).toBe(ACCIDENT_1);
    expect(thinks(parts)).toHaveLength(0);
  });

  it('事故原文 2（行内代码 + 内嵌 json 围栏）→ 全段 text', () => {
    const parts = feed([ACCIDENT_2]);
    expect(parts).toHaveLength(1);
    expect(parts[0]!.kind).toBe('text');
    expect(thinks(parts)).toHaveLength(0);
  });

  it('正文夹带开标签（非行首）→ 不翻转', () => {
    const text = '结论见 `<think>` 标记，随后是正文。\n';
    expect(feed([text])).toEqual([{ kind: 'text', text }]);
  });

  it('正文裸写闭标签 → 不翻转（无 thinking 态可收）', () => {
    const text = '注意结束标记 </think> 之后的内容仍在正文里。\n';
    expect(feed([text])).toEqual([{ kind: 'text', text }]);
  });
});

describe('ThinkSplitter 真内联推理仍分流（MiniMax 形态）', () => {
  it('开标签在内容起点 → thinking + text', () => {
    const parts = feed(['<think>\n先想一下\n</think>\n\n答案是 42。\n']);
    expect(parts).toEqual([
      { kind: 'thinking', text: '\n先想一下\n' },
      { kind: 'text', text: '\n\n答案是 42。\n' },
    ]);
  });

  it('前言换行之后的行首开标签 → 正常分流', () => {
    const parts = feed(['先说明。\n\n<think>想</think>答。']);
    expect(parts).toEqual([
      { kind: 'text', text: '先说明。\n\n' },
      { kind: 'thinking', text: '想' },
      { kind: 'text', text: '答。' },
    ]);
  });

  it('行首 ≤3 空格缩进仍算行首', () => {
    expect(thinks(feed(['   <think>想</think>答']))).toEqual(['想']);
  });

  it('≥4 空格 / 制表缩进 = 缩进代码块 → 字面', () => {
    expect(thinks(feed(['    <think>想</think>答']))).toEqual([]);
    expect(thinks(feed(['\t<think>想</think>答']))).toEqual([]);
  });

  it('大小写不敏感不成立（维持既有口径）', () => {
    expect(thinks(feed(['<THINK>想</THINK>答']))).toEqual([]);
  });
});

describe('ThinkSplitter 2026-10-30 加固：`<thinking>` 长拼写（opencode + qoder/Cantus 400K 真机）', () => {
  it('真机原文：整段推理进 thinking，正文原样回到 text', () => {
    const parts = feed([LEAKED_20261030]);
    expect(parts[0]!.kind).toBe('thinking');
    expect(parts[parts.length - 1]!.kind).toBe('text');
    expect(thinks(parts).join('')).toContain('逐模块深入审查。');
    expect(texts(parts).join('')).toBe(
      '\n\n我将对整检出 WIP 收容与恢复的代码进行全面独立审核。首先梳理代码结构：\n\n',
    );
  });

  it('开/闭拼写混用也成对生效', () => {
    expect(thinks(feed(['<thinking>想</think>答']))).toEqual(['想']);
    expect(thinks(feed(['<think>想</thinking>答']))).toEqual(['想']);
  });

  it('围栏内的 `<thinking>` 一律字面，围栏外的行首仍生效', () => {
    const text = '```\n<thinking>\n</thinking>\n```\n<thinking>真推理</thinking>答';
    const out = feed([text]);
    expect(thinks(out)).toEqual(['真推理']);
    expect(texts(out).join('')).toBe('```\n<thinking>\n</thinking>\n```\n答');
  });

  it('非行首 / 大小写不符 仍字面（只放宽拼写，不放宽位置）', () => {
    expect(thinks(feed(['正文里 <thinking> 标签。']))).toEqual([]);
    expect(thinks(feed(['<THINKING>想</THINKING>答']))).toEqual([]);
  });

  it('闭标签从宽：推理里未闭合围栏内的 `</thinking>` 照样收尾正文', () => {
    const out = feed(['<thinking>\n```ts\ncode\n</thinking>\n正文答案']);
    expect(out[out.length - 1]!.kind).toBe('text');
    expect(texts(out).join('')).toContain('正文答案');
  });

  it('半截 `<thinking` / `</thinking` 跨分片 hold 后仍正确分流、不丢字', () => {
    expect(thinks(feed(['<think', 'ing>想</think', 'ing>答']))).toEqual(['想']);
    expect(texts(feed(['<think', 'ing>想</think', 'ing>答']))).toEqual(['答']);
  });
});

describe('ThinkSplitter 闭标签从宽（防同源故障）', () => {
  it('推理里未闭合围栏 + `</think>` → 收尾正文必须回到 text', () => {
    const parts = feed(['<think>\n先看这段：\n```ts\nconst a = 1;\n</think>\n这里是给用户的正文答案。\n']);
    expect(parts[0]!.kind).toBe('thinking');
    expect(parts[parts.length - 1]!.kind).toBe('text');
    expect(texts(parts).join('')).toContain('这里是给用户的正文答案。');
  });
});

describe('ThinkSplitter 围栏内开标签一律字面', () => {
  it('代码块里的 `<think>` 与独立成行的标签 → 全字面，闭栏后的行首标签仍生效', () => {
    const text =
      '说明：\n```ts\nif (s.includes(\'<think>\')) f(s);\n<think>\n</think>\n```\n' + '<think>真推理</think>答';
    const parts = feed([text]);
    expect(parts[0]!.kind).toBe('text');
    expect(texts(parts).join('')).toContain('```ts');
    expect(thinks(parts)).toEqual(['真推理']);
  });

  it('4 反引号包裹内层 ```json（真实原文形态）→ 内层不闭栏', () => {
    const text = '   ````markdown\n   ```json\n   {"title":"x"}\n   ```\n   ````\n<think>之后的真推理</think>答';
    const parts = feed([text]);
    expect(parts[0]!.kind).toBe('text');
    expect(thinks(parts)).toEqual(['之后的真推理']);
  });

  it('CRLF 下闭栏行照样成立', () => {
    const parts = feed(['```\r\ncode\r\n```\r\n<think>想</think>答']);
    expect(thinks(parts)).toEqual(['想']);
  });

  it('带 info 的 ```js 行不闭栏（本行余下非空白）', () => {
    const parts = feed(['```\ncode\n```js\nmore\n```\n<think>想</think>答']);
    expect(thinks(parts)).toEqual(['想']);
  });

  it('反引号围栏 info 含反引号 → 该行不是围栏（对齐 mdFence），其后正文不得被吞', () => {
    // 危险方向的真实反例：mdFence 认为第 3 行的 ``` 是未闭合开栏（其后全是代码），
    // 分流器若把第 1、3 行配成一对围栏，就会去认渲染层当代码显示的标签。
    const text = '``` `x`\ncode\n```\n<think>这本是正文</think>答';
    const parts = feed([text]);
    expect(parts).toEqual([{ kind: 'text', text }]);
    expect(hasUnclosedFence('``` `x`\ncode\n```\n')).toBe(true); // 渲染层：仍在围栏内
  });

  it('闭栏行含内部裸 CR（非 CRLF）→ 不算闭栏（对齐 mdFence）', () => {
    const text = '```\ncode\n```\r\r\n<think>用户正文</think>答';
    expect(thinks(feed([text]))).toEqual([]);
    expect(hasUnclosedFence('```\ncode\n```\r\r\n')).toBe(true); // 渲染层：仍在围栏内
  });

  it('开栏行含内部裸 CR → 该行不是围栏（对齐 mdFence）', () => {
    const text = '```js\rmore\ncode\n```\n<think>用户正文</think>答';
    expect(thinks(feed([text]))).toEqual([]);
    expect(hasUnclosedFence('```js\rmore\ncode\n```\n')).toBe(true); // 渲染层：仍在围栏内
  });

  it('tilde 开栏行含内部裸 CR → 同样不是围栏（旧实现只给反引号开校验窗口，危险方向）', () => {
    // 回归锚点：`~~~…\r\r` 曾是分流器的围栏、渲染层的非围栏 → 两侧闭栏错位，最终
    // 分流器认为不在围栏内而渲染层认为在围栏内（正文被吞）。模糊测试放大后暴露。
    const text = '~~~```\r\r\n<think>用户正文</think>答';
    expect(thinks(feed([text]))).toEqual(['用户正文']);
    expect(hasUnclosedFence('~~~```\r\r\n')).toBe(false); // 渲染层：该行不是围栏
  });
});

describe('ThinkSplitter 流式安全', () => {
  const FIXTURES: Array<[string, string]> = [
    ['事故原文 1', ACCIDENT_1],
    ['事故原文 2', ACCIDENT_2],
    ['MiniMax 正例', '<think>\n推理\n</think>\n\n答案'],
    ['前言 + 行首标签', '前言。\n\n<think>想</think>答'],
    ['围栏内标签', '```ts\nf(\'<think>\');\n<think>\n```\n'],
    ['未闭合围栏 + 闭标签', '<think>\n```ts\ncode\n</think>\n答案'],
    ['嵌套围栏', '```\n````\ninner\n````\n```\n<think>x</think>'],
    ['CRLF', '```\r\ncode\r\n```\r\n<think>x</think>y'],
    ['缩进与制表', '  <think>a</think>\t<think>b</think>    <think>c</think>'],
    ['尾随反引号 / 半截标签', '结尾带反引号 ` 与半截 <thi'],
    ['空行与纯空白', '\n\n   \n\t\n'],
    ['<thinking> 真机泄漏整块', LEAKED_20261030],
    ['<thinking> 半截前缀尾巴', '答案如下\n<thinkin'],
    ['<thinking> 围栏内 + 行首混排', '```\n<thinking>\n</thinking>\n```\n<thinking>真</thinking>答'],
  ];

  it.each(FIXTURES)('%s：任意二分切点与整体喂入等价', (_name, text) => {
    const base = JSON.stringify(feed([text]));
    for (let k = 0; k <= text.length; k++) {
      expect(JSON.stringify(feed([text.slice(0, k), text.slice(k)]))).toBe(base);
    }
  });

  it.each(FIXTURES)('%s：逐字符 / 逐码元喂入等价', (_name, text) => {
    const base = JSON.stringify(feed([text]));
    expect(JSON.stringify(feed([...text]))).toBe(base);
    expect(JSON.stringify(feed(text.split('')))).toBe(base);
  });

  it.each(FIXTURES)('%s：不丢字不重复（去标签后与输入逐字相等）', (_name, text) => {
    const joined = merge(feed([...text])).map((p) => p.text).join('');
    expect(stripTags(joined)).toBe(stripTags(text));
  });

  it('flush 吐出 hold 的尾巴，且幂等', () => {
    const s = new ThinkSplitter();
    const first = merge(s.push('前文\n```'));
    expect(first.map((p) => p.text).join('')).toBe('前文\n');
    const rest = merge(s.flush());
    expect(rest).toEqual([{ kind: 'text', text: '```' }]);
    expect(s.flush()).toEqual([]);
  });

  it('空 delta / 纯换行不产生输出也不卡死', () => {
    const s = new ThinkSplitter();
    expect(s.push('')).toEqual([]);
    expect(s.push('\n')).toEqual([{ kind: 'text', text: '\n' }]);
  });
});

describe('ThinkSplitter 状态机', () => {
  it('reset 清空围栏与 thinking 态（防围栏泄漏到下一回合）', () => {
    const s = new ThinkSplitter();
    s.push('<think>\n```\n');
    s.reset();
    expect(merge([...s.push('<think>想</think>答'), ...s.flush()])).toEqual([
      { kind: 'thinking', text: '想' },
      { kind: 'text', text: '答' },
    ]);
  });

  it('未闭合围栏内开标签一律字面（压制方向）', () => {
    expect(thinks(feed(['```\n<think>想</think>答']))).toEqual([]);
  });
});

/** 口径探针：先用一个闭标签清掉可能残留的 thinking 态（闭标签不受围栏约束），
 *  再在行首放一个隔离的开标签。只有当此刻**不在围栏内**时，标记才会落进 thinking 段
 *  —— 否则整段（含标记）都是字面正文。这样「标记是否进 thinking」就等价于
 *  「分流器是否认为不在围栏内」，与进入探针前的 inThink 残留无关。 */
const PARITY_PROBE = '\n</think>\n<think>PARITY</think>tail';

/** 探针判定：true = 分流器认为探针位置**不在**围栏内。 */
function probeNotInFence(text: string): boolean {
  return thinks(feed([text, PARITY_PROBE])).join('').includes('PARITY');
}

describe('ThinkSplitter 围栏口径安全（与渲染层 hasUnclosedFence 比对）', () => {
  const CORPUS = [
    '```\ncode\n```\n',
    '```\ncode\n',
    '~~~~\ncode\n~~~~\n',
    '~~~\ncode\n~~~\n',
    '   ````markdown\n   ```json\n   {}\n   ```\n   ````\n',
    '```\r\ncode\r\n```\r\n',
    '```js\nmore\n```\n',
    '```js\nmore\n',
    '    ```\ncode\n    ```\n',
    '```` use <think> carefully\n',
    '正文 `行内代码` 结束。\n',
    '```\n```\n```\n',
    '``` `x`\ncode\n```\n',
    '``` a`b\ncode\n```\n',
    '~~~~`\ncode\n~~~~\n',
    '```\ncode\n``\nmore\n```\n',
    '   ```\ncode\n   ```\n',
    '````\n```\ncode\n```\n````\n',
    '```\ncode\n```\r\r\n',
    '```js\rmore\ncode\n```\n',
    '``` \r\ncode\n```\r\n',
    '~~~```\r\r\ncode\n~~~\n',
    '~~~js\rmore\ncode\n~~~\n',
  ];

  it('语料覆盖两侧分支（防止上面的断言退化成恒真）', () => {
    const flipped = CORPUS.map((t) => probeNotInFence(t));
    expect(flipped).toContain(true); // 有「不在围栏内」的样本
    expect(flipped).toContain(false); // 有「在围栏内」的样本
    expect(CORPUS.some((t) => hasUnclosedFence(t))).toBe(true);
    expect(CORPUS.some((t) => !hasUnclosedFence(t))).toBe(true);
  });

  it.each(CORPUS)('%j：每个行边界前缀都不允许「分流器说不在围栏内、渲染层说在围栏内」', (text) => {
    // 危险方向的分叉可能只出现在中途（末尾已收敛），故对每个行边界前缀都探一次。
    const prefixes = [text];
    let acc = '';
    for (const line of text.split(/(?<=\n)/)) {
      acc += line;
      prefixes.push(acc);
    }
    for (const p of prefixes) {
      if (probeNotInFence(p)) expect(hasUnclosedFence(p)).toBe(false);
    }
  });
});

describe('ThinkSplitter 模糊测试（随机串 × 随机分片）', () => {
  // 单字符 + 整 token 混合：纯单字符字母表命中「行首 ``` / <think>」这类多字符 token 的概率过低。
  const ALPHABET = [
    '<', 't', 'h', 'i', 'n', 'k', '>', '/', '`', '~', ' ', '\t', '\n', '\r', 'a', '。', '1',
    '<think>', '</think>', '<thinking>', '</thinking>', '<thinkin', 'king>', '```', '~~~',
    '\n```\n', '\n<think>', '\n<thinking>', '  ```', '```\r\r\n', '```js\r', '``` \r\n', '\r\r\n',
    '</think>\n<think>', '</thinking>\n<thinking>',
  ];

  function rng(seed: number): () => number {
    let s = seed >>> 0;
    return () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  it('随机分片与整体喂入等价，且去标签后逐字相等', () => {
    const rand = rng(20260918);
    for (let round = 0; round < 200; round++) {
      const len = 1 + Math.floor(rand() * 120);
      let text = '';
      for (let i = 0; i < len; i++) text += ALPHABET[Math.floor(rand() * ALPHABET.length)]!;
      const chunks: string[] = [];
      let rest = text;
      while (rest.length > 0) {
        const cut = 1 + Math.floor(rand() * 5);
        chunks.push(rest.slice(0, cut));
        rest = rest.slice(cut);
      }
      const base = JSON.stringify(feed([text]));
      expect(JSON.stringify(feed(chunks))).toBe(base);
      const joined = merge(feed(chunks)).map((p) => p.text).join('');
      expect(stripTags(joined)).toBe(stripTags(text));
      // 口径安全探针（随机语料 × 每个行边界前缀）：危险方向的分叉绝不允许出现。
      let acc = '';
      for (const line of text.split(/(?<=\n)/)) {
        acc += line;
        if (probeNotInFence(acc)) {
          expect(hasUnclosedFence(acc), `危险方向分叉，前缀=${JSON.stringify(acc)}`).toBe(false);
        }
      }
    }
  });
});
