/**
 * 桌面端 PlanetOrbit 只是 `@shared-ui/components/PlanetOrbit` 的薄 re-export：
 * 共享实现默认值即桌面端口径（starSizes [2.4,1.9,1.5] / strokeWidth 0.75 /
 * fallbackStarRadius 1.8），端内不再维护第二份实现。
 */
export { PlanetOrbit, PlanetOrbit as default, orbitStarPath } from '@shared-ui/components/PlanetOrbit';

import type { PlanetOrbitProps as SharedPlanetOrbitProps } from '@shared-ui/components/PlanetOrbit';

/**
 * 桌面公开 props 与原端内实现保持一致：`fallbackStarRadius` 是移动适配器
 * 专用字段（桌面默认 1.8 已烘焙进共享实现），不暴露给桌面调用方。
 */
export type PlanetOrbitProps = Omit<SharedPlanetOrbitProps, 'fallbackStarRadius'>;
