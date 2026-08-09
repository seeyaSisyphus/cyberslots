import { describe, expect, it } from 'vitest';

import type { McpServer } from '@agentclientprotocol/sdk';

import { acpMcpServerNames, mcpServerNamesFromCodexArgs } from './mcpServerNames';

describe('mcpServerNamesFromCodexArgs', () => {
  it('提取连字符 server 名（stdio command 形态）', () => {
    const args = [
      '-c', 'mcp_servers.cyberslots-computer.command="node"',
      '-c', 'mcp_servers.cyberslots-computer.args=["server.js"]',
      '-c', 'mcp_servers.cyberslots-computer.env={MANIFEST="{...}"}',
    ];
    expect(mcpServerNamesFromCodexArgs(args)).toEqual(['cyberslots-computer']);
  });

  it('url 形态（http 系 transport）同样提取，http_headers 不误配', () => {
    const args = [
      '-c', 'mcp_servers.docs-wiki.url="https://example.com/mcp"',
      '-c', 'mcp_servers.docs-wiki.http_headers={Authorization="x"}',
    ];
    expect(mcpServerNamesFromCodexArgs(args)).toEqual(['docs-wiki']);
  });

  it('多 server 重复键去重且保首次出现序', () => {
    const args = [
      '-c', 'mcp_servers.beta.command="b"',
      '-c', 'mcp_servers.alpha.command="a"',
      '-c', 'mcp_servers.beta.url="https://b"',
      '-c', 'mcp_servers.alpha.args=[]',
    ];
    expect(mcpServerNamesFromCodexArgs(args)).toEqual(['beta', 'alpha']);
  });

  it('无 mcp 覆盖参数 → 空数组（路由 -c 覆盖不误配）', () => {
    const args = ['app-server', '-c', 'model_provider="cyberslots"', '-c', 'features.default_mode_request_user_input=true'];
    expect(mcpServerNamesFromCodexArgs(args)).toEqual([]);
  });
});

describe('acpMcpServerNames', () => {
  it('取注入规格的 name，去重保序；undefined/空 → []', () => {
    expect(acpMcpServerNames(undefined)).toEqual([]);
    expect(acpMcpServerNames([])).toEqual([]);
    const servers = [
      { name: 'cyberslots-browser', command: 'node', args: [], env: [] },
      { type: 'http', name: 'docs-wiki', url: 'https://example.com/mcp', headers: [] },
      { name: 'cyberslots-browser', command: 'node', args: [], env: [] },
    ] as McpServer[];
    expect(acpMcpServerNames(servers)).toEqual(['cyberslots-browser', 'docs-wiki']);
  });
});
