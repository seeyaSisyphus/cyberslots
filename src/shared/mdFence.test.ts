/**
 * mdFence 单测（共享真源 src/shared/mdFence.ts，双端合并）：
 * 原桌面 src/renderer/src/mdFence.test.ts 全部用例 + 原移动端
 * mobile/src/components/MdCodeBlock.test.tsx 的 hasUnclosedFence 断言 + 边界补充。
 */

import { describe, expect, it } from 'vitest';

import { hasUnclosedFence, isEngineBookkeepingText, isFenceOnlyText } from './mdFence';

describe('hasUnclosedFence', () => {
  it('已平衡文本 → false', () => {
    expect(hasUnclosedFence('前文\n\n```js\nconst a = 1;\n```\n\n后文段落')).toBe(false);
  });

  it('无围栏纯文本 → false', () => {
    expect(hasUnclosedFence('# 标题\n\n正文段落，含 `行内代码`。\n')).toBe(false);
  });

  it('空字符串 → false', () => {
    expect(hasUnclosedFence('')).toBe(false);
  });

  it('流式半截（未闭合）→ true', () => {
    expect(hasUnclosedFence('看这段：\n```ts\nconst a = 1;')).toBe(true);
  });

  it('以换行结尾的未闭合围栏 → true', () => {
    expect(hasUnclosedFence('```py\nprint(1)\n')).toBe(true);
  });

  it('波浪线围栏未闭合 → true；已闭合 → false', () => {
    expect(hasUnclosedFence('~~~~md\n# hi\n')).toBe(true);
    expect(hasUnclosedFence('~~~~md\n# hi\n~~~~\n尾')).toBe(false);
  });

  it('四反引号包住的三反引号行不构成闭栏 → true', () => {
    expect(hasUnclosedFence('````md\n```js\nx\n```\n')).toBe(true);
    expect(hasUnclosedFence('````md\n```js\nx\n```\n````\n尾')).toBe(false);
  });

  it('短于开栏的同字符行不是闭栏', () => {
    expect(hasUnclosedFence('````txt\n```\n')).toBe(true);
  });

  it('闭栏后随空白仍算闭栏', () => {
    expect(hasUnclosedFence('```\nx\n```   \n尾')).toBe(false);
  });

  it('缩进 ≥4 空格的围栏样行是缩进代码块，不计入围栏', () => {
    expect(hasUnclosedFence('正文：\n\n    ```js\n    x\n\n后续')).toBe(false);
  });

  it('反引号围栏 info string 含反引号时不是开栏', () => {
    expect(hasUnclosedFence('```a`b\nx\n\n尾')).toBe(false);
  });

  it('CRLF 行尾不干扰判定', () => {
    expect(hasUnclosedFence('```js\r\nlet x = 1;\r\n')).toBe(true);
    expect(hasUnclosedFence('```js\r\nlet x = 1;\r\n```\r\n尾')).toBe(false);
  });
});

describe('isFenceOnlyText', () => {
  it('纯 ``` / ~~~ 围栏碎片判定为 true', () => {
    expect(isFenceOnlyText('```')).toBe(true);
    expect(isFenceOnlyText('~~~\n')).toBe(true);
    expect(isFenceOnlyText('```\n\n```\n')).toBe(true);
    expect(isFenceOnlyText('````')).toBe(true);
  });

  it('含正文或代码内容的文本判定为 false', () => {
    expect(isFenceOnlyText('```js\nconst a = 1;\n```')).toBe(false);
    expect(isFenceOnlyText('前文\n```')).toBe(false);
    expect(isFenceOnlyText('')).toBe(false);
  });
});


describe('hasUnclosedFence 边界（迁移补充）', () => {
  it('空串 / 仅空白 / 仅换行 → false', () => {
    expect(hasUnclosedFence('')).toBe(false);
    expect(hasUnclosedFence('   ')).toBe(false);
    expect(hasUnclosedFence('\n\n')).toBe(false);
  });

  it('移动端 MdCodeBlock.test.tsx 原有断言（并入共享真源）', () => {
    expect(hasUnclosedFence('```ts\nconst a = 1;\n```')).toBe(false);
    expect(hasUnclosedFence('```ts\nconst a = 1;')).toBe(true);
    expect(hasUnclosedFence('~~~js\nconsole.log(1);\n~~~')).toBe(false);
    expect(hasUnclosedFence('~~~js\nconsole.log(1);')).toBe(true);
    expect(hasUnclosedFence('普通文本没有任何围栏')).toBe(false);
  });

  it('闭栏可长于开栏；异型围栏互不干扰（须同字符才算闭栏）', () => {
    expect(hasUnclosedFence('~~~~md\n# hi\n~~~~~\n')).toBe(false);
    expect(hasUnclosedFence('```\n~~~\n```\n')).toBe(false);
    expect(hasUnclosedFence('```\n~~~\n```\n~~~\n')).toBe(true);
  });

  it('波浪线围栏 info string 允许反引号', () => {
    expect(hasUnclosedFence('~~~a`b\nx\n~~~\n')).toBe(false);
  });

  it('3 空格缩进算围栏行、4 空格是缩进代码块不算', () => {
    expect(hasUnclosedFence('   ```js\nx\n   ```\n')).toBe(false);
    expect(hasUnclosedFence('    ```js\n    x\n')).toBe(false);
  });

  it('单行裸围栏 / 尾部无换行 → true', () => {
    expect(hasUnclosedFence('```')).toBe(true);
    expect(hasUnclosedFence('~~~')).toBe(true);
  });

  it('脏数据：null / undefined 抛 TypeError（与迁移前一致）', () => {
    expect(() => hasUnclosedFence(null as unknown as string)).toThrow(TypeError);
    expect(() => hasUnclosedFence(undefined as unknown as string)).toThrow(TypeError);
  });

  it('超大输入（2 万行）闭栏状态不丢', () => {
    const closed = [
      '```ts',
      ...Array.from({ length: 20000 }, (_, i) => `const v${i} = ${i};`),
      '```',
    ].join('\n');
    expect(hasUnclosedFence(closed)).toBe(false);
    expect(hasUnclosedFence(closed.slice(0, -4))).toBe(true);
  });
});

describe('isFenceOnlyText 边界（迁移补充）', () => {
  it('空串 / 仅空白 / 仅换行 → false', () => {
    expect(isFenceOnlyText('')).toBe(false);
    expect(isFenceOnlyText('   \n\t\n')).toBe(false);
  });

  it('CRLF / 行首行尾空白 / 多段碎片 → true', () => {
    expect(isFenceOnlyText('```\r\n~~~\r\n')).toBe(true);
    expect(isFenceOnlyText('  ```  \n\t~~~\n')).toBe(true);
  });

  it('混入任一正文行 → false', () => {
    expect(isFenceOnlyText('```\nconst a = 1;\n```')).toBe(false);
    expect(isFenceOnlyText('~~~\n中文说明\n')).toBe(false);
  });

  it('行内围栏（非行首）→ false', () => {
    expect(isFenceOnlyText('x ```')).toBe(false);
  });

  it('脏数据：null / undefined 抛 TypeError（与迁移前一致）', () => {
    expect(() => isFenceOnlyText(null as unknown as string)).toThrow(TypeError);
    expect(() => isFenceOnlyText(undefined as unknown as string)).toThrow(TypeError);
  });

  it('超大输入（2 万行围栏碎片）→ true', () => {
    expect(isFenceOnlyText(Array.from({ length: 20000 }, () => '```').join('\n'))).toBe(true);
  });

  // 实测事故（2026-09-19 手机端截图）：omp 回合末尾单出一个 `` ` `` 文本段，
  // 因不足 3 字符逃过旧判据，作为该回合 trailing text 渲染成悬浮小点挂在
  // 「Worked for」分隔线下。不足围栏长度的纯刻度残片同样没有可读内容。
  it('单/双刻度残片 → true（不足围栏长度的裸 ` / ~ 行）', () => {
    expect(isFenceOnlyText('`')).toBe(true);
    expect(isFenceOnlyText('``')).toBe(true);
    expect(isFenceOnlyText('~')).toBe(true);
    expect(isFenceOnlyText('~~')).toBe(true);
    expect(isFenceOnlyText('`\n~~\n')).toBe(true);
  });

  it('刻度残片判据不放宽到前缀匹配：非纯刻度的反引号行仍 → false', () => {
    expect(isFenceOnlyText('`x`')).toBe(false);
    expect(isFenceOnlyText('``js')).toBe(false);
    expect(isFenceOnlyText('`code`')).toBe(false);
  });
});

describe('isEngineBookkeepingText', () => {
  // 实测事故（2026-09-19）：omp 自动压缩把摘要器信封当普通 assistant 文本
  // 吐回会话 —— 8118 字符「Let me chronologically analyze this conversation」
  // 原样落库渲染。引擎自身 session 文件逐字节一致（role:assistant）。
  const envelope =
    '<analysis>\nLet me chronologically analyze this conversation.\n**Message 1 (user):** …\n</analysis>\n\n' +
    '<summary>\n1. Primary Request and Intent:\n   **Turn 1 (completed):** …\n</summary>';

  it('完整摘要器信封（analysis + summary）→ true', () => {
    expect(isEngineBookkeepingText(envelope)).toBe(true);
  });

  it('仅 analysis 信封（无 summary）→ true', () => {
    expect(isEngineBookkeepingText('<analysis>x</analysis>')).toBe(true);
  });

  // 实测事故的真实形态是**截断**：该条文本止于 `<summary>` 中途（引擎把余下
  // 内容分到相邻 thinking 段）。强求 `</summary>` 闭合会让真事故漏修。
  it('截断信封（<summary> 未闭合）→ true', () => {
    expect(isEngineBookkeepingText('<analysis>x</analysis>\n\n<summary>\n1. Primary Request:\n   **Turn 1** …')).toBe(true);
  });

  it('信封外还有助手正文 → false（保守：宁可多显示也不吃掉真回答）', () => {
    expect(isEngineBookkeepingText(`${envelope}\n\n以上是本次改动的说明。`)).toBe(false);
    expect(isEngineBookkeepingText('先说明一下：\n<analysis>x</analysis>')).toBe(false);
  });

  it('正文里顺带提到标签（非信封形态）→ false', () => {
    expect(isEngineBookkeepingText('引擎会写 `<analysis>` 标签')).toBe(false);
    expect(isEngineBookkeepingText('<analysis>')).toBe(false);
    expect(isEngineBookkeepingText('')).toBe(false);
  });
});
