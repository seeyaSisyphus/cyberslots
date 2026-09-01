/**
 * visionQuery — 视觉属性关键词检测 + 转写 prompt 改写（问题感知转写）。
 * 无 Electron / Node 依赖，vitest 直测。
 *
 * 动机：默认转写 prompt 是「通用描述」，看不到用户问题。用户问「这个按钮
 * 什么颜色 / 两个元素间距多少 / 文字是否对齐」时，通用描述可能压根不提颜色
 * 或不给量化值。检测用户文本里的视觉属性关键词，动态改写转写指令，让视觉
 * 模型针对性输出量化描述（颜色给 HEX、间距给像素、对齐给几何关系）。
 *
 * 纯 prompt 改写，无命中时返回原样（零行为变化、零额外开销）。
 */

export type VisionQueryClass =
  | 'color'
  | 'distance'
  | 'alignment'
  | 'layout'
  | 'position'
  | 'size';

export interface VisionQueryHint {
  /** 命中的类别（稳定序、去重）。 */
  classes: VisionQueryClass[];
  /** 命中的关键词原文（首个命中的，调试/日志用）。 */
  matched: string[];
}

/** 关键词表（中文为主 + 英文兜底，大小写不敏感）。 */
export const VISION_QUERY_KEYWORDS: Record<VisionQueryClass, readonly string[]> = {
  color: ['颜色', '色值', '配色', '色调', '背景色', '字体颜色', '边框颜色', 'color', 'rgb', 'hex', 'hsl', 'palette'],
  distance: ['间距', '距离', '间隔', '缝隙', 'gap', 'spacing', 'padding', 'margin', 'distance', 'px', '像素'],
  alignment: ['对齐', '居中', '靠左', '靠右', '垂直', '水平', '居中显示', 'align', 'center', '对齐方式', '是否对齐'],
  layout: ['布局', '排列', '排版', '结构', '层级', '层级结构', 'layout', 'grid', 'flex', '堆叠'],
  position: ['位置', '坐标', '在哪个', '位于', '哪个位置', 'position', 'coordinate', '左上', '右上', '左下', '右下', '坐标是'],
  size: ['尺寸', '大小', '宽度', '高度', '宽高', '多大', '多宽', '多高', 'size', 'width', 'height', '长度'],
};

const CLASS_ORDER: readonly VisionQueryClass[] = ['color', 'distance', 'alignment', 'layout', 'position', 'size'];

/** 检测用户文本里的视觉属性关键词。永不抛错；空/非串返回空 hint。 */
export function detectVisionQuery(text: string): VisionQueryHint {
  const hint: VisionQueryHint = { classes: [], matched: [] };
  const s = typeof text === 'string' ? text.toLowerCase() : '';
  if (!s.trim()) return hint;
  for (const cls of CLASS_ORDER) {
    for (const kw of VISION_QUERY_KEYWORDS[cls]) {
      if (s.includes(kw.toLowerCase())) {
        hint.classes.push(cls);
        hint.matched.push(kw);
        break;
      }
    }
  }
  return hint;
}

/** 各类别对应的量化转写指令行。 */
const CLASS_INSTRUCTIONS: Record<VisionQueryClass, string> = {
  color: '所有提及的颜色给出 HEX 值（如 #3B82F6）或 RGB，标注主色/背景色/文字色',
  distance: '元素间距给出相对本图的像素估算，明确是水平还是垂直间距',
  alignment: '说明对齐关系（左/中/右、上/中/下）以及是否偏移、偏移多少',
  layout: '按空间顺序描述布局层级与结构关系',
  position: '给出元素在图中大致位置（如左上 1/3 处）与相对坐标',
  size: '给出元素宽高比例或像素估算',
};

/** 命中关键词时改写转写 prompt：前置量化指令块 + 用户问题原文 + 原 prompt；
 *  无命中返回原样。
 *
 *  用户问题原文注入只为提示「重点转写哪些视觉属性」；视觉模型拿到问题容易
 *  顺带把回答/建议/结论写进描述（实测出现过），故必须显式声明转写器角色并禁止解答。 */
export function buildConditionedPrompt(basePrompt: string, userText: string): string {
  const hint = detectVisionQuery(userText);
  if (!hint.classes.length) return basePrompt;
  const lines = hint.classes.map((c) => `- ${CLASS_INSTRUCTIONS[c]}；`);
  return [
    '你是图片转写器，不是问答助手：只客观转述图片中实际可见的内容，输出的是「图片描述」。',
    '【量化转写指令】用户在问视觉属性精确值，请针对性输出量化描述，能用数值/坐标表达的一律给数值：',
    ...lines,
    '无法确定的明确标注「不确定」，绝不猜测。',
    '',
    `【用户问题】${userText}`,
    '（该问题只用于提示重点转写哪些视觉属性，禁止回答、解释或尝试解决它，禁止给建议、判断或结论）',
    '',
    '（以下为默认描述规则）',
    basePrompt,
  ].join('\n');
}
