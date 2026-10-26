/**
 * LayerScope — 浮层作用域上下文（B+ 方案）。
 *
 * 只回答一件事：当前 React 子树属于哪个 scope（column / window）。
 * DOM 根与 seq 由 layerStore 持有；LayerRoot 负责登记，LayerSurface 负责消费。
 *
 * 刻意不在这里建 parent 树：作用域是“最近祖先 scope”，不是“哪个浮层打开了谁”。
 * 这样嵌套浮层只需要继承 scope root，不会 portal 进 transform/overflow 卡片。
 */

import { createContext, useContext, useSyncExternalStore, type ReactNode } from 'react';

import {
  getRootsSnapshot,
  resolveLayerPlacement,
  subscribeRoots,
  type LayerPlacement,
  type LayerRoots,
  type LayerScope,
} from './layerStore';

const LayerScopeContext = createContext<LayerScope | null>(null);

export function LayerScopeProvider({
  scope,
  children,
}: {
  scope: LayerScope;
  children: ReactNode;
}): JSX.Element {
  return <LayerScopeContext.Provider value={scope}>{children}</LayerScopeContext.Provider>;
}

/** 最近祖先浮层的 scope；没有则为 null（App 根 / 独立渲染）。 */
export function useLayerParentScope(): LayerScope | null {
  return useContext(LayerScopeContext);
}

/** root 登记表的外部 store 订阅；root 晚于 surface 挂载时能触发重算。 */
export function useLayerRoots(): LayerRoots {
  return useSyncExternalStore(subscribeRoots, getRootsSnapshot, getRootsSnapshot);
}

/**
 * 解析当前 surface 的落点。显式 mode 优先，其次父 scope，最后 fallbackScope。
 * 返回 legacy=true 表示目标 scope 还没有 root，调用方走旧 host/inline 路径。
 */
export function useResolvedLayerScope(
  mode: LayerScope,
  fallbackScope?: LayerScope,
): LayerPlacement {
  const parent = useLayerParentScope();
  const roots = useLayerRoots();
  return resolveLayerPlacement(mode, parent, roots, fallbackScope);
}
