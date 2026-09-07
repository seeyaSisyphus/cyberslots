/**
 * AudioCapture.ts — 移动端 Web Audio 16kHz 16-bit PCM 音频录制与分块采集器。
 *
 * 兼容 iOS Safari 与 Android Chrome PWA。
 * 实时计算音量振幅（RMS）驱动波形，并按 ~100ms 分块输出 16kHz 16-bit PCM (base64)。
 */

export interface AudioCaptureCallbacks {
  onChunk: (base64Pcm: string) => void;
  onVolume?: (level: number) => void; // 0.0 ~ 1.0
  onError?: (err: Error) => void;
}

function arrayBufferToBase64(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const len = bytes.byteLength;
  for (let i = 0; i < len; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

/** 简单的线性插值重采样 (Input Rate -> 16000Hz)。 */
function downsampleTo16k(
  input: Float32Array,
  sourceSampleRate: number,
): Int16Array {
  if (sourceSampleRate === 16000) {
    const result = new Int16Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const s = Math.max(-1, Math.min(1, input[i]));
      result[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return result;
  }

  const ratio = sourceSampleRate / 16000;
  const newLength = Math.round(input.length / ratio);
  const result = new Int16Array(newLength);

  for (let i = 0; i < newLength; i++) {
    const origIndex = i * ratio;
    const indexLow = Math.floor(origIndex);
    const indexHigh = Math.min(indexLow + 1, input.length - 1);
    const weight = origIndex - indexLow;

    const val = input[indexLow] * (1 - weight) + input[indexHigh] * weight;
    const s = Math.max(-1, Math.min(1, val));
    result[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
  }

  return result;
}

export class AudioCapture {
  private audioCtx: AudioContext | null = null;
  private stream: MediaStream | null = null;
  private processor: ScriptProcessorNode | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private antiAliasFilter: BiquadFilterNode | null = null;
  private silentGain: GainNode | null = null;
  private callbacks: AudioCaptureCallbacks | null = null;
  private isRecording = false;

  private pendingSamples: number[] = [];
  private readonly TARGET_CHUNK_SAMPLES = 1600; // 16kHz 下 100ms = 1600 采样点
  async start(callbacks: AudioCaptureCallbacks): Promise<void> {
    if (this.isRecording) this.stop();
    this.callbacks = callbacks;

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: 1,
          sampleRate: 16000,
          sampleSize: 16,
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
        },
      });
      this.stream = stream;

      const AudioCtxClass =
        window.AudioContext ??
        ('webkitAudioContext' in window ? (window.webkitAudioContext as typeof AudioContext) : AudioContext);
      let audioCtx: AudioContext;
      try {
        // 优先请求原生 16000Hz 硬件采样，免除任何软件降采样失真
        audioCtx = new AudioCtxClass({ sampleRate: 16000 });
      } catch {
        audioCtx = new AudioCtxClass();
      }
      this.audioCtx = audioCtx;

      // 某些浏览器锁定时需要 resume
      if (audioCtx.state === 'suspended') {
        await audioCtx.resume();
      }

      const source = audioCtx.createMediaStreamSource(stream);
      this.source = source;

      // 缓冲区大小 4096，单声道输入输出
      const processor = audioCtx.createScriptProcessor(4096, 1, 1);
      this.processor = processor;

      processor.onaudioprocess = (e) => {
        if (!this.isRecording) return;
        const inputData = e.inputBuffer.getChannelData(0);

        // 1. 计算音量电平 (RMS)
        let sum = 0;
        for (let i = 0; i < inputData.length; i++) {
          sum += inputData[i] * inputData[i];
        }
        const rms = Math.sqrt(sum / inputData.length);
        const volumeLevel = Math.min(1, rms * 4.5);
        if (callbacks.onVolume) {
          callbacks.onVolume(volumeLevel);
        }

        // 2. 降采样并转成 16-bit PCM
        const pcm16 = downsampleTo16k(inputData, audioCtx.sampleRate);
        for (let i = 0; i < pcm16.length; i++) {
          this.pendingSamples.push(pcm16[i]);
        }

        // 3. 按照 ~100ms (1600 samples = 3200 bytes) 吐出分片
        while (this.pendingSamples.length >= this.TARGET_CHUNK_SAMPLES) {
          const chunkSamples = this.pendingSamples.splice(0, this.TARGET_CHUNK_SAMPLES);
          const int16Array = new Int16Array(chunkSamples);
          const base64 = arrayBufferToBase64(int16Array.buffer);
          callbacks.onChunk(base64);
        }
      };

      // 处理器需要接到 destination 才会持续触发 onaudioprocess；
      // 串一个 0 增益节点，既保证回调，又不把麦克风声音从扬声器放出来。
      const silentGain = audioCtx.createGain();
      silentGain.gain.value = 0;
      this.silentGain = silentGain;

      // 若硬件/环境无法以原生 16kHz 运行（例如 iOS Safari 强制 44.1k/48k），
      // 在软件插值前串联抗混叠低通滤波器（Anti-Aliasing Filter），
      // 滤除高于 7.5kHz 的高频泛音折叠杂音，保护人声辅音清脆可辨。
      let lastNode: AudioNode = source;
      if (audioCtx.sampleRate !== 16000) {
        const filter = audioCtx.createBiquadFilter();
        filter.type = 'lowpass';
        filter.frequency.value = 7500;
        filter.Q.value = 0.707;
        source.connect(filter);
        lastNode = filter;
        this.antiAliasFilter = filter;
      }

      lastNode.connect(processor);
      processor.connect(silentGain);
      silentGain.connect(audioCtx.destination);
      this.isRecording = true;
    } catch (err) {
      this.stop();
      if (callbacks.onError) {
        callbacks.onError(err as Error);
      } else {
        throw err;
      }
    }
  }

  stop(): void {
    this.isRecording = false;

    // 冲刷末尾残余样本（避免丢失句尾字词）
    if (this.pendingSamples.length > 0 && this.callbacks?.onChunk) {
      try {
        const int16Array = new Int16Array(this.pendingSamples);
        const base64 = arrayBufferToBase64(int16Array.buffer);
        this.callbacks.onChunk(base64);
      } catch (err) {
        console.warn('[stt] 冲刷尾部音频分片失败', err);
      }
      this.pendingSamples = [];
    }
    this.callbacks = null;

    if (this.processor) {
      try {
        this.processor.disconnect();
      } catch {}
      this.processor = null;
    }

    if (this.antiAliasFilter) {
      try {
        this.antiAliasFilter.disconnect();
      } catch {}
      this.antiAliasFilter = null;
    }

    if (this.source) {
      try {
        this.source.disconnect();
      } catch {}
      this.source = null;
    }

    if (this.silentGain) {
      try {
        this.silentGain.disconnect();
      } catch {}
      this.silentGain = null;
    }

    if (this.stream) {
      for (const track of this.stream.getTracks()) {
        try {
          track.stop();
        } catch {}
      }
      this.stream = null;
    }

    if (this.audioCtx) {
      try {
        void this.audioCtx.close();
      } catch {}
      this.audioCtx = null;
    }
  }
}
