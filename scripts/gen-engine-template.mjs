#!/usr/bin/env node
/**
 * 引擎脚手架生成器（Engine Template Generator）
 *
 * 用途：降低新引擎接入成本 —— 生成一个**类型可编译**的适配器骨架，把
 * 「接入新引擎」的起点从「抄一个适配器再改」降到「填空 TODO」。
 *
 * 用法：
 *   node scripts/gen-engine-template.mjs <EngineName> [--out <dir>]
 *
 * 产出（默认）：src/main/engine/<id>/<Pascal>Adapter.ts
 *   · 仓库根由 import.meta.url 推导，不写死任何机器绝对路径；
 *   · --out <dir>：写到指定目录（不存在则创建；**已存在一律拒绝**，避免覆盖手写实现）；
 *   · 相对导入按 out 目录深度计算，生成物落到仓库外也能解析到 EngineAdapter / killTree / logger；
 *   · 生成物只依赖 @shared 类型、EngineAdapter 接缝、killTree 与 logger，
 *     不 import electron / SessionManager / 任何具体引擎适配器。
 *
 * 纪律：本文件是纯字符串模板（只引 node 内置模块）。改模板后必须跑：
 *   node --check scripts/gen-engine-template.mjs
 *   npx vitest run test/genEngineTemplate.test.ts
 */

import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

/** 仓库根：本脚本位于 scripts/，上一级即仓库根。 */
const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const ENGINE_DIR = join(REPO_ROOT, 'src', 'main', 'engine');
const ADAPTER_PATH = join(ENGINE_DIR, 'EngineAdapter');
const IR_PATH = join(ENGINE_DIR, 'ir', 'index');
const KILL_TREE_PATH = join(ENGINE_DIR, 'killTree');
const LOGGER_PATH = join(REPO_ROOT, 'src', 'main', 'log', 'logger');

const USAGE = `用法：node scripts/gen-engine-template.mjs <EngineName> [--out <dir>]

  <EngineName>   引擎名（如 MyEngine / my-engine；结尾的 Adapter 会被去掉，避免 XAdapterAdapter）
  --out <dir>    输出目录（默认 src/main/engine/<id>/）；目录已存在时拒绝覆盖

示例：
  node scripts/gen-engine-template.mjs MyEngine
  node scripts/gen-engine-template.mjs MyEngine --out /tmp/myengine
`;

main();

function main() {
  let parsed;
  try {
    parsed = parseArgs(process.argv.slice(2));
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  if (parsed.help) {
    process.stdout.write(USAGE);
    return;
  }
  if (!parsed.engineName) {
    process.stderr.write(USAGE);
    process.exitCode = 1;
    return;
  }

  let base;
  try {
    base = toPascalBase(parsed.engineName);
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n\n${USAGE}`);
    process.exitCode = 1;
    return;
  }
  const engineId = base.toLowerCase();
  const adapterName = `${base}Adapter`;
  const outDir = parsed.out ? resolve(process.cwd(), parsed.out) : join(ENGINE_DIR, engineId);

  if (existsSync(outDir)) {
    process.stderr.write(
      `✗ 输出目录已存在，拒绝覆盖：${displayPath(outDir)}\n` +
        '  如需重新生成，请先手动移走该目录（生成器不删除、不覆盖任何既有文件）。\n',
    );
    process.exitCode = 1;
    return;
  }

  let source;
  try {
    source = buildAdapterSource({
      base,
      engineId,
      adapterImport: toImportPath(outDir, ADAPTER_PATH),
      irImport: toImportPath(outDir, IR_PATH),
      killTreeImport: toImportPath(outDir, KILL_TREE_PATH),
      loggerImport: toImportPath(outDir, LOGGER_PATH),
    });
  } catch (err) {
    process.stderr.write(`✗ ${err.message}\n`);
    process.exitCode = 1;
    return;
  }

  mkdirSync(outDir, { recursive: true });
  const filePath = join(outDir, `${adapterName}.ts`);
  writeFileSync(filePath, source, 'utf-8');

  process.stdout.write(`✅ 已生成 ${displayPath(filePath)}\n`);
  process.stdout.write('   下一步：清零骨架里的 TODO，并补该引擎的定向单测。\n');
}

/**
 * 解析命令行参数。
 * 只认一个位置参数（引擎名）与 --out；未知参数直接报错，避免静默忽略拼写错误。
 */
function parseArgs(argv) {
  const parsed = { engineName: '', out: '', help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      parsed.help = true;
      return parsed;
    }
    if (arg === '--out') {
      const value = argv[i + 1];
      if (!value || value.startsWith('-')) throw new Error('--out 需要一个目录参数');
      parsed.out = value;
      i += 1;
      continue;
    }
    if (arg.startsWith('--out=')) {
      const value = arg.slice('--out='.length);
      if (!value) throw new Error('--out 需要一个目录参数');
      parsed.out = value;
      continue;
    }
    if (arg.startsWith('-')) throw new Error(`未知参数：${arg}`);
    if (parsed.engineName) throw new Error(`只接受一个引擎名，多余参数：${arg}`);
    parsed.engineName = arg;
  }
  return parsed;
}

/**
 * 引擎名 → PascalCase 基名。
 * 结尾的 Adapter 会被去掉：输入 MyEngineAdapter 生成 MyEngineAdapter.ts（而不是
 * MyEngineAdapterAdapter.ts），类名与文件名保持一致。
 */
function toPascalBase(engineName) {
  const parts = String(engineName)
    .split(/[^A-Za-z0-9]+/u)
    .filter(Boolean);
  if (parts.length === 0) throw new Error(`无法从引擎名推导标识：${engineName}`);
  let base = parts.map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join('');
  base = base.replace(/Adapter$/u, '');
  if (!base) throw new Error(`引擎名去掉 Adapter 后为空：${engineName}`);
  if (!/^[A-Za-z][A-Za-z0-9]*$/u.test(base)) {
    throw new Error(`引擎名只能包含字母、数字与分隔符（- _ . 空格）：${engineName}`);
  }
  return base;
}

/** 相对导入路径（posix 分隔）；out 在仓库外时同样成立。 */
function toImportPath(fromDir, targetNoExt) {
  const rel = relative(fromDir, targetNoExt);
  if (isAbsolute(rel)) {
    throw new Error(`输出目录与仓库不在同一盘符，无法生成相对导入：${displayPath(fromDir)}`);
  }
  const spec = rel.split(sep).join('/');
  return spec.startsWith('.') ? spec : `./${spec}`;
}

/** 报告用路径：仓库内显示相对路径，仓库外保留绝对路径。 */
function displayPath(absPath) {
  const rel = relative(REPO_ROOT, absPath).split(sep).join('/');
  return rel && !rel.startsWith('..') ? rel : absPath;
}

/** 生成适配器骨架源码（纯字符串模板，所有路径在生成期算好）。 */
function buildAdapterSource({ base, engineId, adapterImport, irImport, killTreeImport, loggerImport }) {
  const adapterName = `${base}Adapter`;
  return `/**
 * ${adapterName} — ${base} 引擎适配器骨架（由 scripts/gen-engine-template.mjs 生成）。
 *
 * 接入前先读 docs/agents/engine.md 与 engine-onboard 技能。生成物只是**类型可编译**的
 * 起点：所有 TODO 都必须在接入完成前清零；未实现的成员保持显式抛错，不要静默 no-op，
 * 否则 SessionManager 会把失败当成功。
 *
 * 分层约束：
 *  · 构造签名 (opts, emit: EmittedEventSink) 与既有适配器一致：opts 由 SessionManager 装配时下发，
 *    内部统一经 TurnLifecycleKernel + PureWireDecoder 收敛并发射 EngineEvent；
 *  · 解码器只产出 CanonicalFrame（{ kind: "..." }），禁止在适配器内手拼 \`{ type: "turn.ended" | "session.status" | "tool.upsert" }\`；
 *  · 进程生命周期统一走 killTree 的 killEngineTree + awaitEngineTreeExit（跨平台树杀：
 *    热重启必须等旧进程死透，否则旧进程持有的状态文件锁会让新进程启动即败）；
 *  · 日志只走 src/main/log/logger 的 log，禁止直接用 console 表达程序行为。
 */

import type { ChildProcess } from "node:child_process";

import type { PermissionMode } from "@shared/types";

import type { EngineAdapter } from "${adapterImport}";
import {
  TurnLifecycleKernel,
  decodeResult,
  type CanonicalFrame,
  type EmittedEventSink,
  type PureWireDecoder,
} from "${irImport}";
import { awaitEngineTreeExit, killEngineTree } from "${killTreeImport}";
import { log } from "${loggerImport}";

/** 构造参数：由 SessionManager 装配适配器时下发。 */
export interface ${base}Options {
  /** 会话工作目录。 */
  cwd?: string;
  /** 额外环境变量（可能含凭据：只传递，不落日志）。 */
  env?: Record<string, string>;
  /** 握手/单回合的兜底超时（ms）。 */
  timeoutMs?: number;
}

const SCOPE = "engine.${engineId}";

/**
 * 引擎 wire 帧 → Canonical IR（\`{ intents, issues }\`）的无状态解码入口。
 * TODO: 按 ${base} 协议实现；未知帧记 \`issues\`（\`kind: "unknown-frame"\`）而不抛进事件循环。
 */
export const decode${base}WireResult: PureWireDecoder<unknown> = (raw) => {
  void raw;
  const intents: CanonicalFrame[] = [];
  void decodeResult;
  throw new Error("TODO: decode${base}WireResult() 未实现");
  return decodeResult(intents);
};

export class ${adapterName} implements EngineAdapter {
  private readonly opts: ${base}Options;
  private readonly kernel: TurnLifecycleKernel;
  private child: ChildProcess | null = null;

  constructor(opts: ${base}Options, emit: EmittedEventSink) {
    this.opts = opts;
    this.kernel = new TurnLifecycleKernel({
      sessionId: "${engineId}:" + (opts.cwd ?? "."),
      emit,
      toolCardOptions: { getCwd: () => this.opts.cwd ?? "." },
    });
  }

  /** 传输层收到一帧后调用：经 PureWireDecoder 归一，再交由 TurnLifecycleKernel 收敛发射。 */
  handleWireFrame(raw: unknown): void {
    this.kernel.applyDecodeResult(decode${base}WireResult(raw, {}));
  }

  async start(): Promise<{ engineSessionId: string }> {
    // TODO: 拉起/连接 ${base} 并完成握手，返回引擎侧会话 id；状态更新走 kernel.setStatus("idle")。
    log.info(SCOPE, "start 尚未实现", { cwd: this.opts.cwd });
    throw new Error("TODO: ${adapterName}.start() 未实现");
  }

  async prompt(text: string, attachments?: string[], effort?: string): Promise<void> {
    // TODO: 把 text/attachments/effort 编码为 ${base} wire 帧；回合结束再 resolve。
    void text;
    void attachments;
    void effort;
    throw new Error("TODO: ${adapterName}.prompt() 未实现");
  }

  async cancel(): Promise<void> {
    // TODO: 发送中断帧；无在途回合时必须是 no-op（不要 reject）。
    throw new Error("TODO: ${adapterName}.cancel() 未实现");
  }

  async setModel(modelId: string): Promise<void> {
    // TODO: 模型 id 映射到 ${base} 的模型标识；不支持的模型应原样报错。
    void modelId;
    throw new Error("TODO: ${adapterName}.setModel() 未实现");
  }

  async setMode(mode: PermissionMode): Promise<void> {
    // TODO: 权限档映射到 ${base} 原生枚举；单枚举引擎要记住权限档，
    // 退出计划模式时恢复断言，不要把权限档覆写为手动。
    void mode;
    throw new Error("TODO: ${adapterName}.setMode() 未实现");
  }

  async setPlanMode(active: boolean): Promise<void> {
    // TODO: 计划模式是独立开关（与 setMode 的权限轴正交）。
    void active;
    throw new Error("TODO: ${adapterName}.setPlanMode() 未实现");
  }

  answerPermission(requestId: string, optionId?: string | string[], note?: string): void {
    // TODO: 回答权限/提问请求；迟到或未知 requestId 静默忽略（不能抛）。
    void requestId;
    void optionId;
    void note;
    throw new Error("TODO: ${adapterName}.answerPermission() 未实现");
  }

  async dispose(): Promise<void> {
    // 进程生命周期统一走 killTree：killEngineTree 只派单，awaitEngineTreeExit 等死透；
    // 热重启链路（dispose → 立即重 spawn）必须串行等旧进程退出。
    this.kernel.dispose({ settleOpenTurn: false });
    const child = this.child;
    this.child = null;
    if (child) {
      killEngineTree(child);
      await awaitEngineTreeExit(child);
    }
    log.info(SCOPE, "dispose 完成");
  }
}
`;
}
