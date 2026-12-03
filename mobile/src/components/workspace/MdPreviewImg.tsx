/**
 * 移动端 MdPreviewImg — `@shared-ui/components/MdPreviewImgView` 的 memo 适配器。
 *
 * 仅注入手机端 RPC `fs.read` 读图通道（主进程侧自带工作区越界与体积校验）；
 * 路径归一化、缓存与占位 UI 全由共享层承担。
 */
import { memo, useCallback, type ImgHTMLAttributes } from 'react';

import { MdPreviewImgView } from '@shared-ui/components/MdPreviewImgView';
import type { RemoteFileContent } from '../../rpc/protocol';
import { client } from '../../store/remoteStore';

export { clearMdPreviewImgCache } from '@shared-ui/components/MdPreviewImgView';

export interface MdPreviewImgProps extends ImgHTMLAttributes<HTMLImageElement> {
  node?: unknown;
  docPath: string;
  sessionId: string;
  refreshKey: number | string;
}

export const MdPreviewImg = memo(function MdPreviewImg({
  docPath,
  sessionId,
  refreshKey,
  ...props
}: MdPreviewImgProps): JSX.Element | null {
  const loadLocalImage = useCallback(
    (localPath: string) =>
      client
        .call<RemoteFileContent>('fs.read', { sessionId, path: localPath }, 30_000)
        .then((res) => res?.imageUrl ?? null)
        .catch(() => null),
    [sessionId],
  );
  return (
    <MdPreviewImgView
      {...props}
      docPath={docPath}
      cacheScope={`${sessionId}|${refreshKey}`}
      loadLocalImage={loadLocalImage}
    />
  );
});

export default MdPreviewImg;
