/**
 * 移动端 PlanetOrbit — `@shared-ui/components/PlanetOrbit` 的 memo 适配器。
 *
 * 几何计算、DOM 结构与动画类名全部复用共享实现（唯一真源），本文件只覆盖三处
 * 跨端视觉分叉：starSizes [2.8, 2.2, 1.8] / strokeWidth 0.8 / fallbackStarRadius 2.0。
 * public props 不新增字段：strokeWidth / fallbackStarRadius 属于适配器内部口径，
 * 从公开类型中 Omit，调用方仍只能传桌面端既有的那些 props。
 */

import { memo } from 'react';

import {
  PlanetOrbit as SharedPlanetOrbit,
  orbitStarPath,
  type PlanetOrbitProps as SharedPlanetOrbitProps,
} from '@shared-ui/components/PlanetOrbit';

export { orbitStarPath };

export type PlanetOrbitProps = Omit<SharedPlanetOrbitProps, 'strokeWidth' | 'fallbackStarRadius'>;

export const PlanetOrbit = memo(function PlanetOrbit({
  starSizes = [2.8, 2.2, 1.8],
  ...rest
}: PlanetOrbitProps): JSX.Element {
  return (
    <SharedPlanetOrbit
      {...rest}
      starSizes={starSizes}
      strokeWidth={0.8}
      fallbackStarRadius={2.0}
    />
  );
});

export default PlanetOrbit;
