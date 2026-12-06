/**
 * FileLinkTip — 本地文件链接 / 行内文件 chip 的悬浮说明唯一实现。
 *
 * 为什么要共用：聊天正文的链接（MdLink）与行内路径 chip（MessageItem）都会
 * 展示同一组三键语义，早先各写一份 —— 结果我给 MdLink 做了类型裁剪而 chip
 * 还在宣传无效路径。浏览器入口的裁剪口径与 @shared/localLinks 的闸门同源：
 * md / txt / 代码等纯文本在浏览器里只会显示原始文本（预览面板才是渲染态），
 * 不再向用户宣传；PDF 内置浏览器不渲染（WCV 未启用 Chromium PDF 阅读器），
 * 只保留系统浏览器一行。
 */

import { isBrowserDocumentPath, isBuiltinBrowserDocumentPath, type LocalLinkTarget } from '@shared/localLinks';

import { useT } from '../i18n';
import { formatShortcutText } from '../shortcuts';

export function FileLinkTip({ target }: { target: LocalLinkTarget }): JSX.Element {
  const t = useT();
  const builtin = isBuiltinBrowserDocumentPath(target.path);
  const external = isBrowserDocumentPath(target.path);
  return (
    <div className="space-y-0.5">
      <div className="font-mono text-[11px]">{target.rawReference}</div>
      <div>{t('fileLinkOpenPreview')}</div>
      {builtin && <div>{formatShortcutText(t('fileLinkOpenInternal'))}</div>}
      {external && <div>{formatShortcutText(builtin ? t('fileLinkOpenExternal') : t('fileLinkOpenExternalOnly'))}</div>}
    </div>
  );
}
