#!/usr/bin/env node
import { createInterface } from 'node:readline';

import { act, callApi, createUidRegistry, layoutLint, searchCurrentSnapshot, snapshot, withCdp } from './cdp.mjs';
import { harnessRequest, profilePaths, readLiveInstance, upProfile } from './profile.mjs';
import { beginRun, finishRun, recordAction } from './recorder.mjs';

const paths = profilePaths(process.env.CS_HARNESS_PROFILE || 'default');
const tools = [
  { name: 'harness_up', description: 'Start or attach the isolated CyberSlots Dev Harness', inputSchema: { type: 'object', properties: { fresh: { type: 'boolean' }, live: { type: 'boolean' }, withRemote: { type: 'boolean' } } } },
  { name: 'harness_health', description: 'Read Harness health and state', inputSchema: { type: 'object', properties: {} } },
  { name: 'harness_api', description: 'Invoke a typed window.cyberslots IPC method', inputSchema: { type: 'object', required: ['method'], properties: { method: { type: 'string' }, args: { type: 'array', items: {} } } } },
  { name: 'harness_snap', description: 'Capture an accessibility snapshot or find text', inputSchema: { type: 'object', properties: { query: { type: 'string' }, targetUid: { type: 'number' } } } },
  { name: 'harness_act_layout', description: 'Click/fill/press or run layout lint', inputSchema: { type: 'object', required: ['action'], properties: { action: { type: 'string', enum: ['click', 'fill', 'press', 'click-css', 'fill-css', 'layout'] }, args: { type: 'array', items: {} }, selector: { type: 'string' } } } },
];

async function instance(requireRenderer = true) {
  const current = await readLiveInstance(paths, { rendererReady: requireRenderer });
  if (!current) throw new Error('Harness is not running; call harness_up first');
  return current;
}

function errorMessage(error) {
  const base = error?.message ?? String(error);
  const extra = Array.isArray(error?.harnessErrors)
    ? error.harnessErrors.map((item) => String(item.error?.message ?? item.error)).filter(Boolean)
    : [];
  return extra.length > 0 ? `${base}; renderer errors: ${extra.join('; ')}` : base;
}

async function recordTool(name, current, fn) {
  const run = await beginRun(paths, current, name);
  try {
    const result = await recordAction(run, name, fn);
    if (!result.ok) {
      await finishRun(run, false);
      throw new Error(`Harness MCP ${name} failed: ${(result.reasons ?? []).join(', ') || 'unknown failure'}`);
    }
    await finishRun(run, true);
    return result.value;
  } catch (error) {
    await finishRun(run, false).catch(() => undefined);
    throw error;
  }
}

async function callTool(name, args) {
  if (name === 'harness_up') {
    const current = await upProfile(paths, { fresh: args.fresh === true, live: args.live === true, withRemote: args.withRemote === true });
    return Object.fromEntries(Object.entries(current).filter(([key]) => key !== 'token'));
  }
  if (name === 'harness_health') {
    const current = await instance(false);
    return recordTool('harness_health', current, async () => ({
      health: await harnessRequest(current, 'GET', '/health'),
      state: await harnessRequest(current, 'GET', '/state'),
    }));
  }
  const current = await instance();
  if (name === 'harness_api') {
    return recordTool('harness_api', current, async (errors) => {
      const { value, errors: cdpErrors } = await withCdp(current, (page) => callApi(page, args.method, args.args ?? []));
      errors.push(...cdpErrors);
      return value;
    });
  }
  if (name === 'harness_snap') {
    return recordTool('harness_snap', current, async (errors) => {
      const { value, errors: cdpErrors } = await withCdp(current, async (page) => {
        const registry = await createUidRegistry();
        const currentSnapshot = await snapshot(page, registry, { targetUid: args.targetUid });
        if (!args.query) return currentSnapshot;
        return searchCurrentSnapshot(currentSnapshot, args.query);
      });
      errors.push(...cdpErrors);
      return value;
    });
  }
  if (name === 'harness_act_layout') {
    return recordTool(`harness_${args.action}`, current, async (errors) => {
      const { value, errors: cdpErrors } = await withCdp(current, async (page) => {
        if (args.action === 'layout') return layoutLint(page, args.selector);
        const registry = await createUidRegistry();
        const currentSnapshot = await snapshot(page, registry);
        return act(page, registry, currentSnapshot.backendByKey, args.action, args.args ?? []);
      });
      errors.push(...cdpErrors);
      if (args.action === 'layout' && value?.blind === true) {
        throw new Error(`Layout scan blind (${value.reason ?? 'unknown'}); refusing to report success`);
      }
      if (args.action === 'layout' && value?.ok === false) {
        throw new Error('Layout scan reported violations');
      }
      return value;
    });
  }
  throw new Error(`Unknown tool: ${name}`);
}

async function handleLine(line) {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  const id = message.id;
  try {
    if (message.method === 'initialize') {
      respond({ jsonrpc: '2.0', id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'cyberslots-dev-harness', version: '1.0.0' } } });
      return;
    }
    if (message.method === 'notifications/initialized') return;
    if (message.method === 'tools/list') {
      respond({ jsonrpc: '2.0', id, result: { tools } });
      return;
    }
    if (message.method === 'tools/call') {
      const value = await callTool(message.params?.name, message.params?.arguments ?? {});
      respond({ jsonrpc: '2.0', id, result: { content: [{ type: 'text', text: JSON.stringify(value ?? null, null, 2) }] } });
      return;
    }
    if (id !== undefined) respond({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${message.method}` } });
  } catch (error) {
    if (id !== undefined) respond({ jsonrpc: '2.0', id, error: { code: -32000, message: errorMessage(error) } });
  }
}

const reader = createInterface({ input: process.stdin, crlfDelay: Infinity });
let pending = Promise.resolve();
reader.on('line', (line) => {
  pending = pending.then(() => handleLine(line)).catch((error) => {
    console.error('[harness-mcp]', errorMessage(error));
  });
});

function respond(value) {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}
