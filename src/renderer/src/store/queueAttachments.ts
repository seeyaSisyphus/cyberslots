/**
 * queueAttachments — 桌面队列项附件的分类投影（叶子模块，契约 448/452）。
 *
 * 为什么外移：`chatStore.ts` 停在祖父基线（零余量），而 `session.queued` 快照与
 * `session.queueConsumed` 必须共用同一份分类口径。抽成纯函数叶子模块后，宿主只
 * 保留 import，不再为这条投影抬高体量。
 *
 * 口径：
 *  - 图片只给张数（手机端徽标；base64 不出主机）；
 *  - `fileAttachments` 只放真正的文件引用：手机上传文档落在 `remote-attachments`
 *    目录，既不是工作区文件，也不得进入手机端魔法贴切分/编辑回填判据。漏掉这层
 *    过滤，手机端会把上传文档误当工作区文件胶囊，编辑队列项时误报「部分附件保留
 *    在桌面队列中，仅回填了正文」（与 settingsProjection.toRemoteMessages 同口径）。
 */

import { isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';

import { ATTACHMENT_IMAGE_RE } from '../chipMarkers';

export function projectQueuedAttachments(attachments: readonly string[] | undefined): {
  imageCount?: number;
  documentCount?: number;
  fileAttachments?: string[];
} {
  const atts = attachments ?? [];
  const imageCount = atts.filter((p) => ATTACHMENT_IMAGE_RE.test(p)).length;
  const documentCount = atts.filter((p) => !ATTACHMENT_IMAGE_RE.test(p) && isRemoteUploadPath(p)).length;
  const fileAttachments = atts.filter((p) => !ATTACHMENT_IMAGE_RE.test(p) && !isRemoteUploadPath(p));
  return {
    ...(imageCount > 0 ? { imageCount } : {}),
    ...(documentCount > 0 ? { documentCount } : {}),
    ...(fileAttachments.length > 0 ? { fileAttachments } : {}),
  };
}
