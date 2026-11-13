/**
 * opencodeAttachments — 附件分流（P3 第十二刀）。
 *
 * `buildAttachments` 的判定：图片 / 文本 / PDF 走 `files`（URI + 文件名），其余只作
 * `pathNotes`（提示文本）。分错会让二进制附件被当文本塞进模型上下文。
 */
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import { inlineImageMime, isTextLikePath } from '../attachments';

export interface SplitAttachments {
  files: Array<{ uri: string; name: string }>;
  pathNotes: string[];
}

export function splitOpencodeAttachments(paths: readonly string[] | undefined): SplitAttachments {
  const files: SplitAttachments['files'] = [];
  const pathNotes: string[] = [];
  for (const path of paths ?? []) {
    const name = basename(path);
    const uri = pathToFileURL(path).href;
    if (inlineImageMime(path) || isTextLikePath(path) || /\.pdf$/i.test(path)) files.push({ uri, name });
    else pathNotes.push(path);
  }
  return { files, pathNotes };
}
