/**
 * 桌面端 MdPreviewImg — `@shared-ui/components/MdPreviewImgView` 的 memo 适配器。
 *
 * 仅注入工作区/产物边界校验（isPathAllowedForMdImage）与 Electron IPC 读图通道
 * （window.cyberslots.attachmentDataUrl）；路径归一化、缓存与占位 UI 全由共享层承担。
 */
import { memo, useCallback, type ImgHTMLAttributes } from 'react';

import { MdPreviewImgView } from '@shared-ui/components/MdPreviewImgView';
import { isPathAllowedForMdImage } from '@shared/localLinks';

export { clearMdPreviewImgCache } from '@shared-ui/components/MdPreviewImgView';

export interface MdPreviewImgProps extends ImgHTMLAttributes<HTMLImageElement> {
  node?: unknown;
  docPath: string;
  sessionId: string;
  allowedRoots: readonly string[];
}

export const MdPreviewImg = memo(function MdPreviewImg({
  docPath,
  sessionId,
  allowedRoots,
  ...props
}: MdPreviewImgProps): JSX.Element | null {
  const loadLocalImage = useCallback(
    (localPath: string) =>
      isPathAllowedForMdImage(localPath, docPath, allowedRoots)
        ? window.cyberslots.attachmentDataUrl(localPath).catch(() => null)
        : Promise.resolve(null),
    [docPath, allowedRoots],
  );
  return <MdPreviewImgView {...props} docPath={docPath} cacheScope={sessionId} loadLocalImage={loadLocalImage} />;
});

export default MdPreviewImg;
