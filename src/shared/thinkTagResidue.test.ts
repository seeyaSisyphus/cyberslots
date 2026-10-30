/**
 * thinkTagResidue 单测（src/shared/thinkTagResidue.ts）。
 *
 * 钉死四件事：① 残片行（整行只有 `<think>` / `<thinking>` 开闭标签）必须摘除；
 * ② 文本**起始处**的「成对整行标签」泄漏块必须整段摘除（2026-10-30 真机形态）；
 * ③ 围栏代码块内、行内引用、≥4 空格缩进代码块内的标签**必须原样保留**
 * （这是 thinkSplitter「字面标签保持可见」口径要保护的行为，也是 2026-09-18
 * 事故的反向回归锚点）；④ 无残片时返回入参引用（memo 友好）。
 *
 * 契约 473（引擎内联思考标签残片必须在渲染层兜底）的绑定锚点。
 */
import { describe, expect, it } from 'vitest';

import { stripThinkTagResidue } from './thinkTagResidue';

/** 2026-10-30 真机原文（会话 579dae67 turn 8，12:26:15 落库的 text 条目）。 */
const LEAKED_20261030 =
  '<thinking>\n用户希望我对这批 WIP 收容与恢复的代码进行审核。根据历史对话，这是第二批提交（11486889），' +
  '包含整检出 WIP 收容与应用内恢复的核心功能。我需要：\n\n1. 完整读取相关代码\n2. 深度理解逻辑流程\n' +
  '3. 进行独立、全面的静态审核\n\n让我先从架构层面开始，然后逐模块深入审查。\n</thinking>\n\n' +
  '我将对整检出 WIP 收容与恢复的代码进行全面独立审核。首先梳理代码结构：\n\n';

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

  it('`<thinking>` 长拼写的残片行同样摘除（2026-10-30 真机拼写）', () => {
    expect(stripThinkTagResidue('A\n<thinking>\nB\n</thinking>\nC')).toBe('A\nB\nC');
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

describe('thinkTagResidue 泄漏整块摘除（2026-10-30 真机）', () => {
  it('真机原文：起始处整行开标签 → 整行闭标签，整段不渲染，正文从闭标签后开始', () => {
    expect(stripThinkTagResidue(LEAKED_20261030)).toBe(
      '我将对整检出 WIP 收容与恢复的代码进行全面独立审核。首先梳理代码结构：\n\n',
    );
  });

  it('CRLF 原文的泄漏整块同样整段摘除', () => {
    const text = '<thinking>\r\n推理\r\n</thinking>\r\n\r\n正文\r\n';
    expect(stripThinkTagResidue(text)).toBe('正文\r\n');
  });

  it('块前有前置空白行 → 一并吞掉，正文顶格开始', () => {
    expect(stripThinkTagResidue('\n\n<think>\n推理\n</think>\n正文')).toBe('正文');
  });

  it('整条消息只有泄漏块 → 摘成空串', () => {
    expect(stripThinkTagResidue('<think>\n推理\n</think>')).toBe('');
  });

  it('开标签在起始处但没有闭标签 → 不猜着删，退化为只摘标签行（推理文字保留）', () => {
    expect(stripThinkTagResidue('<thinking>\n推理没有闭合')).toBe('推理没有闭合');
  });

  it('幂等：整块摘除后再跑一次返回同一引用', () => {
    const once = stripThinkTagResidue(LEAKED_20261030);
    expect(stripThinkTagResidue(once)).toBe(once);
  });
});

describe('thinkTagResidue 必须保留的形态（反向回归锚点）', () => {
  it('围栏代码块内的独立标签行原样保留（模型演示标签用法）', () => {
    const text = '示例：\n```\n<think>\n</think>\n```\n';
    expect(stripThinkTagResidue(text)).toBe(text);
  });

  it('文本起始处就是围栏：围栏内的 `<thinking>` 块整段原样保留', () => {
    const text = '```\n<thinking>\n推理\n</thinking>\n```\n正文\n';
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

  it('泄漏块不在文本起始处 → 不整段删，只摘标签行（宁多显示不误删正文）', () => {
    const text = '前言。\n<thinking>\n推理\n</thinking>\n正文';
    expect(stripThinkTagResidue(text)).toBe('前言。\n推理\n正文');
  });

  it('无标签文本返回入参引用（memo 友好，不做无谓切分）', () => {
    const text = '普通正文\n```ts\nconst a = 1;\n```\n';
    expect(stripThinkTagResidue(text)).toBe(text);
  });
});
