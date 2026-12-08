/**
 * StreamFoldContext — 桌面消息流的折叠默认值通道（「详细过程（CLI 风格）」）。
 *
 * 五层折叠（Worked for / 活动窗 / 完成摘要 / 思考块 / 命令卡·编辑卡）此前各自
 * `useState(false)`；现在每层都是「默认值 + 用户覆盖」：`open = userOpen ?? defaults.xxx`，
 * 默认值统一由 `MessageList` 按「会话当前引擎 × 设置 × Ctrl+O 覆盖」解析
 * （真源 `@shared/transcriptFold`），经本 Context 下发给整棵列表。
 *
 * 依赖方向（`test/streamKernel.imports.test.ts` 守门）：本文件只依赖 react 与
 * `@shared`，不 import 任何宿主壳。**子代理转录不给 Provider** —— 缺省值即标准档
 * （契约 670 明确转录侧不跟随主对话策略）。
 */
import { createContext, useContext } from 'react';

import { STANDARD_FOLD_DEFAULTS_DESKTOP, type FoldDefaults } from '@shared/transcriptFold';

export const StreamFoldContext = createContext<FoldDefaults>(STANDARD_FOLD_DEFAULTS_DESKTOP);

/** 读当前消息流的折叠默认值（未注入 Provider 时 = 标准档桌面）。 */
export function useFoldDefaults(): FoldDefaults {
  return useContext(StreamFoldContext);
}

/** 跨视图会话跳转通道（总控台内点击流内文件/变更/链接时先切入完整会话，避免 RightDock 不可见）。 */
export const StreamNavigateContext = createContext<((sessionId: string) => void) | undefined>(undefined);

/** 读跨视图会话跳转回调；ChatView 内未提供（返回 undefined）。 */
export function useStreamNavigateToSession(): ((sessionId: string) => void) | undefined {
  return useContext(StreamNavigateContext);
}
