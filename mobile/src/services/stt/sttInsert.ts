/**
 * sttInsert.ts — 移动端语音识别（STT）文本在光标/选区处的智能拼接算法。
 *
 * 核心设计：
 * 1. 优先在用户当前光标位置插入（而非强制追加到末尾）；
 * 2. 若存在选中区域（selectionStart !== selectionEnd），则替换选中内容；
 * 3. 智能处理分词空格：
 *    - 若在末尾追加（旧行为），保持在非空前缀后补空格，保证追加分句的自然停顿并与历史用例兼容；
 *    - 若在文本中间插入：
 *      - 纯中文（汉字/全角标点）相接时不插入冗余空格，避免中文断裂；
 *      - 仅在英文字母/数字相接时补充空格（padLeft / padRight），防止英文单词粘连；
 *      - 若相接侧已有空白符（空格/换行），绝不重复添加多余空格；
 * 4. 返回插入后的全新文本与新光标索引位置（紧跟在插入内容之后）。
 */

export interface TextSelection {
  start: number;
  end: number;
}

export interface SpliceVoiceResult {
  text: string;
  cursor: number;
}

/** 判断字符是否为拉丁字母或数字（需要英文分词空格） */
function isAlphaNum(ch?: string): boolean {
  if (!ch) return false;
  return /[a-zA-Z0-9]/.test(ch);
}

/** 分句去重比对键：去首尾空白与两端句读标点，用于「interim 提升结算 vs 服务端迟到 final」
 *  的同句判重——final 常带句末标点而 interim 不带，逐字比较会漏判导致重复插入。 */
export function sentenceDedupeKey(text: string): string {
  return text
    .trim()
    .replace(/^[。，！？；：、,.!?;:'"“”‘’…—~·\s]+/u, '')
    .replace(/[。，！？；：、,.!?;:'"“”‘’…—~·\s]+$/u, '');
}

/**
 * 将语音识别结果插入到 base 文本的光标或选区处。
 *
 * @param base 原有输入框文本
 * @param selection 用户光标或选区，为 null/undefined 时默认视为文本末尾
 * @param voiceText 本次语音转写完成的最终文本
 */
export function spliceVoiceText(
  base: string,
  selection: TextSelection | null | undefined,
  voiceText: string,
): SpliceVoiceResult {
  const trimmedVoice = voiceText.trim();
  if (!trimmedVoice) {
    const fallbackCursor = selection ? Math.max(0, Math.min(selection.start, base.length)) : base.length;
    return { text: base, cursor: fallbackCursor };
  }

  // 规范化选区边界
  const rawStart = selection?.start ?? base.length;
  const rawEnd = selection?.end ?? base.length;
  const validStart = Math.max(0, Math.min(Math.min(rawStart, rawEnd), base.length));
  const validEnd = Math.max(validStart, Math.min(Math.max(rawStart, rawEnd), base.length));

  const before = base.slice(0, validStart);
  const after = base.slice(validEnd);

  // 1. 左侧前缀空格决策（padLeft）
  let padLeft = '';
  if (before.length > 0 && !/\s$/.test(before)) {
    if (validStart >= base.length) {
      // 光标在末尾（追加态），保持原有一致的追加分词空格
      padLeft = ' ';
    } else if (isAlphaNum(before.slice(-1)) && isAlphaNum(trimmedVoice[0])) {
      // 文本中间插入：仅当左右均为英文/数字相接时补充空格，防止单词拼合粘连
      padLeft = ' ';
    }
  }

  // 2. 右侧后缀空格决策（padRight）
  let padRight = '';
  if (after.length > 0 && !/^\s/.test(after)) {
    if (isAlphaNum(trimmedVoice.slice(-1)) && isAlphaNum(after[0])) {
      // 文本中间插入：仅当语音末尾与右侧首字均为英文/数字时补充空格
      padRight = ' ';
    }
  }

  const inserted = padLeft + trimmedVoice + padRight;
  const nextText = before + inserted + after;
  // 光标定位在刚插入的语音内容结尾（紧跟在 padLeft + trimmedVoice 之后，不跳过 padRight 避免跳过右侧新空格）
  const nextCursor = before.length + (padLeft + trimmedVoice).length;

  return {
    text: nextText,
    cursor: nextCursor,
  };
}
