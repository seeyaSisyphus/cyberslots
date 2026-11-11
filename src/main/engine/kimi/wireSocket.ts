/**
 * KAP WS 采集/适配器实际用到的**最小** ws 面（node `ws` 的 `on/send/close`）。
 *
 * 为什么单列：采集接缝 `createWebSocket` 的定义若写成 `typeof WebSocket`，测试替身
 * 就必须实现整个 `ws.WebSocket` 类（几十个成员 + 静态常量），实际只能靠
 * `as never` 私有旁路硬塞 —— 而 `on` 本来就不是 DOM `WebSocket` 的成员，
 * 那个类型从一开始就比真实契约更宽。这里按真实用法收窄，替身与生产实现都能
 * 结构适配（`ws.WebSocket` 天然满足）。
 */
import type { KapSubscriptionSocket } from './kapCommon';

export interface KimiWireSocket extends KapSubscriptionSocket {
  /** 事件订阅：适配器与采集接缝只用 open / message / error / close 四类。
   *  监听器签名随事件而异（open/close 无参、message 带 RawData、error 带 Error），
   *  这里按结构面收成宽松 rest，避免替身为了「精确」而实现整套重载。 */
  on(event: string, listener: (...args: any[]) => void): unknown;
}

/** 注入用的 WS 构造器最小面（默认实现是 `ws` 的 `WebSocket`）。 */
export type KimiWireSocketCtor = new (url: string, protocols: string[]) => KimiWireSocket;

/** 注入用的 WS 工厂（适配器/采集接缝实际消费的形态）。 */
export type KimiWireSocketFactory = (url: string, protocols: string[]) => KimiWireSocket;
