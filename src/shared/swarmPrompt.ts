import type { CodexMultiAgentVersion, EngineId } from './types';

/**
 * 各引擎 ⚡Swarm 的软引导提示词（kimi KAP 原生 swarm_mode 不走这里）。
 * 工具名必须与引擎实际工具面一致：
 *  - codex v2: spawn_agent / wait_agent / send_message / list_agents / interrupt_agent
 *  - codex v1: spawn_agent / wait_agent / send_input / resume_agent / close_agent
 *  - claude:   Agent（旧名 Task），并行 = 同一条消息多个 tool_use
 *  - omp:      task（默认 task.batch=true → {context,tasks[]}）
 *  - opencode: task（无 batch，并行 = 同一消息多个 task 调用）
 *  - kimi ACP / antigravity: 维持 AgentSwarm 语义（antigravity 冻结不动）
 *  - dsh:      minimal preset 无子代理工具，不注入（原文直发）
 */
export function buildSwarmPrompt(
  engine: EngineId,
  text: string,
  codexMultiAgentVersion: CodexMultiAgentVersion = 'v1',
): string {
  switch (engine) {
    case 'codex':
      if (codexMultiAgentVersion === 'off') return text;
      return codexMultiAgentVersion === 'v2'
        ? `请优先使用多代理协作工具并行拆解与执行以下任务：每个子代理用一次 \`spawn_agent\`，并给不同 \`task_name\`；需要结果时用 \`wait_agent\` 等待，继续沟通用 \`send_message\`，必要时用 \`list_agents\` / \`interrupt_agent\`。可并行的子任务尽量同时 spawn：\n${text}`
        : `请优先使用 \`spawn_agent\` 并行委派子代理拆解与执行以下任务：每个子代理写清 \`message\`；需要结果时用 \`wait_agent\` 等待，继续或关闭子代理用 \`send_input\` / \`resume_agent\` / \`close_agent\`。可并行的子任务尽量同时 spawn：\n${text}`;
    case 'claude':
      return `请优先使用 \`Agent\` 工具并行委派子代理拆解与执行以下任务：可并行的子任务在一条消息里发出多个 Agent tool_use；只有拿到结果才能继续时用 \`SendMessage\` 跟进，真正独立的后台工作才设 run_in_background。每个子代理 prompt 要自包含（子代理看不到当前对话）：\n${text}`;
    case 'omp':
      return `请优先使用 \`task\` 工具并行委派子代理拆解与执行以下任务：把可并行子任务合并成一次调用，传 \`{ context, tasks: [{ name, task }, ...] }\`，每个 item 一个子代理；共享目标/约束/接口契约写进 context，每个 task 写清目标、改动与验收标准；若当前会话未启用 task.batch，则改为在一条消息里发多个 task 调用。子代理看不到当前对话：\n${text}`;
    case 'opencode':
      return `请优先使用 \`task\` 工具并行委派子代理拆解与执行以下任务：可并行子任务在一条消息里发多个 task 调用；独立长任务用 background=true 异步执行。每个子代理 prompt 要自包含（子代理看不到当前对话）：\n${text}`;
    case 'kimi':
      return `请优先使用 AgentSwarm 并行子代理拆解与执行以下任务（可并行的子任务尽量委派给子代理）：\n${text}`;
    case 'antigravity':
      // 冻结引擎：维持既有行为，不做任何 swarm 改造。
      return `请优先使用 AgentSwarm 并行子代理拆解与执行以下任务（可并行的子任务尽量委派给子代理）：\n${text}`;
    case 'dsh':
      // minimal preset 无子代理/task 工具可指，swarm 软引导无意义，原文直发。
      return text;
  }
}
