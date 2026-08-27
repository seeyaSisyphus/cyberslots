import { describe, expect, it } from 'vitest';

import { hasUnclosedFence, isFenceOnlyText } from './mdFence';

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
