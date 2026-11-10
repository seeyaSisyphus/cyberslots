/**
 * omp 审批 title 解析单测。
 *
 * 帧样本**逐字取自 12 号探针真机原文**（`.dev/omp-onboard/12-probe-cwd-approval.md`
 * §二 表格 + `raw/12/12-approval-titles.jsonl`），不是照抄 Paseo 单测。
 * 钉住的契约：
 *   · `Allow tool: bash|edit|write` 三类正文的解析（含 `Reason:` / `Origin:` 前置行）；
 *   · 多文件 edit 的**全部** `File:` 行（Paseo 只取首个 —— 本适配器刻意更全）；
 *   · `Move:` 行（Paseo 纯 move 漏卡，本适配器解析）；
 *   · `truncateForPrompt` 截断标记必须如实透出（不得让用户以为看到完整命令）；
 *   · 未知工具（含 `mcp__…` 宿主工具）**不 passthrough**（宁可正文糙，不可吞审批）。
 */
import { describe, expect, it } from 'vitest';

import {
  TOOL_APPROVAL_DENY,
  TOOL_APPROVAL_OPTIONS,
  TOOL_APPROVAL_APPROVE,
  hasExactApprovalOptions,
  isToolApprovalOptions,
  isToolApprovalTitle,
  parseToolApprovalTitle,
} from './approvalTitle';

describe('omp 审批 title 解析', () => {
  it('bash：Command: 起至末尾（含多行命令），正文与 args 同步', () => {
    const title = 'Allow tool: bash\nCommand: echo title-probe';
    expect(parseToolApprovalTitle(title)).toEqual({
      toolName: 'bash',
      known: true,
      args: { command: 'echo title-probe' },
      body: 'Command: echo title-probe',
      truncated: false,
    });
  });

  it('bash：多行 / CRLF 命令逐字保真（破坏性命令不得被截半）', () => {
    const command = 'printf first\r\n\r\n  rm -rf /tmp/example\r\n';
    const descriptor = parseToolApprovalTitle(`Allow tool: bash\r\nCommand: ${command}`);
    // args 是**真源**：命令逐字保真（含内嵌空行与 CRLF，绝不截半）。
    expect(descriptor?.args).toEqual({ command });
    // 展示正文只做过首尾 trim（不影响可见内容）。
    expect(descriptor?.body).toContain('printf first');
    expect(descriptor?.body).toContain('  rm -rf /tmp/example');
  });

  it('bash：容忍 title 第 2 行的 Reason: 行（策略命中时引擎会插）', () => {
    const title = 'Allow tool: bash\nReason: Prompt required by bash pattern: rm *\nCommand: rm -f moveme.txt';
    const descriptor = parseToolApprovalTitle(title);
    expect(descriptor?.toolName).toBe('bash');
    expect(descriptor?.args).toEqual({ command: 'rm -f moveme.txt' });
    // 正文保真：Reason 行必须保留（用户据此理解为什么被拦）。
    expect(descriptor?.body).toContain('Reason: Prompt required by bash pattern: rm *');
  });

  it('write：Path + Content（含 Reason 前置行）', () => {
    const title = 'Allow tool: write\nPath: w-title.txt\nContent:\nhello-title';
    expect(parseToolApprovalTitle(title)).toEqual({
      toolName: 'write',
      known: true,
      args: { path: 'w-title.txt', content: 'hello-title' },
      body: 'Path: w-title.txt\nContent:\nhello-title',
      truncated: false,
    });
  });

  it('edit：全部 File: 行都收（多文件编辑）', () => {
    const title = 'Allow tool: edit\nFile: a.ts\nFile: b.ts';
    const descriptor = parseToolApprovalTitle(title);
    expect(descriptor?.toolName).toBe('edit');
    expect(descriptor?.args).toEqual({ path: 'a.ts', paths: ['a.ts', 'b.ts'] });
    expect(descriptor?.body).toBe('File: a.ts\nFile: b.ts');
  });

  it('edit：Move: 行解析（Paseo 会漏卡的那条路径），`File: (unknown)` 视为无路径', () => {
    const title = 'Allow tool: edit\nFile: (unknown)\nMove: editme.txt → editme-moved.txt';
    const descriptor = parseToolApprovalTitle(title);
    expect(descriptor?.args).toEqual({ moveFrom: 'editme.txt', moveTo: 'editme-moved.txt' });
    expect(descriptor?.known).toBe(true);
  });

  it('截断标记如实透出（truncated=true）', () => {
    const title = `Allow tool: bash\nCommand: ${'x'.repeat(10)}[…1900ch elided…]`;
    const descriptor = parseToolApprovalTitle(title);
    expect(descriptor?.truncated).toBe(true);
    expect(descriptor?.args).toEqual({ command: `${'x'.repeat(10)}[…1900ch elided…]` });
  });

  it('未知工具不 passthrough：正文原样透传（含 MCP 宿主工具的 Origin 行）', () => {
    const mcp = parseToolApprovalTitle('Allow tool: mcp__cyberslots-browser__navigate_page\nOrigin: MCP server tool');
    expect(mcp?.toolName).toBe('mcp__cyberslots-browser__navigate_page');
    expect(mcp?.known).toBe(false);
    expect(mcp?.body).toBe('Origin: MCP server tool');
    expect(mcp?.args).toEqual({});

    const custom = parseToolApprovalTitle('Allow tool: custom_tool\nReason: needs approval');
    expect(custom?.known).toBe(false);
    expect(custom?.body).toBe('Reason: needs approval');
  });

  it('非审批 title（提问 select 的标题）返回 undefined', () => {
    expect(parseToolApprovalTitle('Which color do you prefer?')).toBeUndefined();
    expect(parseToolApprovalTitle('')).toBeUndefined();
    expect(parseToolApprovalTitle(undefined)).toBeUndefined();
  });

  it('hasExactApprovalOptions 只认恰 ["Approve","Deny"]', () => {
    expect(hasExactApprovalOptions(['Approve', 'Deny'])).toBe(true);
    expect(hasExactApprovalOptions(['Approve', 'Deny', 'Always'])).toBe(false);
    expect(hasExactApprovalOptions(['Deny', 'Approve'])).toBe(false);
    expect(hasExactApprovalOptions(['Yes', 'No'])).toBe(false);
    expect(hasExactApprovalOptions(['Red', 'Green', 'Other (type your own)'])).toBe(false);
    expect(hasExactApprovalOptions(undefined)).toBe(false);
    expect(TOOL_APPROVAL_OPTIONS).toEqual([TOOL_APPROVAL_APPROVE, TOOL_APPROVAL_DENY]);
  });

  it('isToolApprovalOptions：18.14 真实三项帧（含 session 变体）是审批', () => {
    // 用户核实样本：Approve / Approve Shell for this session / Deny。
    expect(isToolApprovalOptions(['Approve', 'Approve Shell for this session', 'Deny'])).toBe(true);
    // 本机真机复录实际形态（工具名进入变体）：Approve bash for this session。
    expect(isToolApprovalOptions(['Approve', 'Approve bash for this session', 'Deny'])).toBe(true);
    // 旧基线两项仍成立；顺序不参与判定（含确切 Approve 与 Deny 即可）。
    expect(isToolApprovalOptions(['Approve', 'Deny'])).toBe(true);
    expect(isToolApprovalOptions(['Deny', 'Approve'])).toBe(true);
  });

  it('isToolApprovalOptions：提问选项混入 → 不是审批（`Other (type your own)` 必须 fail-closed）', () => {
    expect(isToolApprovalOptions(['Approve', 'Deny', 'Other (type your own)'])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Always', 'Deny'])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', 'approve shell for this session'])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', 'Approve '])).toBe(false);
  });

  it('isToolApprovalOptions：非数组/非字符串/空项/缺 Approve 或 Deny 一律不通过', () => {
    expect(isToolApprovalOptions(undefined)).toBe(false);
    expect(isToolApprovalOptions(null)).toBe(false);
    expect(isToolApprovalOptions('Approve')).toBe(false);
    expect(isToolApprovalOptions([])).toBe(false);
    expect(isToolApprovalOptions(['Approve'])).toBe(false);
    expect(isToolApprovalOptions(['Deny'])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', 42])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', null])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', ''])).toBe(false);
    expect(isToolApprovalOptions(['Approve', 'Deny', '   '])).toBe(false);
    expect(isToolApprovalOptions([{ text: 'Approve' }, 'Deny'])).toBe(false);
  });

  it('isToolApprovalTitle 只看首行前缀', () => {
    expect(isToolApprovalTitle('Allow tool: bash\nCommand: ls')).toBe(true);
    expect(isToolApprovalTitle('Allow tooling: bash')).toBe(false);
    expect(isToolApprovalTitle(undefined)).toBe(false);
  });
});
