/**
 * codec/index — 原生格式 codec 的注册查询点（`codecFor` 是唯一查询点）。
 *
 * 各引擎插件（`src/main/engine/plugins/<id>.plugin.ts`）通过 `nativeCodec` 声明是否具备原生格式 codec：
 * 注册表里没有的引擎 = 没有原生交接能力，一律回落文本种子。
 */

import type { EngineId } from '@shared/types';

import { enginePlugin } from '../plugins';
import type { NativeCodec } from './types';

export * from './types';

/** 该引擎的原生交接 codec；`undefined` = 不支持（调用方回落文本种子）。 */
export function codecFor(engine: EngineId): NativeCodec | undefined {
  return enginePlugin(engine)?.nativeCodec;
}
