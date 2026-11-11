/**
 * thinkingPreview 定向测试：每条用例标注「怎么改坏会红」（契约 203）。
 *  · 段落首行步进逻辑删了 → 流式段落用例红；
 *  · 在写短句兜底删了 → 首行未换行 / 一段到底用例红（退回 deepseek-harness 原版的空白短板）；
 *  · cleanLine 的 `**` / 行首结构符清洗删了 → 清洗用例红；
 *  · 思考结束后误外露正文预览 → 结算空预览用例红。
 */
import { describe, expect, it } from 'vitest';

import { thinkingPreview } from './thinkingPreview';

describe('thinkingPreview · 空与残片', () => {
  it('空串 / 纯空白 → 空预览', () => {
    expect(thinkingPreview('', true)).toBe('');
    expect(thinkingPreview('  \n\t\r\n ', true)).toBe('');
    expect(thinkingPreview('', false)).toBe('');
  });

  it('整行 <think> 残片先剥掉：只有残片 → 空预览；残片后的正文才参与提取', () => {
    expect(thinkingPreview('<think>\n</think>\n', true)).toBe('');
    expect(thinkingPreview('</think>\n\n**排查思路**\n正文', true)).toBe('排查思路');
  });
});

describe('thinkingPreview · 流式：段落首行步进（deepseek-harness 同构）', () => {
  it('首行已换行 → 预览 = 首行（剥 **），同段后续内文不改变预览', () => {
    expect(thinkingPreview('**排查思路**\n先看 buildStream 的分组边界', true)).toBe('排查思路');
    // 同段内文继续增长：预览仍是首行（稳态，不逐 token 变）。
    expect(thinkingPreview('**排查思路**\n先看 buildStream 的分组边界，再核对 holdOpen 的双重门控', true)).toBe('排查思路');
  });

  it('最新段落首行未完成 → 保持前一已完成段落首行，不翻页', () => {
    const text = '第一段标题\n第一段内文\n\n第二段标题\n第二段内文\n\n第三段开头还没换行';
    expect(thinkingPreview(text, true)).toBe('第二段标题');
  });

  it('最新段落首行完成 → 翻到最新首行', () => {
    const text = '第一段标题\n内文\n\n第二段标题\n第二段内文开始了';
    expect(thinkingPreview(text, true)).toBe('第二段标题');
  });

  it('CRLF 段落与换行同样识别', () => {
    expect(thinkingPreview('标题 A\r\n内文\r\n\r\n标题 B\r\n内文 B', true)).toBe('标题 B');
  });
});

describe('thinkingPreview · 流式：在写短句兜底（补 deepseek-harness 空白短板）', () => {
  it('首行尚未换行：直接显示当前在写文本（首个词吐出就有反馈）', () => {
    expect(thinkingPreview('排查 buildStream 的边界', true)).toBe('排查 buildStream 的边界');
  });

  it('一段到底不换行：按句末标点取在写短句，句首锚定左侧', () => {
    expect(thinkingPreview('第一句已经说完。第二句正在写', true)).toBe('第二句正在写');
    expect(thinkingPreview('第一句。第二句。第三句刚开始', true)).toBe('第三句刚开始');
  });

  it('行恰好以标点收尾：保留最后一句完整句（含标点）', () => {
    expect(thinkingPreview('第一句。第二句。', true)).toBe('第二句。');
  });

  it('英文 ! ? 与中文 ；同样算句末', () => {
    expect(thinkingPreview('Really? Yes', true)).toBe('Yes');
    expect(thinkingPreview('第一步；第二步在写', true)).toBe('第二步在写');
  });

  it('ASCII `.` 不当句末：文件路径 / 版本号不被切碎', () => {
    expect(thinkingPreview('Read src/shared/turnFold.ts', true)).toBe('Read src/shared/turnFold.ts');
    expect(thinkingPreview('Upgrade to 0.2.2 first', true)).toBe('Upgrade to 0.2.2 first');
  });

  it('单段多行：首行已完成即命中主路径，预览 = 首行（不是最后一行）', () => {
    expect(thinkingPreview('第一行没有后续\n第二行也没有后续', true)).toBe('第一行没有后续');
  });

  it('段首是空行 / 残片摘除留下的空行：段内首个有内容且已换行的行仍算首行', () => {
    expect(thinkingPreview('\n**排查思路**\n正文', true)).toBe('排查思路');
  });
});

describe('thinkingPreview · 清洗', () => {
  it('行首标题 / 列表 / 引用 / 有序列表符号在预览中剥掉', () => {
    expect(thinkingPreview('## 计划\n第一步', true)).toBe('计划');
    expect(thinkingPreview('- 先跑测试\n再改实现', true)).toBe('先跑测试');
    expect(thinkingPreview('> 引用一句\n后续', true)).toBe('引用一句');
    expect(thinkingPreview('1. 先读文件\n2. 再改', true)).toBe('先读文件');
  });

  it('行内 ** 全部剥掉，空白压平', () => {
    expect(thinkingPreview('**加粗开头** 和 **加粗结尾**\n内文', true)).toBe('加粗开头 和 加粗结尾');
    expect(thinkingPreview('多个   空格\t和制表', true)).toBe('多个 空格 和制表');
  });
});

describe('thinkingPreview · 结算后：思考结束后无需在行外展示预览（返回空串）', () => {
  it('思考结束后一律返回空串（用户点击按需展开全文，外层不露思考正文）', () => {
    expect(thinkingPreview('第一段标题\n内文\n\n第二段标题\n内文 B', false)).toBe('');
    expect(thinkingPreview('只有一行的完整思考', false)).toBe('');
    expect(thinkingPreview('\n\n**真正的首行**\n内文', false)).toBe('');
  });

  it('流式中保持段落首行步进，流式结束后立即收回预览', () => {
    const text = '第一段标题\n内文\n\n第二段标题\n内文 B';
    expect(thinkingPreview(text, true)).toBe('第二段标题');
    expect(thinkingPreview(text, false)).toBe('');
  });
});

describe('空白正文边界', () => {
  it('全空白（含空行）→ 空预览', () => {
    expect(thinkingPreview('\n\n   \n', true)).toBe('');
    expect(thinkingPreview('', false)).toBe('');
  });
});
