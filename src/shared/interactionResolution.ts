/**
 * interactionResolution — 交互卡收口来源的**进程内元数据**（零依赖、零 wire 字段）。
 *
 * 为什么需要它：`permission.resolved` 本身只有 requestId / optionId / note，
 * 「裸 resolved」既可能是用户取消、回合收尾、服务端权威结束、对账缺席，也可能是
 * 「返回上一题」的合法导航。G1 的提前取消不变量只能靠来源区分合法收口与真正
 * 静默丢卡；把来源写进事件字段会污染 wire / 持久化 / 投影，所以这里用 WeakMap
 * 挂在**对象身份**上：只在本进程内可读，序列化、跨进程、落盘后自然消失。
 *
 * 使用约束：
 *   · 只在主进程内、事件/帧对象刚构造出来时 `withInteractionResolution`；
 *   · 消费者（台账、日志）只读；找不到来源即 undefined（按「无来源」处理）；
 *   · 绝不把本模块的类型/字段拼进 EngineEvent / CanonicalFrame 定义。
 */

/** 交互收口来源（合法收口的分类；无来源 = 无法解释的裸收口）。 */
export type InteractionResolutionSource =
  | 'answered'
  | 'local-cancel'
  | 'authoritative-ended'
  | 'reconcile-absent'
  | 'navigation';

const SOURCES = new WeakMap<object, InteractionResolutionSource>();

/** 给刚构造的帧/事件对象挂来源；原样返回同一对象（便于链式书写）。 */
export function withInteractionResolution<T extends object>(
  target: T,
  source: InteractionResolutionSource,
): T {
  SOURCES.set(target, source);
  return target;
}

/** 读取对象上的收口来源；非对象/未标记一律 undefined。 */
export function readInteractionResolution(
  target: object | null | undefined,
): InteractionResolutionSource | undefined {
  if (target === null || typeof target !== 'object') return undefined;
  return SOURCES.get(target);
}
