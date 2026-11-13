/**
 * piTap — 给 pi（stdio JSON-RPC，`createChannel` 接缝）挂运行期 wire 采集。
 *
 * 与脚本录制器的通道包装同形（`scripts/engine-wire-recorder.mjs` 的 pi 分支）：
 *   · 入站：包一层 `onFrame`，先落 `rpc:in` 再转交适配器（适配器拿到的帧不变）；
 *   · 出站：包 `write` / `request`，先落 `rpc:out` 再转发（返回值/异常原样透传）。
 *
 * 生产路径零改动：只有显式开启采集（设置项 `engineWireRuntime` / env `CS_WIRE_RUNTIME=1`）
 * 且该会话有采集器时，SessionManager 才注入这个 `createChannel`。
 */
import type { PiChannel, PiTransportOptions } from '../pi/PiTransport';
import { createPiProcessChannel } from '../pi/PiTransport';
import type { RuntimeWireRecorder } from './recorder';

export type PiChannelFactory = (options: PiTransportOptions) => PiChannel;

export function createPiRuntimeTap(
  recorder: Pick<RuntimeWireRecorder, 'record'>,
  create: PiChannelFactory = createPiProcessChannel,
): (options: PiTransportOptions) => PiChannel {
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
      onFrame: (frame) => {
        recordSafely('in', () => ({ ...frame }));
        options.onFrame(frame);
      },
    });
    const write = channel.write.bind(channel);
    const request = channel.request.bind(channel);
    channel.write = (frame) => {
      recordSafely('out', () => ({ ...frame }));
      write(frame);
    };
    channel.request = (command, opts) => {
      recordSafely('out', () => ({ ...command }));
      return request(command, opts).then(
        (response) => {
          recordSafely('in', () => ({ ...response }));
          return response;
        },
        (error) => {
          recordSafely('in', () => ({
            type: 'response',
            command: command.type,
            success: false,
            error: error instanceof Error ? error.message : String(error),
          }));
          throw error;
        },
      );
    };
    return channel;
  };
}
