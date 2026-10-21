/**
 * useAppAirspaceViewReasons — App 级视图类 airspace 登记（airspace 统一契约）。
 *
 * 有两个视图的开关状态只存在于 store / 冻结组件里，无法在视图组件内部登记：
 * - `agySwitchFor`：Antigravity 账号切换弹窗（引擎冻结期，禁止改其组件文件）；
 * - `activeRaceId`：赛马主视图。它渲染时 ChatView 已卸载，dock 也不在，但把
 *   reason 登记在 App 级可以保证「赛马视图 + 其他浮层」叠加时引用计数仍正确，
 *   且未来若主区布局变化无需回改。
 *
 * 在 App.tsx 顶层无条件调用一次。view 类 reason 不渲染「网页已隐藏」提示。
 */

import { useChatStore } from '../store/chatStore';
import { useRaceStore } from '../store/raceStore';
import { useAirspaceLayer } from '../store/airspaceStore';

export function useAppAirspaceViewReasons(): void {
  const agySwitchFor = useChatStore((s) => s.agySwitchFor);
  const activeRaceId = useRaceStore((s) => s.activeRaceId);
  useAirspaceLayer(!!agySwitchFor, 'view', 'view.agySwitch');
  useAirspaceLayer(!!activeRaceId, 'view', 'view.race');
}
