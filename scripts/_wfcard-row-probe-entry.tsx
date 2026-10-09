/**
 * 一次性探针（用完即删）：真实渲染手机端 WorkflowCard 与子代理 TaskCard，按像素量几何。
 *
 * 为什么必须实测：jsdom 无排版引擎，`getBoundingClientRect` 恒为零 —— 「⤢ 是否与标题行
 * 水平对齐」「次行是否贯穿到行右缘」「标题是否钻到图标底下」都只能在 Electron 离屏里量。
 *
 * 覆盖两组判据：
 *   ① 契约 375（2026-10-07）：子代理行左缘零缩进 —— 图标槽与阶段行箭头槽同列（残差 0.0px）、
 *      行尾不挂展开箭头。
 *   ② 契约 381（2026-10-08）：⤢ 上提至标题行 —— ⤢ 图标中心与标题行中心同轴、⤢ 纵向不侵占
 *      次行、次行右缘贯穿到行右缘、标题右缘不越过 ⤢ 热区左缘。
 *
 * 「能红」自检由探针在**活 DOM** 上复刻修复前标记（导轨缩进 + 行内 px-2 + 行尾 chevR；
 * ⤢ 改回 `alignSelf: stretch` 的弹性子项），再复测 —— 判据必须转红（契约 203）。
 */
import { createRoot } from 'react-dom/client';

import { ToolStandalone } from '../mobile/src/components/TurnParts';

/** 一个阶段、若干子代理：标题/元数据够长，好让「腾出空间」在像素上可见。 */
const wfMsg = {
  kind: 'tool_call',
  id: 'm-wf-probe',
  turnId: 1,
  title: 'deep-research',
  toolKind: 'workflow',
  toolName: 'Workflow',
  status: 'in_progress',
  createdAt: 1,
  workflow: {
    name: 'deep-research',
    status: 'in_progress',
    phases: [
      {
        title: 'Scope 阶段',
        agents: [
          {
            id: 'a1',
            label: 'agent-标签标记-长任务名用于量可用宽度',
            state: 'running',
            model: 'MiniMax-M3',
            tokens: 1200,
            lastToolSummary: 'WebSearch 3 次调用',
            promptPreview: 'PROMPT_PREVIEW_TEXT',
            resultPreview: 'RESULT_PREVIEW_TEXT',
          },
        ],
      },
    ],
    agentsTotal: 1,
    agentsDone: 0,
    usage: { totalTokens: 1200, toolUses: 3, durationMs: 8000 },
  },
} as never;

/** 子代理 TaskCard：卡头两行（标题行 + 徽标行）+ 右端 ⤢ —— 与 Workflow 行同款判据。 */
const taskMsg = {
  kind: 'tool_call',
  id: 'm-task-probe',
  turnId: 1,
  title: '子代理任务标题标记-长标题用于量可用宽度',
  toolKind: 'task',
  toolName: 'Task',
  status: 'in_progress',
  createdAt: 1,
  task: {
    subagent: { agentType: 'impl-reviewer', model: 'k3-256k-长模型名' },
    taskPrompt: 'TASK_PROMPT_TEXT',
    progress: {
      line: '正在执行中',
      transcript: [{ seq: 1, kind: 'text', text: 'TRANSCRIPT_BODY' }],
    },
  },
} as never;

/** TaskCard **无徽标行**形态：无 subagent（无 agentType / 无 model）、非后台 ⇒ 卡头只有标题行。
 *  这是契约 381「同轴」的最脆形态 —— 卡头内容高由 24px 图标圈决定，标题块（20px）一旦被
 *  `items-center` 居中就会偏 2px（对抗审核 2026-10-09 逮出的真缺陷）。 */
const task2Msg = {
  kind: 'tool_call',
  id: 'm-task2-probe',
  turnId: 1,
  title: '无徽标子代理标题标记',
  toolKind: 'task',
  toolName: 'Task',
  status: 'in_progress',
  createdAt: 1,
  task: {
    taskPrompt: 'TASK2_PROMPT_TEXT',
    progress: {
      line: '正在执行中',
      transcript: [{ seq: 1, kind: 'text', text: 'TASK2_TRANSCRIPT_BODY' }],
    },
  },
} as never;

const wfHost = document.getElementById('root');
if (wfHost) createRoot(wfHost).render(<ToolStandalone msg={wfMsg} />);

const taskHost = document.getElementById('task-root');
if (taskHost) createRoot(taskHost).render(<ToolStandalone msg={taskMsg} />);

const task2Host = document.getElementById('task2-root');
if (task2Host) createRoot(task2Host).render(<ToolStandalone msg={task2Msg} />);
