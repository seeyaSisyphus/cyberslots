/**
 * 视觉 MCP server —— 单文件、零依赖 Node 脚本源码（运行时由 VisionService
 * 物化到 userData/vision-mcp/server.mjs，经 ELECTRON_RUN_AS_NODE 拉起），
 * 以 stdio MCP 形式注册进各引擎：
 * - kimi/omp：ACP newSession 的 mcpServers 字段；
 * - claude：--mcp-config 指向的合并配置文件；
 * - codex：-c mcp_servers.* 配置覆盖。
 *
 * 脚本本身不含任何业务逻辑：tools/list 的工具清单由 env
 * CYBERSLOTS_MCP_MANIFEST 注入，tools/call 一律转发到主进程 VisionService
 * 的 loopback HTTP 出口（端口现读 CYBERSLOTS_MCP_PORTFILE 指向的
 * endpoint.json + Bearer CYBERSLOTS_MCP_TOKEN），图片读取、压缩、视觉模型
 * 调用、审计全部在主进程侧完成 —— 密钥不进入任何引擎子进程环境。
 *
 * 脚本以字符串内嵌而非走 resources/extraResources：避免 asar 打包路径问题，
 * 回滚 = 关 flag / 删 src/main/vision 目录，无打包配置残留。
 */

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';

/** 内置 server 名单一真源在 @shared/extensionRegistry（注册表内置条目合成复用）。 */
export const MCP_SERVER_NAME = BUILTIN_MCP_SERVER_NAMES.vision;

export const MCP_SERVER_SCRIPT = `// CyberSlots vision MCP server (generated, do not edit).
// stdio JSON-RPC (newline-delimited) → forward tools/call to main process HTTP.
import fs from 'node:fs';
import readline from 'node:readline';

const MANIFEST = JSON.parse(process.env.CYBERSLOTS_MCP_MANIFEST || '[]');
const PORTFILE = process.env.CYBERSLOTS_MCP_PORTFILE || '';
const TOKEN = process.env.CYBERSLOTS_MCP_TOKEN || '';
const SESSION_ID = process.env.CYBERSLOTS_SESSION_ID || '';

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\\n');
}

async function callTool(name, args) {
  // 端口现读：主进程 HTTP 出口在首次工具调用时才拉起，spec 创建时不烘端口。
  let url;
  try {
    const endpoint = JSON.parse(fs.readFileSync(PORTFILE, 'utf8'));
    url = 'http://127.0.0.1:' + endpoint.port + '/call';
  } catch {
    return { content: [{ type: 'text', text: 'CyberSlots 视觉 MCP 未就绪（endpoint.json 缺失），请稍后重试' }], isError: true };
  }
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + TOKEN },
    body: JSON.stringify({ sessionId: SESSION_ID, name, args: args || {} }),
  });
  const text = await res.text();
  let payload;
  try { payload = JSON.parse(text); } catch { payload = { content: [{ type: 'text', text }] }; }
  if (!res.ok) {
    return { content: [{ type: 'text', text: payload.error || ('HTTP ' + res.status) }], isError: true };
  }
  return payload;
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', async (line) => {
  line = line.trim();
  if (!line) return;
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const { id, method, params } = msg;
  // 通知（无 id）一律忽略。
  if (id === undefined || id === null) return;
  try {
    if (method === 'initialize') {
      send({ jsonrpc: '2.0', id, result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {}, resources: {} },
        serverInfo: { name: '${MCP_SERVER_NAME}', version: '0.1.0' },
      } });
    } else if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
    } else if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: MANIFEST } });
    } else if (method === 'tools/call') {
      const result = await callTool(params && params.name, params && params.arguments);
      send({ jsonrpc: '2.0', id, result });
    } else if (method === 'resources/list') {
      // 状态资源：模型常用 list_mcp_resources 探测 server 是否在线 —— 给非空应答，
      // 避免「resources 为空 ⇒ 误判 tools 缺失」（codex 会话实测踩过）。
      send({ jsonrpc: '2.0', id, result: { resources: [{ uri: 'cyberslots://vision/status', name: 'CyberSlots 视觉 MCP 状态', mimeType: 'text/plain' }] } });
    } else if (method === 'resources/templates/list') {
      send({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
    } else if (method === 'resources/read') {
      send({ jsonrpc: '2.0', id, result: { contents: [{ uri: (params && params.uri) || 'cyberslots://vision/status', mimeType: 'text/plain', text: 'CyberSlots 视觉 MCP server 在线；图片转写工具清单见 tools/list。' }] } });
    } else if (method === 'prompts/list') {
      send({ jsonrpc: '2.0', id, result: { prompts: [] } });
    } else {
      send({ jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found: ' + method } });
    }
  } catch (err) {
    send({ jsonrpc: '2.0', id, error: { code: -32603, message: String((err && err.message) || err) } });
  }
});
`;
