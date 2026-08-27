import { useEffect, useRef } from 'react';

import { useEnterLeave } from '../hooks/useEnterLeave';

/**
 * Lightbox — 手机端图片放大查看（全屏）：
 *  - 黑色半透明遮罩 + 居中原图（object-contain，不裁切不糊缩）；
 *  - 点遮罩/图片/× 任意处关闭（手机无 Esc，整屏即关闭热区）；
 *  - 进离场 overlay-in/out + pop-in/out 动画（useEnterLeave 防硬切，
 *    离场期用 lastSrc 快照续显防闪空）；
 *  - 系统返回键（Android 物理返回/手势/浏览器后退）拦截：打开时 pushState，
 *    按 back 时仅关闭图片预览而不退回首页。
 */
export function Lightbox({ src, onClose }: { src: string | null; onClose: () => void }): JSX.Element | null {
  const { mounted, leaving } = useEnterLeave(!!src, 180);
  const lastSrcRef = useRef<string | null>(null);
  if (src) lastSrcRef.current = src;

  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  const pushedRef = useRef(false);

  useEffect(() => {
    if (src) {
      if (!pushedRef.current) {
        history.pushState({ modal: 'lightbox' }, '');
        pushedRef.current = true;
      }
      const onPopState = (): void => {
        if (pushedRef.current) {
          pushedRef.current = false;
          onCloseRef.current();
        }
      };
      window.addEventListener('popstate', onPopState);
      return () => {
        window.removeEventListener('popstate', onPopState);
      };
    } else {
      if (pushedRef.current) {
        pushedRef.current = false;
        history.back();
      }
    }
  }, [src]);

  // 组件卸载时兜底清理未消耗的 history 状态
  useEffect(() => {
    return () => {
      if (pushedRef.current) {
        pushedRef.current = false;
        history.back();
      }
    };
  }, []);
  if (!mounted) return null;
  const shown = lastSrcRef.current;
  return (
    <div
      className={`fixed inset-0 z-50 flex items-center justify-center ${leaving ? 'overlay-out' : 'overlay-in'}`}
      style={{ background: 'rgba(0,0,0,0.88)', pointerEvents: leaving ? 'none' : undefined }}
      onClick={onClose}
      role="dialog"
      aria-label="图片预览"
    >
      {shown && <img src={shown} alt="" className={`max-h-full max-w-full object-contain ${leaving ? 'pop-out' : 'pop-in'}`} />}
      <button
        onClick={onClose}
        aria-label="关闭"
        className="absolute right-3 top-3 flex h-9 w-9 items-center justify-center rounded-full text-[15px] text-white"
        style={{ background: 'rgba(255,255,255,0.14)' }}
      >
        ✕
      </button>
    </div>
  );
}
