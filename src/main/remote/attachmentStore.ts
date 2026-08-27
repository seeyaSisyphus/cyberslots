/**
 * attachmentStore — 手机端上传图片的落盘（session.send attachments）。
 *
 * base64 载荷 → userData/remote-attachments/<sessionId>/<uuid>.<ext>。
 * 与桌面附件同语义：历史消息引用稳定路径、不自动删除；目录随会话删除
 * 的清理交给 shadowMaintenance/存储页（与 messages/ 同级，不额外治理）。
 * 校验在 rpcHandler 侧完成（数量/总大小/mime 白名单），这里只做纯落盘。
 */

import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { log } from '../log/logger';

const SCOPE = 'remote.attach';

/** mime → 扩展名（白名单在调用方；未知 mime 不应到达这里）。 */
const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
};

export function isAllowedImageMime(mime: string): boolean {
  return mime in MIME_EXT;
}

export interface RemoteAttachmentInput {
  name?: string;
  mime: string;
  dataBase64: string;
}

/** 保存一批手机上传图片，返回可进 prompt/announceUser 管线的本地路径。 */
export async function saveRemoteAttachments(rootDir: string, sessionId: string, items: RemoteAttachmentInput[]): Promise<string[]> {
  if (items.length === 0) return [];
  const dir = join(rootDir, sessionId);
  await mkdir(dir, { recursive: true });
  const started = Date.now();
  // 最多 6 张小图：并行落盘，避免串行 await 把 session.send/enqueue 的
  // 应答时间线性拉长（移动端上传附件时仍要等全部写完才敢接单）。
  const paths = await Promise.all(
    items.map(async (item) => {
      const ext = MIME_EXT[item.mime] ?? 'bin';
      const file = join(dir, `${randomUUID()}.${ext}`);
      await writeFile(file, Buffer.from(item.dataBase64, 'base64'));
      return file;
    }),
  );
  log.info(SCOPE, 'attachments saved', { sessionId, count: paths.length, ms: Date.now() - started });
  return paths;
}
