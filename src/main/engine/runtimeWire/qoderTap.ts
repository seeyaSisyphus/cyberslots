/**
 * qoderTap — 给 qoder（`qodercli --acp` 的 stdio JSON-RPC，`createChannel` 接缝）
 * 挂运行期 wire 采集。与录制器的 qoder 包装同形：
 *   · 入站：包 `onMessage`（通知/请求），落 `rpc:in`；
 *   · 出站：`request` / `notify` / `respond` / `respondError` 落 `rpc:out`；
 *   · ACP 的回执**不走 onMessage**（transport 内部 `take(id)` 直接 resolve），
 *     所以在 `request` 边界上补记一条 `{method, result}` —— 这是适配器**真实收到**的值。
 *
 * 生产路径零改动：只有显式开启采集且该会话有采集器时，SessionManager 才注入。
 */
import type { QoderChannel, QoderTransportOptions } from '../qoder/QoderTransport';
import { createQoderProcessChannel } from '../qoder/QoderTransport';
import type { RuntimeWireRecorder } from './recorder';

export type QoderChannelFactory = (options: QoderTransportOptions) => QoderChannel;

export function createQoderRuntimeTap(
  recorder: Pick<RuntimeWireRecorder, 'record'>,
  create: QoderChannelFactory = createQoderProcessChannel,
): (options: QoderTransportOptions) => QoderChannel {
  return (options) => {
    const recordSafely = (direction: 'in' | 'out', makePayload: () => Record<string, unknown>): void => {
      try {
        recorder.record('rpc', direction, makePayload());
      } catch {
        /* 采集故障绝不阻断引擎主链 */
      }
    };
    const channel = create({
      ...options,
      onMessage: (message) => {
        recordSafely('in', () => ({ ...message }));
        options.onMessage(message);
      },
    });
    const request = channel.request.bind(channel);
    const notify = channel.notify.bind(channel);
    const respond = channel.respond.bind(channel);
    const respondError = channel.respondError.bind(channel);
    channel.request = (method, params, opts) => {
      recordSafely('out', () => ({ method, params }));
      return request(method, params, opts).then(
        (result) => {
          recordSafely('in', () => ({ method, result }));
          return result;
        },
        (error) => {
          recordSafely('in', () => ({
            method,
            error: { code: (error as { code?: unknown })?.code, message: (error as Error)?.message ?? String(error) },
          }));
          throw error;
        },
      );
    };
    channel.notify = (method, params) => {
      recordSafely('out', () => ({ method, params }));
      return notify(method, params);
    };
    channel.respond = (id, result) => {
      recordSafely('out', () => ({ id, result }));
      return respond(id, result);
    };
    channel.respondError = (id, code, message) => {
      recordSafely('out', () => ({ id, error: { code, message } }));
      return respondError(id, code, message);
    };
    return channel;
  };
}
