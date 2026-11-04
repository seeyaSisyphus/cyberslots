/**
 * useAppAirspaceViewReasons — App 级视图类 airspace 登记（airspace 统一契约）。
 *
 * 赛马主视图的开关状态只存在于 store 里，无法在视图组件内部登记：
 * - `activeRaceId`：赛马主视图。它渲染时 ChatView 已卸载，dock 也不在，但把
 *   reason 登记在 App 级可以保证「赛马视图 + 其他浮层」叠加时引用计数仍正确，
 *   且未来若主区布局变化无需回改。
 *
 * 在 App.tsx 顶层无条件调用一次。view 类 reason 不渲染「网页已隐藏」提示。
 */

import { useRaceStore } from '../store/raceStore';
import { useAirspaceLayer } from '../store/airspaceStore';

export function useAppAirspaceViewReasons(): void {
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  useAirspaceLayer(!!activeRaceId, 'view', 'view.race');
}
