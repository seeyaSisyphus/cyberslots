// @vitest-environment jsdom
// 需要 jsdom：被测叶子模块的依赖链（logger.ts 等）模块级访问 window。

/**
 * 队列项附件投影单一真源（`session.queued` / `session.queueConsumed` 共用）。
 *
 * 审核 blocking：手机上传的文档落在 `<userData>/remote-attachments` 目录，若被
 * 当成工作区文件塞进 `fileAttachments`，手机端编辑队列项会把「文档已完整回填」
 * 误报成「部分附件保留在桌面队列中，仅回填了正文」。这里锁住分类口径：
 *  - 图片 → 只给 imageCount；
 *  - remote-upload 非图片 → 两边都不进（不是工作区文件）；
 *  - 真正的工作区文件引用 → 进 fileAttachments。
 *
 * 破坏性自检：删掉 `projectQueuedAttachments` 里的 `!isRemoteUploadPath(p)` 过滤，
 * 本文件即红（remote 文档会重新出现在 fileAttachments）。
 *
 * 契约 448/452：函数已外移到叶子模块 `./queueAttachments`，本用例直接锁叶子真源
 * （不再经 chatStore 门面），避免宿主为一条投影抬高体量。
 */

import { describe, expect, it } from 'vitest';

import { projectQueuedAttachments } from './queueAttachments';

const REMOTE_DIR = 'C:/Users/x/AppData/Roaming/cyberslots/remote-attachments';
const REMOTE_DOC = `${REMOTE_DIR}/123e4567-e89b-12d3-a456-426614174000-需求.pdf`;

describe('projectQueuedAttachments 队列附件分类', () => {
  it('图片只给张数；remote-upload 文档不进 fileAttachments；工作区文件引用保留', () => {
    expect(
      projectQueuedAttachments(['C:/photos/a.png', REMOTE_DOC, 'D:/proj/main.ts']),
    ).toEqual({
      imageCount: 1,
      documentCount: 1,
      fileAttachments: ['D:/proj/main.ts'],
    });
  });

  it('纯手机上传文档：只给 documentCount（不得被当成工作区文件）', () => {
    expect(projectQueuedAttachments([REMOTE_DOC])).toEqual({ documentCount: 1 });
    // 反斜杠路径同口径
    expect(
      projectQueuedAttachments([
        'C:\\Users\\x\\AppData\\Roaming\\cyberslots\\remote-attachments\\123e4567-e89b-12d3-a456-426614174000-规格.docx',
      ]),
    ).toEqual({ documentCount: 1 });
  });

  it('手机上传图片仍按图片计数（不因目录是 remote-attachments 被排除）', () => {
    expect(
      projectQueuedAttachments([`${REMOTE_DIR}/123e4567-e89b-12d3-a456-426614174000-photo.png`]),
    ).toEqual({ imageCount: 1 });
  });

  it('文件名含 remote-attachments 字样但不在该目录段：仍按工作区文件引用保留', () => {
    expect(projectQueuedAttachments(['D:/proj/remote-attachments-report.pdf'])).toEqual({
      fileAttachments: ['D:/proj/remote-attachments-report.pdf'],
    });
  });

  it('空/缺省附件：返回空投影', () => {
    expect(projectQueuedAttachments(undefined)).toEqual({});
    expect(projectQueuedAttachments([])).toEqual({});
  });
});
