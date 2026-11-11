/**
 * ompTap — 把 `RuntimeWireRecorder` 接到 omp 的传输接缝上（默认关，零行为变化）。
 *
 * omp 的 `createTransport` 是适配器构造期注入缝：生产不传时走真实 `OmpTransport`。
 * 采集开启时由 SessionManager 传入本文件的工厂，产出的仍是同一种 `OmpTransport`
 * 实例（只在前/后各加一次脱敏记账），协议、时序、错误语义都不改。
 *
 * 方向约定与脚本录制器一致：`out` = 适配器→引擎（send/request），`in` = 引擎→适配器（onFrame）。
 */
import type { OmpFrame, OmpTransport, OmpTransportOptions } from '../omp/rpcTransport';
import type { RuntimeWireRecorder } from './recorder';

/** 只暴露本接缝真正用到的方法，避免测试被迫构造完整 OmpTransport。 */
export interface OmpTransportTapTarget {
  send(frame: OmpFrame): void;
  request(command: OmpFrame, opts?: { timeoutMs?: number | null }): Promise<OmpFrame>;
}

/**
 * 就地给传输实例挂上记账（返回**同一实例**，调用方无需改其它代码）。
 *
 * 只包 `send` / `request`：这两个是适配器把帧交给引擎的唯一出口。
 * 记账失败绝不影响链路（recorder 自身不抛错；这里再兜一层 try 以防未来改坏）。
 */
export function tapOmpTransportForRecording<T extends OmpTransportTapTarget>(
  transport: T,
  recorder: RuntimeWireRecorder,
): T {
  const originalSend = transport.send.bind(transport);
  const originalRequest = transport.request.bind(transport);
  transport.send = (frame: OmpFrame): void => {
    try {
      recorder.record('rpc', 'out', frame);
    } catch {
      /* 采集是旁路：失败不许影响真实发送 */
    }
    originalSend(frame);
  };
  transport.request = (command: OmpFrame, opts?: { timeoutMs?: number | null }): Promise<OmpFrame> => {
    try {
      recorder.record('rpc', 'out', command);
    } catch {
      /* 同上 */
    }
    return originalRequest(command, opts);
  };
  return transport;
}

/**
 * `createTransport` 工厂：包装真实传输构造函数。
 *
 * 入站帧的 tap 点只能是构造期 `options.onFrame`（适配器在 `start()` 前注册），
 * 所以必须在传给真实构造器之前替换掉它 —— 这样启动期帧（ready 之后的首批事件）也不丢。
 */
export function createRuntimeRecordingOmpTransport(
  Base: new (options: OmpTransportOptions) => OmpTransport,
  recorder: RuntimeWireRecorder,
): (options: OmpTransportOptions) => OmpTransport {
  return (options: OmpTransportOptions): OmpTransport => {
    const transport = new Base({
      ...options,
      onFrame: (frame: OmpFrame): void => {
        try {
          recorder.record('rpc', 'in', frame);
        } catch {
          /* 采集是旁路 */
        }
        options.onFrame(frame);
      },
    });
    return tapOmpTransportForRecording(transport, recorder);
  };
}
