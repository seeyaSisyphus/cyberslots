/**
 * Pi 附件内联与「未内联清单」（纯函数）。
 *
 * 这条规则踩过：**未内联清单必须逐项按路径取差集，绝不能拿 inlined.size 去切数组前缀**。
 * 混合附件（`[png, pdf, png]`，中间那个不是图片）按数量切片会把中间的失败项错算成
 * 「已内联」、又把后面成功内联的图片错列进未内联清单 —— 用户看到「这张图没内联」，
 * 而模型其实已经看到了它。
 *
 * 读盘（大小上限、白名单 mime）与文案（i18n）都留在适配器侧注入，本模块只管配对关系。
 */

export interface PiInlineImage {
  type: 'image';
  data: string;
  mimeType: string;
}

export interface PiInlineResult {
  blocks: PiInlineImage[];
  /** **逐项**记录成功内联的路径（刻意是集合而不是计数：见文件头）。 */
  inlined: Set<string>;
}

/**
 * 逐项读盘并内联。
 * @param attachments 用户附件路径（保序）
 * @param readImage 注入的读盘器：读不了 / 非白名单格式返回 undefined/null
 */
export function inlinePiImages(
  attachments: readonly string[] | undefined,
  readImage: (path: string) => { data: string; mediaType: string } | undefined,
): PiInlineResult {
  const blocks: PiInlineImage[] = [];
  const inlined = new Set<string>();
  for (const path of attachments ?? []) {
    const img = readImage(path);
    if (!img) continue;
    blocks.push({ type: 'image', data: img.data, mimeType: img.mediaType });
    inlined.add(path);
  }
  return { blocks, inlined };
}

/** 未内联的附件路径（**保序、逐项差集**）。空数组 = 全部已内联。 */
export function piAttachmentLeftover(
  attachments: readonly string[] | undefined,
  inlined: ReadonlySet<string>,
): string[] {
  return (attachments ?? []).filter((path) => !inlined.has(path));
}
