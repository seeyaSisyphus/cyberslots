/**
 * opencodeTap — 给 opencode（HTTP serve + SSE 事件流）挂运行期 wire 采集。
 *
 * opencode 与其它引擎不同：没有子进程 stdio，事件从 SSE 推送。适配器已有
 * `onSseTap?: (event: {type, data}) => void` 的**只读接缝**（脚本录制器也用同一个），
 * 运行期只需把它接到采集器：
 *   · 方向统一记 `ws:in`（与录制器夹具同形：`{type, data}`）；
 *   · 事件 `type`（如 `message_update`）会被保留（非文本键），`data` 里的
 *     text/content 等正文键由 `RuntimeWireRecorder` 脱敏成 `<text:length=N>`。
 *
 * HTTP 控制面请求（GET/POST）不在此列：录制器同样只录 SSE（`REQUIRED_CHANNELS`
 * 里 opencode 只有 `ws:in`），保持口径一致。
 */
import type { RuntimeWireRecorder } from './recorder';

export interface OpencodeRuntimeTapOptions {
  onSseTap: (event: { type: string; data: Record<string, unknown> }) => void;
}

export function createOpencodeRuntimeTap(
  recorder: Pick<RuntimeWireRecorder, 'record'>,
): OpencodeRuntimeTapOptions {
  return {
    onSseTap: (event) => {
      try {
        recorder.record('ws', 'in', { type: event.type, data: event.data });
      } catch {
        /* 采集故障绝不阻断 SSE 事件消费 */
      }
    },
  };
}
