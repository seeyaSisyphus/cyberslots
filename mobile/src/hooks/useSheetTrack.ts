/**
 * useSheetTrack — Sheet 位移轨道与卡片解耦。
 *
 * 位移只在全视口轨道上进行：轨道静止时也是 fixed 后代的视口等大同包含块，
 * 因此可常驻 `will-change: transform`，卡片不必随动画起止创建/销毁 transform
 * 属性节点。否则 Chromium 会在进场结束时重建高分 tiling 并重光栅整张卡片。
 */
import { useLayoutEffect, useRef, useState, type RefObject } from "react";

interface SheetTrackGeometry {
  trackRef: RefObject<HTMLDivElement>;
  cardRef: RefObject<HTMLDivElement>;
  /** 已量出卡片高度与位置；进场类必须等它成立后才挂载。 */
  measured: boolean;
}

export function useSheetTrack(mounted: boolean): SheetTrackGeometry {
  const trackRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState(false);

  if (!mounted && measured) setMeasured(false);

  useLayoutEffect(() => {
    const track = trackRef.current;
    const card = cardRef.current;
    if (!mounted || !track || !card) return;

    const measure = (): void => {
      // 轨道是定位祖先；offsetTop/Height 不受轨道当前 transform 影响。
      track.style.setProperty("--sheet-travel", `${card.offsetHeight}px`);
      track.style.setProperty(
        "--sheet-origin-x",
        `${card.offsetLeft + card.offsetWidth / 2}px`,
      );
      track.style.setProperty(
        "--sheet-origin-y",
        `${card.offsetTop + card.offsetHeight / 2}px`,
      );
    };
    measure();
    setMeasured(true);

    // 内容晚到或键盘避让导致卡片尺寸改变时，进/离场 keyframe 仍跟当前卡片一致。
    // 全程只写同一组变量，不在离场瞬间强制读布局，避免先提交错误的关键帧。
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(card);
    return () => observer.disconnect();
  }, [mounted]);

  return { trackRef, cardRef, measured };
}
