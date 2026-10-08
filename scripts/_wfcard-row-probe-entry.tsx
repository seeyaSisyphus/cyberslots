/**
 * 一次性探针（用完即删）：真实渲染手机端 WorkflowCard，按像素量「子代理行左缘」。
 *
 * 为什么必须实测：jsdom 无排版引擎，`getBoundingClientRect` 恒为零 —— 「子代理 loading
 * 图标左缘是否与阶段行箭头左缘同列」「省下多少可用宽度」都只能在 Electron 离屏里量。
 *
 * 「能红」自检由探针在**活 DOM** 上复刻修复前标记（给列表容器加回 `ml-[6px] border-l-2 pl-3`、
 * 给行按钮加回 `px-2`、行尾插回 chevR），再复测 —— 判据必须转红（契约 203）。
 */
import { createRoot } from 'react-dom/client';

import { ToolStandalone } from '../mobile/src/components/TurnParts';

/** 一个阶段、若干子代理：标题/元数据够长，好让「腾出空间」在像素上可见。 */
const msg = {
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

const host = document.getElementById('root');
if (host) createRoot(host).render(<ToolStandalone msg={msg} />);
