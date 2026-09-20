/**
 * subagentTranscript — 子代理过程流 → 对话消息流的纯函数转换（双端唯一真源）。
 *
 * 背景：子代理（task 工具）在卡里原本只有一行进度 + 一串摘要事件，看不到它
 * 自己干了什么。各引擎其实都把子代理的完整过程流（思考/正文/工具入参/工具
 * 结果）发给了我们，只是被压成了一行 —— 这里把 SubagentTranscriptEntry[]
 * 还原成 UnifiedMessage / RemoteMessage 共有的最小形状，交给既有的
 * `@shared/turnFold`（buildStream / foldFinishedTurns）走主对话同一条渲染管线。
 *
 * 两条关键约定：
 *  ① **整段子代理运行 = 一个 turn**。折叠粒度对齐主对话（一回合一行
 *     `Worked for`）：子代理进行中不封 turn_end（保持展开、实时可见），
 *     终态时封口，整段过程折成一行可展开摘要。逐 step 切段会折出 N 行
 *     `Worked for` 噪声，故不采用。
 *  ② tool_call 与 tool_result 通过 toolCallId **配对成同一张工具卡**（就地
 *     回填输出并落终态），与主对话工具卡的刷新同形；配不上时单独成卡，
 *     绝不静默丢内容。
 *
 * `seq` 不参与分组，只作**条目身份**：chatStore.mergeSubagentTranscript 以它为
 * 键合并增量（同 seq 复用 = 同一条目在累加/更新），避免适配层每次重发整段转录。
 *
 * 本文件只依赖 shared 内部纯逻辑（守门脚本 R2 强制），不触 react / DOM / node。
 */

import type { SubagentTranscriptEntry } from './types';

/** 转录还原出的最小消息形状 —— UnifiedMessage / RemoteMessage 的共有子集。
 *  刻意不引入二者任一类型：shared 不允许反向依赖端内消息类型，而两端消息
 *  形状也并非逐字段同构（远端多了 imageCount 等投影字段）。 */
export interface TranscriptMessage {
  id: string;
  turnId: number;
  kind: 'text' | 'thinking' | 'tool_call' | 'turn_end';
  text?: string;
  streaming?: boolean;
  createdAt: number;
  /** kind='tool_call'。 */
  toolCallId?: string;
  title?: string;
  toolName?: string;
  toolKind?: string;
  status?: string;
  content?: { text?: string };
}

/** 工具卡标题显示上限（对象位，超长入参不进标题）。 */
const TITLE_MAX = 80;

/**
 * text/think 条目的正文上限（字符）。条目按 delta 累积、**每次变化重发全文**，
 * 无上限时一条长正文（30KB 级）会把 IPC 与消息落盘一起吹成 O(n²) 放大；8KB
 * 足够还原阅读，且与工具入参/输出同走 truncateMiddle 口径（头 + … + 尾）。
 */
export const SUBAGENT_TRANSCRIPT_TEXT_MAX = 8 * 1024;

/**
 * 工具**入参** / **输出**的转录条目上限（字符）。
 *
 * 2026-09-21 收敛：这两个数此前在 claude / codex / KAP / opencode 四家各写一遍
 * （`SUBAGENT_TRANSCRIPT_ARG_MAX` / `_OUTPUT_MAX`），而**四家的值完全相同** ——
 * 也就是说共享件里那句「口径互不相同，故留给各适配器自己定」是**与代码不符**的
 * （值一样、截断函数同为 `truncateMiddle`，差别只在传进去的正文是什么）。
 * 同值同口径就该只有一份：改一处漏三处的风险不值得留。
 *
 * 与远端投影的下行节流上限（`settingsProjection.ts` 的 4096/1024/4096）**不是一套**：
 * 那是「手机端 WS 下发」的降级刀口，比源上限更紧，属刻意的第二套口径。
 */
export const SUBAGENT_TRANSCRIPT_ARG_MAX = 2000;
export const SUBAGENT_TRANSCRIPT_OUTPUT_MAX = 4000;

/**
 * 超长文本按「头 + … + 尾」截断：工具入参看头部最有用、工具输出结论在尾部，
 * 两头都留比单纯尾截更符合阅读预期（适配层落盘与远端投影共用同一口径）。
 */
export function truncateMiddle(text: string, max: number): string {
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.6);
  const tail = max - head;
  return `${text.slice(0, head)}…${text.slice(text.length - tail)}`;
}

/**
 * 子代理「任务书」截断上限（字符）。任务书 = 引擎线网上的**真实派发入参**
 * （Claude Task/Agent 的 input.prompt、omp 单发 task 与 fanout 各槽位的 task、
 * opencode / Kimi ACP 的 input.prompt、KAP 的 agent_call display.prompt）。
 * 上限取 64KB：任务书由**派发方**（模型/技能模板）拼装，长度不受本应用控制 ——
 * 实测竞赛类流程的定稿任务书把「用户原话 + 两份选手方案」整段带上，单条逼近 10KB，
 * 旧的 8KB 上限会把它拦腰截断、并在手机上打出「派发任务内容已截断」。放宽到 64KB
 * 后真实用例不再触发截断（截断仍是防御性兜底：> 64KB 的病态内容不吹爆 IPC 与落盘）。
 * 展示层不截断（限高滚动由用户自己翻），落盘保留同一上限。
 */
export const TASK_PROMPT_MAX = 65536;

/** `captureTaskPrompt` 的产出 —— ToolCallContent 的 taskPrompt 子集。 */
export interface CapturedTaskPrompt {
  /** 任务书正文（已 trim；超长已按 truncateMiddle 截断）。 */
  taskPrompt: string;
  /** 是否发生截断。**显式布尔恒与任务书一起产出** —— 消费端据此提示「已截断」，
   *  不必靠正文里的省略号反推。 */
  taskPromptTruncated: boolean;
}

/**
 * 子代理派发入参 → 任务书字段（全引擎 + 双端唯一真源）。
 *
 * 只认**字面字符串**且 trim 后非空：
 *  - 非字符串（引擎把 prompt 发成结构化对象 / 数组）一律不产出字段 —— 绝不
 *    `String(value)` 把 `[object Object]` 当任务书；
 *  - 空串 / 纯空白同样不产出 —— 卡片展开区宁可缺字段，也不要空一块。
 * 超长按 `truncateMiddle` 截到 `TASK_PROMPT_MAX`（头 + … + 尾）并显式置
 * `taskPromptTruncated: true`。
 *
 * 调用点只落在**该引擎真的看得到这段派发文本**的地方；绝不从父卡向 swarm
 * 成员卡复制（见 KimiKapAdapter `onSubagentLifecycle` 的 adopt 注释）。
 */
export function captureTaskPrompt(value: unknown): CapturedTaskPrompt | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (!text) return undefined;
  if (text.length <= TASK_PROMPT_MAX) return { taskPrompt: text, taskPromptTruncated: false };
  return { taskPrompt: truncateMiddle(text, TASK_PROMPT_MAX), taskPromptTruncated: true };
}

/**
 * 尾沿节流器：窗口内多次 schedule 合并成一次 onFlush，且**尾条必发**（定时器
 * 补齐）—— 子代理过程流按 delta 到达，逐条直发等于把「每次变化重发全文」
 * 的 O(n²) 放大原样搬到 IPC。结构事件（工具开条目 / 结果回填 / 终态）走
 * flush() 立即出，保证卡片结构实时；纯正文续写走 schedule() 合并。
 *
 * 每个子代理卡一个实例；卡片终态或 dispose 时必须 cancel()，否则闭包会把
 * 已收卡的陈旧状态再发一次。
 */
export interface TailCoalescer {
  schedule(): void;
  flush(): void;
  cancel(): void;
}

export function createTailCoalescer(windowMs: number, onFlush: () => void): TailCoalescer {
  let last = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const run = (): void => {
    if (timer) {
      clearTimeout(timer);
      timer = undefined;
    }
    last = Date.now();
    onFlush();
  };
  return {
    schedule(): void {
      const elapsed = Date.now() - last;
      if (elapsed >= windowMs) {
        run();
        return;
      }
      if (!timer) timer = setTimeout(run, windowMs - elapsed);
    },
    flush(): void {
      run();
    },
    cancel(): void {
      if (timer) {
        clearTimeout(timer);
        timer = undefined;
      }
    },
  };
}

/** 工具卡标题：取首行截断；无文本时回落工具名。 */
function titleOf(entry: SubagentTranscriptEntry): string {
  const raw = (entry.text ?? '').trim();
  if (!raw) return 'tool';
  const oneLine = raw.split(/\r?\n/, 1)[0]!.trim();
  return oneLine.length > TITLE_MAX ? `${oneLine.slice(0, TITLE_MAX)}…` : oneLine;
}

/**
 * 把子代理转录还原成对话消息流。
 *
 * @param entries 适配层下发的转录条目（**已按 seq 合并**的完整列表，见
 *                chatStore.mergeSubagentTranscript —— 这里不做合并与去重）。
 * @param opts.closed 子代理是否已终态（卡 completed/failed/canceled）。
 *                true 才封 turn_end 让整段折成 `Worked for`；进行中不封 ——
 *                否则实时过程流一出现就被折叠看不见（同 foldFinishedTurns
 *                「进行中回合永不折叠」契约）。
 * @returns 可直接喂 `buildStream` / `foldFinishedTurns` 的消息数组（时序升序）。
 */
export function buildTranscriptMessages(
  entries: readonly SubagentTranscriptEntry[],
  opts?: { closed?: boolean },
): TranscriptMessage[] {
  const out: TranscriptMessage[] = [];
  /** toolCallId → 已建工具卡在 out 中的下标（tool_result 就地回填，不另开卡）。 */
  const toolAt = new Map<string, number>();
  /** 相邻同类 text/think 的累积（引擎按 delta 下发，逐条建卡会碎成一地）。 */
  let openKind: 'text' | 'think' | undefined;
  let openAt = -1;

  for (let i = 0; i < entries.length; i++) {
    const e = entries[i]!;
    switch (e.kind) {
      case 'text':
      case 'think': {
        const kind = e.kind === 'think' ? 'thinking' : 'text';
        // 同 kind 且紧邻 → 续写同一条气泡（跨 kind / 跨工具调用即开新段）。
        if (openKind === e.kind && openAt === out.length - 1) {
          out[openAt]!.text = (out[openAt]!.text ?? '') + (e.text ?? '');
          continue;
        }
        out.push({
          id: `st-${e.seq}-${i}`,
          turnId: 0,
          kind,
          text: e.text ?? '',
          createdAt: e.ts,
        });
        openKind = e.kind;
        openAt = out.length - 1;
        continue;
      }
      case 'tool_call': {
        const id = `st-${e.seq}-${i}`;
        if (e.toolCallId) toolAt.set(e.toolCallId, out.length);
        out.push({
          id,
          turnId: 0,
          kind: 'tool_call',
          toolCallId: e.toolCallId ?? id,
          title: titleOf(e),
          toolName: e.text,
          toolKind: e.toolKind ?? 'other',
          // 自足工具条目（引擎把结果写回同一条目）：output 即终态。分离式
          // （kimi/claude 另发 tool_result）由下方配对分支回填。
          status: e.ok === false ? 'failed' : e.output != null ? 'completed' : 'in_progress',
          content: { text: e.output ?? e.input },
          createdAt: e.ts,
        });
        // 工具卡打断正文气泡的续写（后续 text 要另起一条）。
        openKind = undefined;
        openAt = -1;
        continue;
      }
      case 'tool_result': {
        const at = e.toolCallId == null ? undefined : toolAt.get(e.toolCallId);
        const text = e.output ?? '';
        if (at != null) {
          const card = out[at]!;
          out[at] = {
            ...card,
            status: e.ok === false ? 'failed' : 'completed',
            // 入参若缺失（引擎只回结果）则由结果兜底，保证展开区有内容可看。
            content: { text: text || card.content?.text },
          };
        } else {
          // 配对失败（引擎未回 id / 乱序）→ 单独成卡，不丢内容。
          out.push({
            id: `st-${e.seq}-${i}`,
            turnId: 0,
            kind: 'tool_call',
            toolCallId: e.toolCallId ?? `st-${e.seq}-${i}`,
            title: 'tool',
            toolKind: 'other',
            status: e.ok === false ? 'failed' : 'completed',
            content: text ? { text } : undefined,
            createdAt: e.ts,
          });
          openKind = undefined;
          openAt = -1;
        }
        openKind = undefined;
        openAt = -1;
        continue;
      }
    }
  }

  if (opts?.closed && out.length > 0) {
    out.push({ id: 'st-end', turnId: 0, kind: 'turn_end', createdAt: entries[entries.length - 1]!.ts });
  }
  return out;
}
