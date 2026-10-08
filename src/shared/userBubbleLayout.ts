/**
 * userBubbleLayout — 提问气泡边距与实体块间距排版判据（双端单一真源纯函数）。
 *
 * 解决问题：
 * 提问气泡外层若硬编码 `px-4 py-2.5`（16px / 10px），在嵌套图片缩略图或实体卡片
 * （R_inner = 12px rounded-xl）时，顶部间隙 10px 与外框圆角（22px / 20px）几何同心，
 * 但左侧间隙 16px 产生 6px 冗余偏心与不对称断层（左 16px vs 顶 10px，1.6:1 失衡）；
 * 且纯图片气泡会产生横向椭圆拉皮现象。
 *
 * 布局契约（契约 239 升阶收口 + 契约 165 同构）：
 *  1. 包含实体块（图片缩略图 / 图片骨架 / 调试数据大卡 / 浏览器批注大卡）：
 *     外层气泡统一采用 `p-2.5`（10px 四向等宽环带），使实体块四周距气泡边缘
 *     绝对等距对称：移动端外框 22px 达成 22 - 10 = 12px 绝对同心环（完美匹配缩略图 rounded-xl 12px），
 *     桌面端外框 20px (rounded-sheet) 达成 20 - 10 = 10px 紧密贴合；
 *     实体块下方若紧随正文文本，挂载 `mb-2`（8px）呼吸间隔，下方正文首字与
 *     上方实体块左缘在 X = 10px 像素垂线上 100% 垂直贯通；
 *     末位实体块（纯图片提问或纯卡片提问）严禁带 mb，保持气泡四周 10px 绝对对称。
 *
 *  2. 纯文本提问（无图片/无大卡，仅含文本与行内胶囊 FileRefChip/SelRefChip）：
 *     外层气泡统一采用 `px-3 py-2.5`（水平 12px，垂直 10px，1.2:1 比例），
 *     消除原 16px 的过度留白与胶囊左侧断层，同时防首末行贴靠外框 22px 弧线。
 */

import { FILE_CHIP_IMAGE_RE } from './fileChips';
import { isAnnotationSelection } from './selectionChips';
import type { ChatSelection } from './types';

export interface UserBubbleLayoutInput {
  /** 用户提问正文（纯文本或带标记的文本） */
  text?: string | null;
  /** 显式声明是否有图片实体缩略图；未传时自动按 attachments/previews/imageCount 探测 */
  hasImages?: boolean;
  /** 桌面端附件列表（路径列表） */
  attachments?: readonly string[] | null;
  /** 移动端图片预览 URL 列表 */
  previews?: readonly unknown[] | null;
  /** 移动端声明的图片数量（含未就绪等高骨架） */
  imageCount?: number | null;
  /** 桌面端 Web 调试数据魔法贴（console/network/mixed/storage） */
  webDebugCard?: unknown | null;
  /** 显式声明是否有浏览器批注卡；未传时自动按 selections 探测 */
  hasAnnotationCards?: boolean;
  /** 选区列表（桌面或移动端 selections） */
  selections?: readonly ChatSelection[] | readonly unknown[] | null;
}

export interface UserBubbleLayout {
  /** 是否存在图片实体缩略图 */
  hasImages: boolean;
  /** 是否存在实体卡片（调试数据卡或浏览器批注卡） */
  hasCards: boolean;
  /** 是否存在任何实体几何块（图片或卡片） */
  hasEntityBlock: boolean;
  /** 实体块后是否紧随文字正文 */
  hasFollowingText: boolean;
  /** 图片后是否有任何后续内容（包含卡片或正文） */
  hasContentAfterImages: boolean;
  /** 是否为纯实体块气泡（纯图或纯卡片，无后续正文） */
  isPureEntityBubble: boolean;
  /**
   * 外层气泡内边距类名：
   * - 存在实体块（图片/卡片）：统一为 'p-2.5'（四向严格 10px 等宽环带）
   * - 纯文本提问：统一为 'px-3 py-2.5'（水平 12px、垂直 10px）
   */
  bubblePaddingClass: 'p-2.5' | 'px-3 py-2.5';
  /**
   * 实体块（图片附件容器或末位卡片）下边缘呼吸间距：
   * - 后置有正文时为 'mb-2' (8px)；
   * - 无后置正文（纯实体块）时为 '' (0px)，保障上下四周 padding 严格绝对对称。
   */
  entityMarginBottomClass: 'mb-2' | '';
  /**
   * 图片缩略图容器下边缘呼吸间距（双端单一真源）：
   * - 后置有卡片或正文时为 'mb-2' (8px)；
   * - 纯图片提问时为 '' (0px)，双端直接消费本类名，彻底杜绝调用点内联硬编码。
   */
  imageMarginBottomClass: 'mb-2' | '';
}

/**
 * 推导提问气泡排版与边距样式。
 */
export function resolveUserBubbleLayout(input: UserBubbleLayoutInput): UserBubbleLayout {
  const text = (input.text ?? '').trim();
  const hasImages =
    input.hasImages ??
    ((input.previews?.length ?? 0) > 0 ||
      (input.imageCount ?? 0) > 0 ||
      (input.attachments?.some((p) => FILE_CHIP_IMAGE_RE.test(p)) ?? false));

  const hasAnnotationCards =
    input.hasAnnotationCards ??
    (input.selections?.some((s) => typeof s === 'object' && s !== null && isAnnotationSelection(s as ChatSelection)) ??
      false);

  const hasCards = !!input.webDebugCard || hasAnnotationCards;
  const hasEntityBlock = hasImages || hasCards;
  const hasFollowingText = hasEntityBlock && text.length > 0;
  const hasContentAfterImages = hasImages && (hasCards || text.length > 0);
  const isPureEntityBubble = hasEntityBlock && !hasFollowingText && !hasContentAfterImages;
  const imageMarginBottomClass = hasContentAfterImages ? 'mb-2' : '';
  const entityMarginBottomClass = hasFollowingText ? 'mb-2' : '';

  return {
    hasImages,
    hasCards,
    hasEntityBlock,
    hasFollowingText,
    hasContentAfterImages,
    isPureEntityBubble,
    bubblePaddingClass: hasEntityBlock ? 'p-2.5' : 'px-3 py-2.5',
    entityMarginBottomClass,
    imageMarginBottomClass,
  };
}
