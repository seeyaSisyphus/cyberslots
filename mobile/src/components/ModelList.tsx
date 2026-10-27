// 手机端 ModelList — `@shared-ui/components/ModelList` 的薄 re-export（唯一实现）。
//
// 2026-10-27 收口：分组 / 短名 / 当前值标记 / 行尾 meta / 空态 / 键盘 ARIA 全部下沉
// `src/shared-ui/components/ModelList.tsx`，与桌面端逐字同构（契约 455）。本文件只
// 保留公开导出面，调用方 import 路径不变。
export { ModelList } from '@shared-ui/components/ModelList';
export type { ModelListProps } from '@shared-ui/components/ModelList';
