/**
 * thinkTagResidue 单测（src/shared/thinkTagResidue.ts）。
 *
 * 钉死三件事：① 残片行（整行只有 `<think>` / `</think>`）必须摘除；
 * ② 围栏代码块内、行内引用、≥4 空格缩进代码块内的标签**必须原样保留**
 * （这是 thinkSplitter「字面标签保持可见」口径要保护的行为，也是 2026-09-18
 * 事故的反向回归锚点）；③ 无残片时返回入参引用（memo 友好）。
 *
 * 契约 473（引擎内联思考标签残片必须在渲染层兜底且只摘整行）的绑定锚点。
 */
import { describe, expect, it } from 'vitest';

import { stripThinkTagResidue } from './thinkTagResidue';

describe('thinkTagResidue 残片行摘除', () => {
  it('独占一行的闭标签 → 整行摘除，前后正文与行号不变', () => {
    const text = '让我先看文件。\n</think>\n让我使用 git 还原文件：\n';
    expect(stripThinkTagResidue(text)).toBe('让我先看文件。\n让我使用 git 还原文件：\n');
  });

  it('同一行多个标签（`</think> </think>`）→ 整行摘除', () => {
    expect(stripThinkTagResidue('正文\n</think> </think>\n后续')).toBe('正文\n后续');
  });

  it('开标签独占一行同样摘除', () => {
    expect(stripThinkTagResidue('A\n<think>\nB')).toBe('A\nB');
  });

  it('≤3 空格缩进的残片行摘除', () => {
    expect(stripThinkTagResidue('A\n   </think>\nB')).toBe('A\nB');
  });

  it('CRLF 原文：行尾 \\r 不影响判定，摘除后不残留空行', () => {
    expect(stripThinkTagResidue('A\r\n</think>\r\nB')).toBe('A\r\nB');
  });

  it('首行就是残片 → 不留前导空行', () => {
    expect(stripThinkTagResidue('</think>\n正文')).toBe('正文');
  });

  it('幂等：清理结果再跑一次不变', () => {
    const once = stripThinkTagResidue('A\n</think>\nB');
    expect(stripThinkTagResidue(once)).toBe(once);
  });
});

describe('thinkTagResidue 必须保留的形态（反向回归锚点）', () => {
  it('围栏代码块内的独立标签行原样保留（模型演示标签用法）', () => {
    const text = '示例：\n```\n<think>\n</think>\n```\n';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('行内引用（行首是反引号）原样保留', () => {
    const text = '旧实现只移除了 `<think>` 标签和引号。';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('句中出现的标签原样保留', () => {
    const text = '正文里夹带 <think> 标签时保持可见。';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('行首缩进 ≥4 空格 = 缩进代码块，原样保留', () => {
    const text = '说明：\n    </think>\n';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('单行内联成对形态不在本函数职责内（保留现状）', () => {
    const text = '<think>推理</think>答案';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('`<thinking>` 等其他标签不误伤', () => {
    const text = '<thinking>\n正文\n</thinking>';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('无标签文本返回入参引用（memo 友好，不做无谓切分）', () => {
    const text = '普通正文\n```ts\nconst a = 1;\n```\n';
    expect(stripThinkTagResidue(text)).toBe(text);
  });
});
