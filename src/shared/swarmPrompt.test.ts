import { describe, expect, it } from 'vitest';
import { buildSwarmPrompt } from './swarmPrompt';

describe('buildSwarmPrompt', () => {
  it('codex v2 使用 v2 专有工具面', () => {
    const p = buildSwarmPrompt('codex', 'TASK', 'v2');
    expect(p).toContain('spawn_agent');
    expect(p).toContain('task_name');
    expect(p).toContain('wait_agent');
    expect(p).toContain('send_message');
    expect(p).toContain('list_agents');
    expect(p).not.toContain('send_input');
    expect(p.endsWith('TASK')).toBe(true);
  });

  it('codex v1 使用 v1 专有工具面', () => {
    const p = buildSwarmPrompt('codex', 'TASK', 'v1');
    expect(p).toContain('spawn_agent');
    expect(p).toContain('wait_agent');
    expect(p).toContain('send_input');
    expect(p).toContain('close_agent');
    expect(p).not.toContain('task_name');
  });

  it('codex off 不注入任何委派提示词', () => {
    expect(buildSwarmPrompt('codex', 'TASK', 'off')).toBe('TASK');
  });

  it('claude 使用 Agent 工具且不出现 AgentSwarm', () => {
    const p = buildSwarmPrompt('claude', 'TASK');
    expect(p).toContain('Agent');
    expect(p).toContain('SendMessage');
    expect(p).not.toContain('AgentSwarm');
  });

  it('omp 使用 task 批量形态', () => {
    const p = buildSwarmPrompt('omp', 'TASK');
    expect(p).toContain('task');
    expect(p).toContain('context');
    expect(p).toContain('tasks');
    expect(p).not.toContain('AgentSwarm');
  });

  it('opencode 使用 task 并行调用形态', () => {
    const p = buildSwarmPrompt('opencode', 'TASK');
    expect(p).toContain('task');
    expect(p).toContain('background=true');
    expect(p).not.toContain('AgentSwarm');
  });

  it('kimi ACP 保持 AgentSwarm', () => {
    expect(buildSwarmPrompt('kimi', 'TASK')).toContain('AgentSwarm');
  });

  it('antigravity 行为冻结不变', () => {
    expect(buildSwarmPrompt('antigravity', 'TASK')).toContain('AgentSwarm');
  });

  it('dsh minimal 无子代理工具，不注入任何委派提示词', () => {
    expect(buildSwarmPrompt('dsh', 'TASK')).toBe('TASK');
  });
});
