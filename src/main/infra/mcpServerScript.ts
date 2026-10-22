/**
 * mcpServerScript — 内置 MCP server（browser / computer / vision）的 stdio 脚本
 * 单一真源：一个工厂 + 三份配置，脚本模板只此一处。
 *
 * 为什么收口：三域历史各持一份逐字近似的手写模板，computer 侧补了
 * `x-cyberslots-client` 身份头与 AbortSignal 超时，vision 侧没跟上（缺头、无
 * 超时）—— 差异只该是 server 名、状态资源 URI/名称与未就绪/超时文案。模板分家
 * 必然再次漂移（本仓已有先例），故统一到最严口径。
 *
 * 脚本零依赖（运行时物化到 userData/<domain>-mcp/server.mjs，经
 * ELECTRON_RUN_AS_NODE 拉起），以 stdio MCP 注册进各引擎（ACP mcpServers /
 * claude --mcp-config / codex -c mcp_servers.*）：tools/list 清单由 env
 * CYBERSLOTS_MCP_MANIFEST 注入，tools/call 一律转发主进程 loopback HTTP 出口
 * （端口现读 CYBERSLOTS_MCP_PORTFILE + Bearer CYBERSLOTS_MCP_TOKEN），审批/审计/
 * 预算全部在主进程侧完成；resources 只暴露一个在线探测状态资源，无业务数据。
 *
 * 叶子模块：只依赖 @shared 的纯常量（不 import electron / SessionManager /
 * 引擎适配器），任意进程与单测可直接求值。
 */

import { BUILTIN_MCP_SERVER_NAMES } from '@shared/extensionRegistry';

/** tools/call 转发超时（主进程最坏路径 = 审批 120s + 工具 30s；留 30s 余量，
 *  防引擎侧无限挂起）。 */
export const MCP_SCRIPT_TIMEOUT_MS = 180_000;

export interface McpServerScriptConfig {
  /** MCP server 名（initialize.serverInfo.name，同时是各引擎的注册键）。 */
  name: string;
  /** 在线探测状态资源 URI（resources/list 必须非空，防模型误判 tools 缺失）。 */
  statusUri: string;
  /** 状态资源展示名。 */
  statusName: string;
  /** endpoint.json 缺失时的「未就绪」文案。 */
  notReadyText: string;
  /** 转发失败（含超时）文案前缀，后接 err.message。 */
  timeoutTextPrefix: string;
}

/** 三域配置（差异唯一清单）：server 名一律取自 @shared/extensionRegistry。 */
export const MCP_SERVER_CONFIGS = {
  browser: {
    name: BUILTIN_MCP_SERVER_NAMES.browser,
    statusUri: 'cyberslots://browser/status',
    statusName: 'CyberSlots browser use 状态',
    notReadyText: 'CyberSlots 受管浏览器未就绪（endpoint.json 缺失），请稍后重试',
    timeoutTextPrefix: 'CyberSlots browser tool call timed out: ',
  },
  computer: {
    name: BUILTIN_MCP_SERVER_NAMES.computer,
    statusUri: 'cyberslots://computer/status',
    statusName: 'CyberSlots computer use 状态',
    notReadyText: 'CyberSlots 受管桌面未就绪（endpoint.json 缺失），请稍后重试',
    timeoutTextPrefix: 'CyberSlots computer tool call timed out: ',
  },
  vision: {
    name: BUILTIN_MCP_SERVER_NAMES.vision,
    statusUri: 'cyberslots://vision/status',
    statusName: 'CyberSlots 视觉 MCP 状态',
    notReadyText: 'CyberSlots 视觉 MCP 未就绪（endpoint.json 缺失），请稍后重试',
    timeoutTextPrefix: 'CyberSlots vision tool call timed out: ',
  },
} as const satisfies Record<'browser' | 'computer' | 'vision', McpServerScriptConfig>;

/** 字符串字面量转义：JSON.stringify 对 string 恒返回字面量（含引号与转义），
 *  `??` 只为收敛类型。配置里出现引号/反斜杠/换行也不会破坏生成脚本的语法。 */
function lit(value: string): string {
  return JSON.stringify(value) ?? '""';
}

/** 生成完整脚本源码（脚本体内不做任何模板插值，差异值一律经 lit 转义注入）。 */
export function buildMcpServerScript(cfg: McpServerScriptConfig): string {
  const onlineText = `${cfg.name} MCP server 在线；工具清单见 tools/list。`;
  return `// CyberSlots builtin MCP server (generated, do not edit).
// stdio JSON-RPC (newline-delimited) → forward tools/call to main process HTTP.
import fs from 'node:fs';
import readline from 'node:readline';

const SERVER_NAME = ${lit(cfg.name)};
const STATUS_URI = ${lit(cfg.statusUri)};
const STATUS_NAME = ${lit(cfg.statusName)};
const NOT_READY_TEXT = ${lit(cfg.notReadyText)};
const TIMEOUT_TEXT_PREFIX = ${lit(cfg.timeoutTextPrefix)};
const ONLINE_TEXT = ${lit(onlineText)};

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
    return { content: [{ type: 'text', text: NOT_READY_TEXT }], isError: true };
  }
  let res;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer ' + TOKEN,
        // 受管 stdio 子进程身份标记：主进程据此区分本机其它进程的直连调用（审计）。
        'x-cyberslots-client': 'mcp-stdio pid=' + process.pid,
      },
      body: JSON.stringify({ sessionId: SESSION_ID, name, args: args || {} }),
      // 主进程最坏路径 = 审批 120s + 工具 30s；留 30s 余量，防引擎侧无限挂起。
      signal: AbortSignal.timeout(${MCP_SCRIPT_TIMEOUT_MS}),
    });
  } catch (err) {
    return { content: [{ type: 'text', text: TIMEOUT_TEXT_PREFIX + ((err && err.message) || String(err)) }], isError: true };
  }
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
        serverInfo: { name: SERVER_NAME, version: '0.1.0' },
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
      send({ jsonrpc: '2.0', id, result: { resources: [{ uri: STATUS_URI, name: STATUS_NAME, mimeType: 'text/plain' }] } });
    } else if (method === 'resources/templates/list') {
      send({ jsonrpc: '2.0', id, result: { resourceTemplates: [] } });
    } else if (method === 'resources/read') {
      send({ jsonrpc: '2.0', id, result: { contents: [{ uri: (params && params.uri) || STATUS_URI, mimeType: 'text/plain', text: ONLINE_TEXT }] } });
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
}

/** 预生成脚本（模块加载时按各自 cfg 一次求值）：三个服务 import 自己那一份，
 *  不再各持配置字面量 —— 模板与文案都只在本模块演进。 */
export const BROWSER_MCP = {
  name: MCP_SERVER_CONFIGS.browser.name,
  script: buildMcpServerScript(MCP_SERVER_CONFIGS.browser),
} as const;

export const COMPUTER_MCP = {
  name: MCP_SERVER_CONFIGS.computer.name,
  script: buildMcpServerScript(MCP_SERVER_CONFIGS.computer),
} as const;

export const VISION_MCP = {
  name: MCP_SERVER_CONFIGS.vision.name,
  script: buildMcpServerScript(MCP_SERVER_CONFIGS.vision),
} as const;
