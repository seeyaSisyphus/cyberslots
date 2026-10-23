/**
 * useVoiceInput — 手机端语音输入（STT）状态机单一真源。
 *
 * 背景：同一套状态机曾在四个 composer（SessionPage / SideChatOverlay / RaceFireSheet /
 * CronSheet）里逐行复制（各约 230 行），且只有 SessionPage 带「异常路径下仍有未结算
 * 文本时先落框」的防丢字修复（startVoiceInput 里的
 * `else if (final || interim) completeVoiceFinish()`）；其余三处已经漂移出丢字 Bug
 * （契约 202：公共件提取禁止半迁移）。本 hook 以 SessionPage 的实现为基准收口。
 *
 * 收口的状态机职责：
 *  - 实时转写状态（active / ready / final / interim / volume）与浮层展示文本；
 *  - provider 键控的客户端持有器（VoiceClientHolder）与代际（epoch）作废；
 *  - stop() 后的收尾冲刷窗口（onStopped / 800ms 兜底）与一次性结算；
 *  - 分句提升结算（服务端漏发 final 的兜底）与迟到 final 去重；
 *  - 跨会话归属（录音开始时锁定 owner，结算永远写回归属会话）；
 *  - 会话切换 / 卸载前的同步结算与客户端中止。
 *
 * 各 composer 的差异全部经 options 注入，hook 内不读写任何具体 store 的草稿：
 *  - getBaseText / commitText：正文读写（SessionPage 走 store drafts；SideChat /
 *    RaceFireSheet 走本地 input / prompt；CronSheet 走 taskRef.prompt + onChange）；
 *  - getSelection：录音开始时从当前活跃 textarea 快照光标 / 选区；
 *  - onError：错误提示（各端 toast 通道不同，且启动失败与录音中错误的兜底文案不同）；
 *  - resetOnSessionChange / hapticOnStop：常驻面板的复位时机与停止触觉差异。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { resolveLiveOptions, VoiceClientHolder } from '../services/stt/voiceClient';
import { sentenceDedupeKey, spliceVoiceText, type TextSelection } from '../services/stt/sttInsert';
import { haptics } from '../services/haptics';
import { useRemoteStore } from '../store/remoteStore';

/** 识别错误发生的阶段：启动失败与录音中错误的兜底文案在既有实现里不同。 */
export type VoiceErrorPhase = 'start' | 'live';

export interface UseVoiceInputOptions {
  /** 识别会话 id：录音开始时锁定归属，切会话后结算仍写回该会话。 */
  sessionId: string;
  /**
   * 归属会话当前正文。长驻回调（onStopped / 兜底定时器 / 切会话清理）可能晚于
   * 会话切换触发，必须读**最新**草稿，不得用闭包 / ref 快照。
   */
  getBaseText(ownerSessionId: string): string;
  /** 把结算文本写回归属会话并恢复光标（各 composer 的落点差异全在这里）。 */
  commitText(ownerSessionId: string, next: string, cursor: number): void;
  /** 录音开始时的光标 / 选区快照；返回 null 表示沿用上一次快照（与旧实现一致）。 */
  getSelection(): TextSelection | null;
  /** 识别错误提示。phase 用于选择兜底文案（启动失败 vs 录音中错误）。 */
  onError?(message: string, phase: VoiceErrorPhase): void;
  /**
   * 会话切换时自动结算并复位（默认 true）。常驻挂载的面板（RaceFireSheet /
   * CronSheet，只靠 open 属性控显隐）以自身开合生命周期管理，传 false。
   */
  resetOnSessionChange?: boolean;
  /** stop 时是否补一次轻触觉（RaceFireSheet / CronSheet 保留原行为）。 */
  hapticOnStop?: boolean;
}

export interface VoiceInputApi {
  sttActive: boolean;
  sttReady: boolean;
  sttFinalText: string;
  sttInterim: string;
  sttVolume: number;
  /** 已确认句子 + 正在说的词流式拼接，仅用于浮层展示，不回显到输入框。 */
  sttLiveText: string;
  startVoiceInput(): Promise<void>;
  finishVoiceInput(explicitBase?: string): string;
  stopVoiceInput(): void;
  completeVoiceFinish(explicitBase?: string): string;
  toggleVoiceInput(): void;
  /** 记录用户在输入框中的光标 / 选区（textarea 的 select/click/keyup/focus 事件）。 */
  recordSelection(el: HTMLTextAreaElement | null): void;
  /** 同步结算 + 中止客户端 + 清空状态（关闭面板 / 取消表单 / 会话切换清理）。 */
  resetVoiceInput(): void;
  /** 录音或收尾冲刷在途（发送 / 发令 / 提交前的同步判据）。 */
  isVoiceBusy(): boolean;
}

export function useVoiceInput(options: UseVoiceInputOptions): VoiceInputApi {
  const [sttActive, setSttActive] = useState(false);
  const [sttReady, setSttReady] = useState(false);
  const [sttFinalText, setSttFinalText] = useState('');
  const [sttInterim, setSttInterim] = useState('');
  const [sttVolume, setSttVolume] = useState(0);
  const sttClientRef = useRef<VoiceClientHolder | null>(null);
  const sttEpochRef = useRef(0);
  const sttActiveRef = useRef(false);
  /** 语音书写归属会话：识别文本只属于发起录音的那个会话——切会话后（组件实例复用，
   *  session→session 不重挂）结算仍必须写回该会话草稿，绝不串写到切换后的新会话。 */
  const sttOwnerSessionRef = useRef(options.sessionId);
  /** 收尾冲刷在途：stop() 已发出、等待服务端回冲最后稳态结果（onStopped/兜底超时结算）。 */
  const sttFinishingRef = useRef(false);
  const sttFlushTimerRef = useRef<number | null>(null);
  /** 新分句开始时被提升结算的 interim 文本（服务端漏发 final 的兜底），用于迟到 final 去重。 */
  const sttLastPromotedRef = useRef('');
  const sttFinalTextRef = useRef('');
  const sttInterimRef = useRef('');
  const sttSelectionRef = useRef<TextSelection | null>(null);

  // 每次渲染刷新注入：长驻回调（onStopped / 兜底定时器 / 切会话清理）永远读最新
  // getBaseText / commitText / sessionId，不因闭包过期写错会话或输入框。
  const optionsRef = useRef(options);
  optionsRef.current = options;

  // 转写预览实时文本：已确认的句子与正在说的词流式拼接，展示在浮层中，不回显到输入框
  const sttLiveText = useMemo(() => {
    const parts = [sttFinalText.trim(), sttInterim.trim()].filter(Boolean);
    return parts.join(' ');
  }, [sttFinalText, sttInterim]);

  /** 清空转写文本与浮层状态（不动归属 / 选区）。 */
  const clearVoiceText = useCallback((): void => {
    setSttActive(false);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
  }, []);

  /** 复位瞬时状态（会话切换时用；不结算——结算由旧 effect 的 cleanup 完成）。 */
  const resetTransient = useCallback((): void => {
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    clearVoiceText();
    sttSelectionRef.current = null;
  }, [clearVoiceText]);

  /** 结算语音输入：收集已识别分句与 interim 文本（含收尾冲刷窗口内迟到的稳态结果），
   *  插入至光标所在位置并恢复光标。幂等——文本已清空后重复调用退化为原样返回。 */
  const completeVoiceFinish = useCallback((explicitBase?: string): string => {
    sttEpochRef.current += 1;
    sttActiveRef.current = false;
    sttFinishingRef.current = false;
    if (sttFlushTimerRef.current !== null) {
      clearTimeout(sttFlushTimerRef.current);
      sttFlushTimerRef.current = null;
    }
    // 同步结算路径（发送/重开/切会话/卸载）客户端可能仍在录音：必须停止采集释放麦克风。
    // 冲刷在途时为无害重入（stop 幂等，迟到的 onStopped 已被上方 epoch 封死）。
    sttClientRef.current?.stop();
    const voiceParts = [sttFinalTextRef.current.trim(), sttInterimRef.current.trim()].filter(Boolean);
    const voiceText = voiceParts.join(' ');
    // 结算目标恒为语音归属会话：长驻回调（onStopped/兜底定时器/切会话清理）可能晚于会话
    // 切换触发，必须写回发起录音的会话；base 由注入方读最新草稿，而非闭包/ref 快照。
    const ownerSessionId = sttOwnerSessionRef.current;
    const base = explicitBase !== undefined
      ? explicitBase
      : optionsRef.current.getBaseText(ownerSessionId);
    let next = base;

    if (voiceText) {
      const spliceRes = spliceVoiceText(base, sttSelectionRef.current, voiceText);
      next = spliceRes.text;
      optionsRef.current.commitText(ownerSessionId, next, spliceRes.cursor);
      sttSelectionRef.current = { start: spliceRes.cursor, end: spliceRes.cursor };
    }

    clearVoiceText();
    return next;
  }, [clearVoiceText]);

  const completeVoiceFinishRef = useRef(completeVoiceFinish);
  completeVoiceFinishRef.current = completeVoiceFinish;

  /** 结束语音输入：通知客户端 stop() 并进入最长 ~600ms 的收尾冲刷窗口——期间浮层保持展示，
   *  服务端回冲的最后稳态结果仍计入 refs；窗口结束（onStopped/兜底定时器）或再次点按时由
   *  completeVoiceFinish 一次性结算落框。杜绝旧实现「先封 epoch 再 stop」把句尾冲刷结果
   *  整段丢弃，以及快速重开录音被旧 stop 定时器静默杀死的问题。 */
  const finishVoiceInput = useCallback((explicitBase?: string): string => {
    if (sttFinishingRef.current || !sttActiveRef.current) {
      // 冲刷中再点（或防御性调用）= 立即结算
      return completeVoiceFinish(explicitBase);
    }
    sttActiveRef.current = false;
    sttFinishingRef.current = true;
    sttClientRef.current?.stop();
    // onStopped 可能已同步结算（防御）；仍在冲刷中才挂兜底定时器
    if (sttFinishingRef.current) {
      // 兜底：死会话/异常下 onStopped 不会到达，窗口结束后必须强制结算
      sttFlushTimerRef.current = window.setTimeout(() => {
        sttFlushTimerRef.current = null;
        completeVoiceFinishRef.current();
      }, 800);
    }
    return explicitBase !== undefined
      ? explicitBase
      : optionsRef.current.getBaseText(sttOwnerSessionRef.current);
  }, [completeVoiceFinish]);

  const stopVoiceInput = useCallback((): void => {
    if (optionsRef.current.hapticOnStop) haptics.impact('light');
    finishVoiceInput();
  }, [finishVoiceInput]);

  const startVoiceInput = useCallback(async (): Promise<void> => {
    if (sttActiveRef.current) return;
    if (sttFinishingRef.current) {
      // 上一轮收尾冲刷未完成：先同步结算（上轮文本立即落框）再开新录音，杜绝快速重开丢字
      completeVoiceFinish();
    } else if (sttFinalTextRef.current.trim() || sttInterimRef.current.trim()) {
      // 兜底：异常路径下仍有未结算文本时先落框，绝不让新一轮录音静默抹掉已识别文字
      completeVoiceFinish();
    }
    sttActiveRef.current = true;
    // 语音书写归属锁定为发起会话：中途切会话也不改归属
    sttOwnerSessionRef.current = optionsRef.current.sessionId;
    // 开始录音前主动快照一次当前输入框光标位置
    const selection = optionsRef.current.getSelection();
    if (selection) sttSelectionRef.current = selection;
    // 读 store 最新 settings，而非闭包捕获值：settings 经 RPC 异步 hydrate，
    // 冷启动直进会话页时闭包里的值可能仍是 null（会静默走错 provider）；
    // 且用户在设置页切换 provider 后本回调不会重建。同 completeVoiceFinish 的既有口径。
    const liveStt = useRemoteStore.getState().settings?.stt;
    if (!sttClientRef.current) sttClientRef.current = new VoiceClientHolder();
    const clientInstance = sttClientRef.current.acquire(liveStt?.provider);
    const epoch = ++sttEpochRef.current;
    setSttActive(true);
    setSttReady(false);
    setSttFinalText('');
    setSttInterim('');
    setSttVolume(0);
    sttFinalTextRef.current = '';
    sttInterimRef.current = '';
    sttLastPromotedRef.current = '';
    haptics.impact('light');

    try {
      await clientInstance.start(
        optionsRef.current.sessionId,
        {
          onReady: () => {
            if (epoch !== sttEpochRef.current) return;
            setSttReady(true);
            haptics.selection();
          },
          onInterim: (text: string, sliceType?: number) => {
            if (epoch !== sttEpochRef.current) return;
            // 新分句开始但上一分句的 final 未到达（服务端/网络漏发 slice_type=2）：
            // 先把未结算 interim 提升为 final，防止整句被新分句替换后蒸发
            if (sliceType === 0 && sttInterimRef.current.trim()) {
              const promoted = sttInterimRef.current.trim();
              sttLastPromotedRef.current = promoted;
              const prevFinal = sttFinalTextRef.current.trim();
              const nextFinal = prevFinal ? `${prevFinal} ${promoted}` : promoted;
              sttFinalTextRef.current = nextFinal;
              setSttFinalText(nextFinal);
            }
            // 服务端空文本中间帧（slice_type=1）绝不擦除已识别文本：保留最后一次非空 interim，
            // 直到 final 到达或结算落框，杜绝「识别文字凭空消失」
            if (sliceType !== 0 && !text.trim() && sttInterimRef.current.trim()) return;
            sttInterimRef.current = text;
            setSttInterim(text);
          },
          onFinal: (text: string) => {
            if (epoch !== sttEpochRef.current) return;
            const trimmed = text.trim();
            if (!trimmed) return;
            // 与刚提升结算的分句同句（服务端迟到的 final）：去重防双份
            const promoted = sttLastPromotedRef.current;
            sttLastPromotedRef.current = '';
            if (promoted && sentenceDedupeKey(trimmed) === sentenceDedupeKey(promoted)) {
              // 迟到 final 归属上一分句，当前分句的 interim 必须原样保留
              return;
            }
            // 语音输入期间不回显到输入框，仅累积并展示在语音浮层中
            const prev = sttFinalTextRef.current.trim();
            const next = prev ? `${prev} ${trimmed}` : trimmed;
            sttFinalTextRef.current = next;
            setSttFinalText(next);
            sttInterimRef.current = '';
            setSttInterim('');
            haptics.notification('success');
          },
          onVolume: (vol: number) => {
            if (epoch !== sttEpochRef.current) return;
            setSttVolume(vol);
          },
          onError: (err: Error) => {
            if (epoch !== sttEpochRef.current) return;
            optionsRef.current.onError?.(err.message || '', 'live');
            haptics.notification('error');
            completeVoiceFinish();
          },
          onStopped: () => {
            if (epoch !== sttEpochRef.current) return;
            // 收尾冲刷窗口结束（final=1/连接关闭/600ms 到点）：结算全部识别结果落框
            completeVoiceFinish();
          },
        },
        // 仅 Vertex provider 消费（腾讯云忽略该参数，其配置由桌面签发 URL 时读取）
        resolveLiveOptions(liveStt),
      );
    } catch (err) {
      if (epoch !== sttEpochRef.current) return;
      optionsRef.current.onError?.(err instanceof Error ? err.message : '', 'start');
      haptics.notification('error');
      sttActiveRef.current = false;
      setSttActive(false);
      setSttReady(false);
      setSttFinalText('');
      setSttInterim('');
      setSttVolume(0);
      sttFinalTextRef.current = '';
      sttInterimRef.current = '';
      sttLastPromotedRef.current = '';
    }
  }, [completeVoiceFinish]);

  const toggleVoiceInput = useCallback((): void => {
    if (sttFinishingRef.current) {
      // 收尾冲刷中再点 = 立即结算落框
      completeVoiceFinish();
    } else if (sttActiveRef.current) {
      stopVoiceInput();
    } else {
      void startVoiceInput();
    }
  }, [completeVoiceFinish, startVoiceInput, stopVoiceInput]);

  const recordSelection = useCallback((el: HTMLTextAreaElement | null): void => {
    if (!el) return;
    sttSelectionRef.current = {
      start: el.selectionStart,
      end: el.selectionEnd,
    };
  }, []);

  /** 同步结算 + 中止客户端（关闭面板 / 取消表单 / 会话切换清理共用）。 */
  const resetVoiceInput = useCallback((): void => {
    completeVoiceFinish();
    sttClientRef.current?.abort();
  }, [completeVoiceFinish]);

  const resetVoiceInputRef = useRef(resetVoiceInput);
  resetVoiceInputRef.current = resetVoiceInput;

  const isVoiceBusy = useCallback((): boolean => sttActiveRef.current || sttFinishingRef.current, []);

  const resetOnSessionChange = options.resetOnSessionChange !== false;
  useEffect(() => {
    if (!resetOnSessionChange) return;
    // 切会话/重挂前先把在途识别（含收尾冲刷窗口）同步结算进旧会话草稿，杜绝整段丢弃
    resetTransient();
    return () => {
      resetVoiceInputRef.current();
    };
  }, [options.sessionId, resetOnSessionChange, resetTransient]);

  // 常驻面板（resetOnSessionChange=false）没有会话切换复位，但卸载前仍必须结算。
  useEffect(() => {
    if (resetOnSessionChange) return;
    return () => {
      resetVoiceInputRef.current();
    };
  }, [resetOnSessionChange]);

  return {
    sttActive,
    sttReady,
    sttFinalText,
    sttInterim,
    sttVolume,
    sttLiveText,
    startVoiceInput,
    finishVoiceInput,
    stopVoiceInput,
    completeVoiceFinish,
    toggleVoiceInput,
    recordSelection,
    resetVoiceInput,
    isVoiceBusy,
  };
}
