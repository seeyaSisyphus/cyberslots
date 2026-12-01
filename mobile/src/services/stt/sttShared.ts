/**
 * sttShared — 移动端实时语音转文字客户端共用基座（腾讯云 ASR / Vertex Live）。
 *
 * 收拢双端重复的动态语言取值（避免模块加载期捕获陈旧 locale）、
 * RPC 就绪等待与回调异常隔离逻辑（契约 202）。
 */

import { useI18nStore } from '../../i18n';
import { client } from '../../store/remoteStore';

/** 按当前界面语言实时取双语文案（每次调用读取最新 store 状态）。 */
export function sttL(zh: string, en: string): string {
  return useI18nStore.getState().locale === 'en' ? en : zh;
}

/** 等待与桌面的 RPC 连接就绪（手机回前台/网络切换后可能正在重连，瞬时 call 会被 'not connected' 拒绝）。 */
export async function waitRpcReady(timeoutMs = 8_000): Promise<void> {
  if (client.state === 'ready' && client.isConnected()) return;
  client.ensureForegroundConnection();
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      off();
      reject(
        new Error(
          sttL(
            '与桌面的连接尚未恢复，请稍后再试',
            'Connection to desktop is not restored yet; please retry shortly',
          ),
        ),
      );
    }, timeoutMs);
    const off = client.onState((s) => {
      if (s === 'ready' && client.isConnected()) {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  });
}

/** 安全派发组件回调：上层（触觉/UI/React）异常绝不能破坏协议推进与收尾结算。 */
export function safeDispatch(scope: string, fn: (() => void) | undefined): void {
  try {
    fn?.();
  } catch (err) {
    console.warn(`[${scope}] 组件回调异常（已忽略，协议流程继续）`, err);
  }
}
