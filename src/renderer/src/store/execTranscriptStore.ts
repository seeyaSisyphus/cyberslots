/**
 * execTranscriptStore — 「子代理执行过程」大窗的开启目标（跨卡片卸载存活的唯一真源）。
 *
 * 为什么需要它：大窗原先挂在卡片内部，而卡片是**回合折叠的子树** —— 子代理一终态，
 * `foldFinishedTurns` 就把整张卡折进 `Worked for` 一行，卡片连同大窗一起被卸载。用户
 * 报障：「我查看时还在执行，subagent 完成后自动把我弹窗关了」—— 关窗的不是关闭按钮，
 * 是折叠把宿主组件删了。
 *
 * 修法：把「正在看哪个子代理」提成单一槽位，由**消息流层**（`MessageList`，正是折叠的
 * 决策者）渲染宿主 `ExecTranscriptModalHost` —— 宿主天然位于折叠之上，卡片只负责
 * 「点一下 → 置目标」，大窗生命周期与卡片彻底解耦。
 *
 * 两个入口共用本槽位（两处 ⤢ 的用户预期完全一致：看过程、看状态、别自己关）：
 *  - `workflow`：Workflow 卡某一行子代理的 ⤢（转录按 `(msgId, agentId)` 读盘，运行中轮询）；
 *  - `task`：TaskCard 卡头的 ⤢（转录随消息帧到达，直接取 `content.progress.transcript`）。
 *
 * 单槽策略（同 confirmStore / webSendGateStore）：同时只看一个子代理的过程，
 * 新目标直接顶替旧目标，不排队。
 */

import { create } from 'zustand';

export interface ExecTranscriptTarget {
  /** 该子代理所属会话（宿主据此判断「这个目标是不是我的」）。 */
  sessionId: string;
  /** 承载卡的消息 id（`msg.id`）——宿主据此从消息流里取实时快照。 */
  msgId: string;
  /** 转录来源：workflow 卡按 agentId 读盘；task 卡取卡内或读盘；swarm 成员从 SwarmRail 按 conversationId 读盘。 */
  kind: 'workflow' | 'task' | 'swarm';
  /** 子代理 id（`workflow_agent` 快照的 agentId）；`kind='task'` 时缺省。 */
  agentId?: string;
  /** 卡上那一行的显示名（大窗标题）。 */
  label: string;
}

interface ExecTranscriptState {
  target: ExecTranscriptTarget | null;
  open(target: ExecTranscriptTarget): void;
  close(): void;
}

export const useExecTranscriptStore = create<ExecTranscriptState>((set) => ({
  target: null,
  open(target) {
    set({ target });
  },
  close() {
    set({ target: null });
  },
}));

/** 命令式入口（卡片里调用，免去每个调用点都引 store 钩子）。 */
export function openExecTranscript(target: ExecTranscriptTarget): void {
  useExecTranscriptStore.getState().open(target);
}
