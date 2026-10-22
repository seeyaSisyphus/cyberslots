/**
 * stdioLines 单测 —— 共享行帧器（codex / claude / omp）的不变式。
 *
 * 可失败性自检（契约 203；前三条为模块落地时实际改坏验证过的锚点）：
 *   · 残 buffer 溢出判定 `bytes > max` 改成 `>=` ⇒「单行恰在边界」用例红；
 *   · 删掉 reset() 里的 `buffer = ''` ⇒「reset 后再 push」用例红；
 *   · 把 onLine / onOverflow 包进 try/catch 吞掉 ⇒「不吞异常」两条用例红；
 *   · 把 `opts.maxBufferedBytes` 提成构造期快照（或解构参数）⇒「每次 push 现读」
 *     用例红（本轮按任务约束只改测试文件，未在产品代码上实际改坏，删改点见用例内注释）。
 */
import { describe, expect, it } from 'vitest';

import { createStdioLineReader } from './stdioLines';

/** 记录行与溢出事件的最小装配（回调同步写入，push 返回即可断言）。
 *  同时暴露 opts 本体：`maxBufferedBytes` 是「每次 push 现读」的协商值（omp 的
 *  ready.maxFrameBytes 握手后才到），用例需要中途改写它。 */
function harness(maxBufferedBytes: number) {
  const lines: string[] = [];
  const overflows: number[] = [];
  const opts = {
    maxBufferedBytes,
    onLine: (line: string) => lines.push(line),
    onOverflow: (bytes: number) => overflows.push(bytes),
  };
  const reader = createStdioLineReader(opts);
  return { reader, lines, overflows, opts };
}

describe('createStdioLineReader', () => {
  it('跨 chunk 断行：拼回完整行且不丢字节', () => {
    const { reader, lines } = harness(1024);
    reader.push('{"type":"assistant",');
    reader.push('"text":"你');
    expect(lines).toEqual([]);
    reader.push('好"}\n');
    expect(lines).toEqual(['{"type":"assistant","text":"你好"}']);
    expect(reader.bufferedBytes()).toBe(0);
  });

  it('多行同 chunk：按到达顺序逐行回调', () => {
    const { reader, lines } = harness(1024);
    reader.push('a\nb\nc\n');
    expect(lines).toEqual(['a', 'b', 'c']);
    expect(reader.bufferedBytes()).toBe(0);
  });

  it('空行照常回调（跳过由调用方决定）', () => {
    const { reader, lines } = harness(1024);
    reader.push('\n\nx\n');
    expect(lines).toEqual(['', '', 'x']);
  });

  it('CRLF：\\r 原样留在行尾，跨 chunk 切开也不丢', () => {
    const { reader, lines } = harness(1024);
    reader.push('a\r\nb\r');
    expect(lines).toEqual(['a\r']);
    expect(reader.bufferedBytes()).toBe(2);
    reader.push('\n');
    expect(lines).toEqual(['a\r', 'b\r']);
  });

  it('单行恰在边界：等于上限不溢出，超过才丢且 onOverflow 恰好一次', () => {
    const { reader, lines, overflows } = harness(8);
    reader.push('abcdefgh');
    expect(overflows).toEqual([]);
    expect(reader.bufferedBytes()).toBe(8);
    reader.push('\n');
    expect(lines).toEqual(['abcdefgh']);
    expect(reader.bufferedBytes()).toBe(0);

    const exact = harness(8);
    exact.reader.push('abcdefgh\n');
    expect(exact.lines).toEqual(['abcdefgh']);
    expect(exact.overflows).toEqual([]);

    const over = harness(8);
    over.reader.push('abcdefghi');
    expect(over.lines).toEqual([]);
    expect(over.overflows).toEqual([9]);
    expect(over.reader.bufferedBytes()).toBe(0);
    // 归零后不再对同一段残 buffer 重复上报。
    over.reader.push('');
    over.reader.push('y');
    expect(over.overflows).toEqual([9]);
  });

  it('无换行残 buffer 超限：只丢残 buffer，已完整行不受影响', () => {
    const { reader, lines, overflows } = harness(8);
    reader.push('ok\n' + 'x'.repeat(9));
    expect(lines).toEqual(['ok']);
    expect(overflows).toEqual([9]);
    expect(reader.bufferedBytes()).toBe(0);
    // 溢出后重新累积：新残 buffer 正常切行。
    reader.push('next\n');
    expect(lines).toEqual(['ok', 'next']);
    expect(overflows).toEqual([9]);
  });

  it('上限按 UTF-8 字节计量（非字符数）', () => {
    const { reader, lines, overflows } = harness(3);
    reader.push('中'); // 3 字节 / 1 字符
    expect(reader.bufferedBytes()).toBe(3);
    expect(overflows).toEqual([]);
    reader.push('中'); // 6 字节 / 2 字符：字符口径不会溢出，字节口径必须溢出
    expect(overflows).toEqual([6]);
    expect(lines).toEqual([]);
    expect(reader.bufferedBytes()).toBe(0);
  });

  it('maxBufferedBytes 每次 push 现读、不是构造快照（中途收紧上限立即生效）', () => {
    // 契约：omp 的 `ready.maxFrameBytes` 是握手后才读到的，调用方会在 reader
    // 构造之后调整 opts.maxBufferedBytes；实现必须在 push 内读 `opts.maxBufferedBytes`。
    const { reader, lines, overflows, opts } = harness(8);
    reader.push('abc'); // 3 字节 ≤ 8：不溢出
    expect(overflows).toEqual([]);
    expect(reader.bufferedBytes()).toBe(3);

    opts.maxBufferedBytes = 2; // 模拟握手后收紧上限
    reader.push('de'); // 残 buffer 5 字节 > 2：必须立刻溢出
    // 把 `const max = opts.maxBufferedBytes` 提到 createStdioLineReader 顶部（构造
    // 快照）或改成解构参数 `{ maxBufferedBytes }` → 第二次 push 仍按 8 判定，
    // overflows 为空数组，本用例红。
    expect(overflows).toEqual([5]);
    expect(lines).toEqual([]);
    expect(reader.bufferedBytes()).toBe(0);
  });

  it('reset 清空残 buffer，之后的 chunk 不与旧半行拼接', () => {
    const { reader, lines } = harness(1024);
    reader.push('ab');
    expect(reader.bufferedBytes()).toBe(2);
    reader.reset();
    expect(reader.bufferedBytes()).toBe(0);
    reader.push('cd\n');
    expect(lines).toEqual(['cd']);
  });

  it('回调同步：push 返回时行已交付', () => {
    const order: string[] = [];
    const reader = createStdioLineReader({
      maxBufferedBytes: 1024,
      onLine: (line) => order.push(`line:${line}`),
      onOverflow: () => order.push('overflow'),
    });
    reader.push('a\n');
    order.push('after');
    expect(order).toEqual(['line:a', 'after']);
  });

  it('不吞异常：onLine 抛错照常上抛，且该行已被消费（不重复投递）', () => {
    const seen: string[] = [];
    const reader = createStdioLineReader({
      maxBufferedBytes: 1024,
      onLine: (line) => {
        seen.push(line);
        if (line === 'boom') throw new Error('boom');
      },
      onOverflow: () => {},
    });
    expect(() => reader.push('boom\nnext\n')).toThrow('boom');
    // 抛错只中断本次 push 的循环：残 buffer 里的下一行不丢，下一次 push 继续切。
    reader.push('');
    expect(seen).toEqual(['boom', 'next']);
  });

  it('不吞异常：onOverflow 抛错照常上抛，残 buffer 已归零', () => {
    const reader = createStdioLineReader({
      maxBufferedBytes: 4,
      onLine: () => {},
      onOverflow: () => {
        throw new Error('overflow');
      },
    });
    expect(() => reader.push('xxxxx')).toThrow('overflow');
    expect(reader.bufferedBytes()).toBe(0);
  });

  it('空 chunk 不改变状态', () => {
    const { reader, lines, overflows } = harness(8);
    reader.push('');
    expect(lines).toEqual([]);
    expect(overflows).toEqual([]);
    expect(reader.bufferedBytes()).toBe(0);
  });
});
