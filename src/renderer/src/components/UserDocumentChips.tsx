/**
 * UserDocumentChips — 桌面用户气泡里的「手机上传非图片附件」只读胶囊行。
 *
 * 为什么是独立叶子模块（契约 452）：`MessageItem.tsx` 停在祖父基线且零余量，
 * 文档胶囊的判定 + 渲染必须外移，宿主只留一处 JSX 调用。判定（`remote-attachments`
 * 目录段 + 非图片）与气泡排版（`resolveUserBubbleLayout` 的 `documentNames`）共用
 * 同一份 helper，避免「判定一处、展示另一处」漂移。
 *
 * 与移动端 `MessageBubble` 的 `documentNames` 胶囊同构：去落盘 uuid 前缀 + 文件
 * 类型图标；落盘路径在 `remote-attachments` 目录，桌面不保证可预览，故不做点击打开。
 */

import { ATTACHMENT_IMAGE_RE } from '../chipMarkers';
import { displayAttachmentName, isRemoteUploadPath } from '@shared/mobileAttachmentPolicy';
import { FileTypeIcon } from './FileTypeIcon';
import { Tip } from './Tip';

/**
 * 手机上传的非图片附件路径（工作区文件引用不在此列 —— 它们由正文标记切分渲染，
 * 绝不能在这里重复展示）。目录段判据走共享 `isRemoteUploadPath`（契约 202）。
 */
export function uploadedDocumentPaths(attachments: readonly string[] | undefined): string[] {
  return (attachments ?? []).filter((p) => !ATTACHMENT_IMAGE_RE.test(p) && isRemoteUploadPath(p));
}

/** 同上，但直接给出展示名（气泡排版只需名字判空，不必二次遍历）。 */
export function uploadedDocumentNames(attachments: readonly string[] | undefined): string[] {
  return uploadedDocumentPaths(attachments).map((p) => displayAttachmentName(p));
}

export function UserDocumentChips({
  attachments,
  bottomMarginClass = '',
}: {
  /** 用户消息的原始 attachments（图片 / 工作区文件引用会在内部被过滤掉）。 */
  attachments: readonly string[] | undefined;
  bottomMarginClass?: string;
}): JSX.Element | null {
  const paths = uploadedDocumentPaths(attachments);
  if (!paths.length) return null;
  return (
    <div className={`flex flex-wrap items-center gap-1.5${bottomMarginClass ? ` ${bottomMarginClass}` : ''}`}>
      {paths.map((path, i) => {
        const name = displayAttachmentName(path);
        return (
          <Tip key={`${path}#${i}`} content={path}>
            <span className="inline-flex max-w-52 items-center gap-1.5 rounded-xl border border-line bg-bg-panel px-2.5 py-1 text-[11.5px] text-ink-soft">
              <span className="inline-flex shrink-0 translate-y-px self-center"><FileTypeIcon name={name} size={12} /></span>
              <span className="truncate">{name}</span>
            </span>
          </Tip>
        );
      })}
    </div>
  );
}
