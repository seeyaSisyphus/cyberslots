/**
 * thinkingPreview — 思考行「单行同行预览」文本提取（双端唯一真源，纯函数零平台依赖）。
 *
 * 设计来源：deepseek-harness `ReasoningRow.latestCompletedParagraphFirstLine`
 * （流式 = 最新一个「首行已换行完成」的段落首行，章节标题稳态步进）与 `firstLine`
 * （结算后保留首行微摘要），并补原版的一个短板：首行尚未换行、或模型一段到底
 * 不换行时原版预览为空，这里回退到「当前在写短句」，保证首个词吐出就有反馈。
 *
 * 交互契约：思考行默认单行锁高（流式不自动展开、结束不自动折叠，ΔH = 0），
 * 预览只在同一行回答「模型现在在想什么 / 刚才那段想了什么」；完整正文永远由
 * 用户点击展开 ThinkingRevealWindow 阅读，且用户展开后不随流式结束自动合拢。
 *
 * 显示截断（单行 nowrap + 右缘 48px 渐隐 / 终态 truncate）由调用点负责；
 * 这里不做按字符数切片（也就没有代理对刀口问题）。
 */
import { stripThinkTagResidue } from './thinkTagResidue';

/** 行首 markdown 结构符号（标题 / 无序列表 / 引用 / 有序列表）在单行预览里没有信息量。 */
const LEADING_MARKS_RE = /^[ \t]*(?:(?:#{1,6}|[-*+]|>)[ \t]+|\d{1,3}[.)][ \t]+)+/;

/**
 * 句末标点。**刻意不含 ASCII `.`**：文件路径（turnFold.ts）、版本号（0.2.2）、
 * 英文缩写（e.g.）都会被它切成无意义碎片；英文长句的截断由右缘渐隐遮罩承担。
 */
const SENTENCE_END_RE = /[。！？!?；;]/;

/** 清洗一行：去行首结构符、剥 `**` 强调、压平空白。 */
function cleanLine(line: string): string {
  return line.replace(LEADING_MARKS_RE, '').replaceAll('**', '').replace(/\s+/g, ' ').trim();
}

/**
 * 流式预览主路径：按空行分段，从后往前找第一个「首行已敲出换行」的段落，
 * 取它的首行。同一段后续推演内文不改变预览（左端锚定、不逐 token 横移），
 * 直到模型开启下一段并写完新首行才翻页。
 */
function latestCompletedParagraphFirstLine(body: string): string {
  const paragraphs = body.split(/\r?\n[\t ]*\r?\n/);
  for (let i = paragraphs.length - 1; i >= 0; i--) {
    const lines = paragraphs[i]!.split(/\r?\n/);
    // 段内首个「有内容且已换行」的行 = 该段首行（允许段首是空行 / 纯结构符行；
    // 末行没有换行符 = 仍在写，不参与）。
    for (let j = 0; j < lines.length - 1; j++) {
      const first = cleanLine(lines[j]!);
      if (first) return first;
    }
  }
  return '';
}

/**
 * 流式预览兜底：最后一个非空行里「正在写的短句」——按句末标点切段后取最后一个
 * 非空段。句中 = 在写片段（句首锚定左侧、文字只在句尾生长）；该行恰好以标点
 * 收尾时 = 最后一句完整句（含标点）。
 */
function currentSentence(body: string): string {
  const lines = body.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!;
    if (!line.trim()) continue;
    const segments: string[] = [];
    let start = 0;
    for (let j = 0; j < line.length; j++) {
      if (!SENTENCE_END_RE.test(line[j]!)) continue;
      segments.push(line.slice(start, j + 1));
      start = j + 1;
    }
    segments.push(line.slice(start));
    for (let k = segments.length - 1; k >= 0; k--) {
      const cleaned = cleanLine(segments[k]!);
      if (cleaned) return cleaned;
    }
  }
  return '';
}

/**
 * 思考行同行预览。
 *
 * @param text 思考正文原文（先过 `stripThinkTagResidue`，与 ThinkingRevealWindow 同源）
 * @param streaming 是否流式写入中：true = 段落首行步进 / 在写短句兜底；
 *                  false = 首行微摘要（第一个有内容的行，单行文本即整行）
 * @returns 单行预览文本；无可显示内容时返回空串（调用点不渲染预览槽位）
 */
export function thinkingPreview(text: string, streaming: boolean): string {
  if (!text.trim()) return '';
  const body = stripThinkTagResidue(text);
  if (!body.trim()) return '';
  if (streaming) return latestCompletedParagraphFirstLine(body) || currentSentence(body);
  for (const line of body.split(/\r?\n/)) {
    const cleaned = cleanLine(line);
    if (cleaned) return cleaned;
  }
  return '';
}
