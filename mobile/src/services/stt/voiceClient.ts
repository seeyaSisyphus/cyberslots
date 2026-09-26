/**
 * voiceClient.ts — 移动端语音识别客户端的 provider 中立工厂与统一回调契约。
 *
 * 背景：双 provider（腾讯云 ASR / Vertex Gemini Live）的**回调语义与协议完全不同**，
 * 但四个 composer（SessionPage / SideChatOverlay / CronSheet / RaceFireSheet）的语音
 * 状态机（累积定稿、interim 跳字、收尾结算、代际作废）是同一套。本模块把差异收敛在
 * 工厂内，composer 只依赖统一的 VoiceClient 接口与 VoiceClientCallbacks 回调形状。
 *
 * 回调归一化要点：
 *  - `onInterim(text, sliceType?)`：腾讯云带分句类型（0=新分句开始 / 1=分句进行中），
 *    上层据此在「新分句开始但上一分句 final 未到」时把 interim 提升结算防吞句；
 *    Vertex 无此语义（其 interim 是当前话语的全量替换，定稿由 inputTranscription 下发），
 *    故统一归一化为 `1`（分句进行中），不触发提升路径——这符合 Vertex 协议事实，
 *    不是降级。
 *  - `onFinal(text)`：两者都表示「一句定稿」，上层累积逻辑完全一致。
 *  - `onStopped()`：两者都在收尾冲刷窗口结束时触发一次，上层据此结算落框。
 */

import type { PublicSTTSettings, STTProviderType, STTLiveSessionOptions } from '@shared/stt';
import { STTClient, type STTClientCallbacks } from './STTClient';
import { VertexLiveClient, type VertexLiveCallbacks } from './VertexLiveClient';

/** provider 中立的语音客户端回调契约（四个 composer 共用）。 */
export interface VoiceClientCallbacks {
  onReady?: () => void;
  /** interim 跳字；sliceType 见文件头归一化说明（Vertex 恒为 1）。 */
  onInterim?: (text: string, sliceType?: number) => void;
  onFinal?: (text: string) => void;
  onError?: (err: Error) => void;
  onVolume?: (level: number) => void;
  /** 收尾冲刷窗口结束（收到结束标志 / 连接关闭 / 兜底超时）。 */
  onStopped?: () => void;
}

/** provider 中立的语音客户端接口。 */
export interface VoiceClient {
  start(sessionId: string, callbacks: VoiceClientCallbacks, options?: STTLiveSessionOptions): Promise<void>;
  stop(): void;
  abort(): void;
}

/**
 * 从 STT 设置解析出本次识别要用的通用选项（仅 Vertex 消费）。
 *
 * 手机端拿到的是脱敏投影 `PublicSTTSettings`（私钥/密钥永不下发），
 * 但语言码与自定义词汇本就是公开字段，故可直接消费。
 */
export function resolveLiveOptions(stt: PublicSTTSettings | undefined): STTLiveSessionOptions {
  return {
    languageCodes: stt?.languageCodes ?? [],
    customVocabulary: stt?.customVocabulary ?? [],
  };
}

/** 把 Vertex 回调适配为中立回调（补 sliceType=1，见文件头说明）。 */
function adaptVertexCallbacks(cb: VoiceClientCallbacks): VertexLiveCallbacks {
  return {
    onReady: cb.onReady,
    onInterim: (text) => cb.onInterim?.(text, 1),
    onFinal: cb.onFinal,
    onError: cb.onError,
    onVolume: cb.onVolume,
    onStopped: cb.onStopped,
  };
}

/** 把腾讯云回调直接透传（其签名已是中立契约的超集）。 */
function adaptTencentCallbacks(cb: VoiceClientCallbacks): STTClientCallbacks {
  return {
    onReady: cb.onReady,
    onInterim: cb.onInterim,
    onFinal: cb.onFinal,
    onError: cb.onError,
    onVolume: cb.onVolume,
    onStopped: cb.onStopped,
  };
}

/** 内部包装：把两个 provider 的客户端统一到 VoiceClient 接口。 */
class TencentVoiceClient implements VoiceClient {
  private inner = new STTClient();
  async start(sessionId: string, callbacks: VoiceClientCallbacks): Promise<void> {
    // 腾讯云的 provider 配置由桌面签发 URL 时读取，手机端无需传选项
    await this.inner.start(sessionId, adaptTencentCallbacks(callbacks));
  }
  stop(): void {
    this.inner.stop();
  }
  abort(): void {
    this.inner.abort();
  }
}

class VertexVoiceClient implements VoiceClient {
  private inner = new VertexLiveClient();
  async start(
    sessionId: string,
    callbacks: VoiceClientCallbacks,
    options?: STTLiveSessionOptions,
  ): Promise<void> {
    await this.inner.start(sessionId, adaptVertexCallbacks(callbacks), options);
  }
  stop(): void {
    this.inner.stop();
  }
  abort(): void {
    this.inner.abort();
  }
}

/**
 * 按 provider 创建语音客户端。
 *
 * 未知 provider 回退腾讯云（保持既有行为，绝不让语音入口因配置异常而整体不可用）。
 */
export function createVoiceClient(provider: STTProviderType | undefined): VoiceClient {
  if (provider === 'gemini-vertex') return new VertexVoiceClient();
  return new TencentVoiceClient();
}

/**
 * provider 键控的语音客户端持有器。
 *
 * 为什么需要它：composer 里的 client 是懒创建后缓存的（避免每次录音新建），
 * 但**实例与 provider 绑定**——腾讯云 client 走 `stt.getTencentSignedUrl` 直连腾讯云，
 * Vertex client 走 `stt.getVertexToken` 直连 Vertex。用户在设置页切换识别服务后，
 * 若继续复用旧实例，会静默沿用旧服务商（甚至报「腾讯云签名失败」而用户明明配的是 Vertex）。
 *
 * 常驻挂载的 composer（CronSheet / RaceFireSheet 只靠 open 属性控显隐、组件不卸载）
 * 没有重挂载自愈的机会，故必须显式按 provider 作废重建。
 */
export class VoiceClientHolder {
  private client: VoiceClient | null = null;
  private provider: STTProviderType | undefined = undefined;

  /** 取得当前 provider 对应的客户端；provider 变化时作废旧实例并重建。 */
  acquire(provider: STTProviderType | undefined): VoiceClient {
    const normalized = provider === 'gemini-vertex' ? 'gemini-vertex' : 'tencent-asr';
    if (this.client && this.provider === normalized) return this.client;
    if (this.client) {
      // 旧实例可能正在录音：先中止（释放麦克风与连接）再丢弃
      try {
        this.client.abort();
      } catch {
        // 中止失败不影响替换
      }
    }
    this.client = createVoiceClient(normalized);
    this.provider = normalized;
    return this.client;
  }

  /** 供卸载/切会话清理使用。 */
  current(): VoiceClient | null {
    return this.client;
  }

  /** 停止当前会话（收尾冲刷）。无实例时为空操作。 */
  stop(): void {
    this.client?.stop();
  }

  /** 中止当前会话（立即释放麦克风与连接）。无实例时为空操作。 */
  abort(): void {
    this.client?.abort();
  }

  /** 作废当前实例（下次 acquire 必重建）。 */
  release(): void {
    this.client = null;
    this.provider = undefined;
  }
}
