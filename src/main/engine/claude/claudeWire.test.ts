import { describe, expect, it } from 'vitest';

import {
  backgroundTaskTitle,
  boundedMapSet,
  boundedSetAdd,
  clampEffortToListed,
  classifyExit,
  classifyResultError,
  claudeSpawnEffortLevel,
  effectiveClaudeMode,
  extractAgentOutputMeta,
  extractMessageText,
  extractMonitorEventLines,
  lastLine,
  mapToolKind,
  normalizeTodoStatus,
  parseClaudeConfigCorruption,
  parseEffortOptions,
  pickTranscriptDir,
  readCompactTokens,
  stripAnsi,
  summarizeProposalInput,
  toReviewFinding,
  toSubagentMeta,
  toolInputContent,
  toolSubject,
} from './claudeWire';

describe('claudeWire pure helpers', () => {
  it('maps modes, efforts, exit errors, and config corruption cleanly', () => {
    expect(effectiveClaudeMode('yolo', false)).toBe('bypassPermissions');
    expect(effectiveClaudeMode('yolo', true)).toBe('plan');
    expect(claudeSpawnEffortLevel('xhigh')).toBe('high');
    expect(claudeSpawnEffortLevel('medium')).toBe('medium');

    const listed = parseEffortOptions('Invalid argument. Valid options are: low|medium|high|max.');
    expect(listed).toEqual(['low', 'medium', 'high', 'max']);
    expect(clampEffortToListed('xhigh', ['low', 'medium', 'high'])).toBe('high');
    expect(clampEffortToListed('low', ['medium', 'high'])).toBe('medium');

    expect(classifyExit('HTTP 401 unauthenticated')).toBe('provider');
    expect(classifyExit('spawn claude ENOENT')).toBe('client');
    expect(classifyExit('segfault')).toBe('engine');
    expect(classifyResultError('rate limit exceeded 429')).toBe('provider');
    expect(parseClaudeConfigCorruption('Claude configuration file at /home/u/.claude.json is corrupted: JSON Parse error'))
      .toEqual({ path: '/home/u/.claude.json' });
  });

  it('classifies tools, subjects, review findings, and tool input content', () => {
    expect(mapToolKind('ReportFindings')).toBe('review');
    expect(mapToolKind('propose_skills')).toBe('skill_proposal');
    expect(mapToolKind('NotebookEdit')).toBe('edit');
    expect(mapToolKind('mcp__cyberslots-browser__find')).toBe('other');
    expect(mapToolKind('mcp__cyberslots-agents__agent_wait')).toBe('other');
    expect(toolSubject('Agent', { description: 'Audit logs', subagent_type: 'Explore' })).toBe('Audit logs');
    expect(toolSubject('Bash', { command: 'pnpm test' })).toBe('pnpm test');
    expect(backgroundTaskTitle('Bash', { command: 'cd /repo && npm test\necho done' }, '/repo')).toBe('npm test');

    expect(toReviewFinding({ file: 'a.ts', line: 12, summary: 'Bug', failure_scenario: 'Crashes', verdict: 'CONFIRMED' }))
      .toEqual({ file: 'a.ts', line: 12, summary: 'Bug', failureScenario: 'Crashes', verdict: 'CONFIRMED' });
    expect(summarizeProposalInput({ proposals: [{ name: 's1', kind: 'project', skillMd: 'secret' }] }))
      .toEqual({ tool: 'propose_skills', proposalCount: 1, names: ['s1'], kinds: ['project'] });

    const editContent = toolInputContent('Edit', { file_path: 'foo.ts', old_string: 'a', new_string: 'b' });
    expect(editContent?.diff).toEqual({ path: 'foo.ts', oldText: 'a', newText: 'b' });

    const taskContent = toolInputContent('Task', { prompt: 'Check the schema', subagent_type: 'Plan' });
    expect(taskContent?.taskPrompt).toBe('Check the schema');
    expect(taskContent?.subagent).toEqual({ agentType: 'Plan' });
  });

  it('extracts agent metadata, compact tokens, monitor lines, and enforces bounded sets/maps', () => {
    expect(
      extractAgentOutputMeta(
        { content: JSON.stringify({ resolvedModel: 'sonnet-4', totalToolUseCount: 5, status: 'completed' }) },
        undefined,
      ),
    ).toEqual({ model: 'sonnet-4', status: 'completed', totalToolUseCount: 5 });

    expect(toSubagentMeta({ model: 'sonnet-4', configured: 'haiku', drift: true, stats: { totalTokens: 42 } }))
      .toEqual({ model: 'sonnet-4', configured: 'haiku', drift: true, stats: { totalTokens: 42 } });

    expect(readCompactTokens({ compact_metadata: { pre_tokens: 1000, post_tokens: 200 } })).toEqual({ pre: 1000, post: 200 });
    expect(readCompactTokens({ compactMetadata: { preTokens: 500 } })).toEqual({ pre: 500, post: undefined });

    expect(extractMessageText([{ type: 'text', text: 'line1' }, { type: 'image', url: 'x' }])).toBe('line1');
    expect(extractMonitorEventLines('<event id="1">hi</event><event>there</event>')).toEqual(['hi', 'there']);
    expect(extractMonitorEventLines('<monitorEvent>Monitor event: "disk full"</monitorEvent>')).toEqual(['disk full']);

    expect(pickTranscriptDir({ transcriptDir: '/tmp/tr' })).toBe('/tmp/tr');
    expect(normalizeTodoStatus('in_progress')).toBe('in_progress');
    expect(normalizeTodoStatus('other')).toBe('pending');
    expect(lastLine('a\n  b  \n  ')).toBe('b');

    const set = new Set<string>();
    boundedSetAdd(set, 'a', 2);
    boundedSetAdd(set, 'b', 2);
    boundedSetAdd(set, 'c', 2);
    expect([...set]).toEqual(['b', 'c']);

    const map = new Map<string, number>();
    boundedMapSet(map, 'a', 1, 2);
    boundedMapSet(map, 'b', 2, 2);
    boundedMapSet(map, 'c', 3, 2);
    expect([...map.keys()]).toEqual(['b', 'c']);
  });

  it('strips real ANSI SGR sequences without touching literal bracket text', () => {
    expect(stripAnsi('\u001b[31merror\u001b[0m')).toBe('error');
    expect(stripAnsi('echo [31m literal')).toBe('echo [31m literal');
    expect(backgroundTaskTitle('Bash', { command: '\u001b[32mnpm test\u001b[0m' }, '/repo')).toBe('npm test');
  });
});
