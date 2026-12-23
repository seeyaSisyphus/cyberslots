import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { ENGINE_TIER } from '../src/shared/engineTiers';

import {
  ASK_UI_REQUEST_COUNTEREXAMPLE,
  ENGINE_PROTOCOL_ROOTS,
  UNSUPPORTED_PROTOCOL_ENGINES,
  assertFullEngineCoverage,
  buildProtocolReport,
  classifyCausality,
  diffJsonSchema,
  diffRustExperimental,
  diffRustFeatureSpecs,
  diffTextBlob,
  diffTsLifecycle,
  extractRustExperimentalAnnotations,
  extractRustFeatureSpecs,
  isLifecycleField,
  parseArgs,
  stripRustComments,
  stripSchemaText,
} from './engine-protocol-diff.mjs';

const dirs: string[] = [];

function dir(): string {
  const path = mkdtempSync(join(tmpdir(), 'protocol-diff-'));
  dirs.push(path);
  return path;
}

afterEach(() => {
  for (const path of dirs.splice(0)) rmSync(path, { recursive: true, force: true });
});

const schema = (overrides: Record<string, unknown> = {}): any => ({
  type: 'object',
  $defs: {
    AskUiRequest: {
      type: 'object',
      required: ['a', 'b'],
      properties: {
        a: { type: 'string' },
        b: { type: 'number' },
      },
    },
  },
  ...overrides,
});

describe('engine-protocol-diff 结构判据（S1）', () => {
  it('只改 description/title/examples → structural=false（文本不得当结构）', () => {
    const before = schema();
    const after = schema({
      $defs: {
        AskUiRequest: {
          type: 'object',
          required: ['a', 'b'],
          description: 'rewritten words',
          properties: {
            a: { type: 'string', description: 'new words', examples: ['x'] },
            b: { type: 'number', title: 'renamed title' },
          },
        },
      },
    });
    const diff = diffJsonSchema(before, after);
    expect(diff.structural).toBe(false);
    expect(diff.schemaDelta.requiredRemoved).toEqual([]);
    expect(diff.schemaDelta.propertiesAdded).toEqual([]);
  });

  it('删除 required 项 → structural=true 且命中 requiredRemoved', () => {
    const after = schema();
    after.$defs.AskUiRequest.required = ['a'];
    const diff = diffJsonSchema(schema(), after);
    expect(diff.structural).toBe(true);
    expect(diff.schemaDelta.requiredRemoved).toEqual(['$defs.AskUiRequest.required:b']);
  });

  it('新增 required / 属性 / 类型变化都命中对应 delta', () => {
    const added = schema();
    added.$defs.AskUiRequest.required = ['a', 'b', 'c'];
    expect(diffJsonSchema(schema(), added).schemaDelta.requiredAdded).toEqual([
      '$defs.AskUiRequest.required:c',
    ]);

    const propertyAdded = schema();
    propertyAdded.$defs.AskUiRequest.properties.c = { type: 'boolean' };
    const propertyDiff = diffJsonSchema(schema(), propertyAdded);
    expect(propertyDiff.structural).toBe(true);
    expect(propertyDiff.schemaDelta.propertiesAdded).toContain(
      '$defs.AskUiRequest.properties.c',
    );

    const typed = schema();
    typed.$defs.AskUiRequest.properties.a.type = 'number';
    const typeDiff = diffJsonSchema(schema(), typed);
    expect(typeDiff.structural).toBe(true);
    expect(typeDiff.schemaDelta.typeChanged).toHaveLength(1);
  });

  it('$defs 增删计数', () => {
    const added = schema();
    added.$defs.Extra = { type: 'object' };
    expect(diffJsonSchema({ type: 'object', $defs: {} }, added).schemaDelta.defsAdded).toBe(2);

    const removed = schema();
    removed.$defs = {};
    expect(diffJsonSchema(schema(), removed).schemaDelta.defsRemoved).toBe(1);
    expect(diffJsonSchema(schema(), removed).structural).toBe(true);
  });

  it('stripSchemaText 递归剥文本字段（含 examples 数组）', () => {
    expect(
      stripSchemaText({
        description: 'x',
        title: 'y',
        examples: [1],
        properties: { a: { description: 'z', type: 'string' } },
      }),
    ).toEqual({ properties: { a: { type: 'string' } } });
  });

  it('TS blob：只报逐字节相同与变更行数', () => {
    expect(diffTextBlob('a\nb\n', 'a\nb\n')).toEqual({ identical: true, changedLines: 0 });
    expect(diffTextBlob('a\nb\n', 'a\nc\n')).toEqual({ identical: false, changedLines: 1 });
    expect(diffTextBlob('a\n', 'a\nb\n').changedLines).toBe(1);
  });

  it('报告自带 notSufficient:true 与 AskUiRequest 反例指针', () => {
    const report = buildProtocolReport({
      engine: 'omp',
      from: 'v18.14.0',
      to: 'v18.18.6',
      files: [
        {
          path: 'rpc-wire.schema.json',
          kind: 'json',
          status: 'changed',
          oldContent: JSON.stringify(schema()),
          newContent: JSON.stringify(schema()),
        },
      ],
    });
    expect(report.notSufficient).toBe(true);
    expect(report.counterexample).toBe(ASK_UI_REQUEST_COUNTEREXAMPLE);
    expect(report.counterexample).toContain('AskUiRequest');
    // 结构相同时也不能推出“无影响”：supported 仍为 true，但结论只到「不是版本导致」。
    expect(report.structural).toBe(false);
  });

  it('classifyCausality：schema 平 + 运行期变必须是 runtime-only（不得 none）', () => {
    expect(classifyCausality({ structural: false, censusChanged: true })).toBe('runtime-only');
    expect(classifyCausality({ structural: true, censusChanged: true })).toBe('version-and-runtime');
    expect(classifyCausality({ structural: true, censusChanged: false })).toBe('version-caused');
    expect(classifyCausality({ structural: false, censusChanged: false })).toBe('none');
  });

  it('只声明根：kimi/omp/codex；其余 5 个引擎显式 unsupported，不重不漏覆盖 8 引擎', () => {
    expect(Object.keys(ENGINE_PROTOCOL_ROOTS).sort()).toEqual(['codex', 'kimi', 'omp']);
    for (const [engine, declaration] of Object.entries(ENGINE_PROTOCOL_ROOTS)) {
      expect(declaration.roots.length, `${engine} 未声明协议产物根`).toBeGreaterThan(0);
      expect(declaration.repo).toBeTruthy();
    }
    for (const engine of ['antigravity', 'claude', 'dsh', 'opencode', 'pi']) {
      expect((UNSUPPORTED_PROTOCOL_ENGINES as Record<string, string>)[engine]).toBeTruthy();
    }
    const allEngines = Object.keys(ENGINE_TIER);
    expect(() =>
      assertFullEngineCoverage(ENGINE_PROTOCOL_ROOTS, UNSUPPORTED_PROTOCOL_ENGINES, allEngines),
    ).not.toThrow();
    const withoutPi = { ...UNSUPPORTED_PROTOCOL_ENGINES } as Record<string, string>;
    delete withoutPi.pi;
    expect(() => assertFullEngineCoverage(ENGINE_PROTOCOL_ROOTS, withoutPi, allEngines)).toThrow(/pi/);
    expect(() =>
      assertFullEngineCoverage(
        ENGINE_PROTOCOL_ROOTS,
        { ...UNSUPPORTED_PROTOCOL_ENGINES, kimi: 'dup' },
        allEngines,
      ),
    ).toThrow(/kimi/);
  });

  it('参数解析与错误分支', () => {
    expect(
      parseArgs(['--engine', 'kimi', '--from', 'a', '--to', 'b', '--engines-root', '/tmp/e']),
    ).toMatchObject({ engine: 'kimi', from: 'a', to: 'b', enginesRoot: '/tmp/e' });
    expect(() => parseArgs(['--engine'])).toThrow(/缺少值/);
    expect(() => parseArgs(['--wat'])).toThrow(/未知参数/);
  });
});

describe('engine-protocol-diff TS/ArkType 生命周期提取', () => {
  const framesBase = [
    'export const frameDefs = {',
    `  ReadyEvent: doc({ type: "'ready'", "protocolVersion?": "number.integer" }, "First frame after startup."),`,
    '  SubagentLifecyclePayload: {',
    '    id: "string",',
    '    "detached?": doc("boolean", "The subagent runs as a detached background job."),',
    '  },',
    '  SelectUiRequest: {',
    `    type: UI, id: "string", method: "'select'",`,
    '    "timeout?": "number.integer",',
    '  },',
    `  AskUiRequest: doc({ type: UI, id: "string", method: "'ask'", questions: "AskQuestion[]", "timeout?": "number.integer" }, "Every question of one extension ui.askDialog call."),`,
    '} satisfies WireDefs;',
    '',
  ].join('\n');

  it('普通对象字面量 frameDefs：detached/timeout 增删、类型与 required 变化', () => {
    const removed = diffTsLifecycle(framesBase, framesBase.replace(/    "detached\?"[^\n]*\n/, ''));
    expect(removed).toEqual([
      {
        path: 'frameDefs.SubagentLifecyclePayload.detached',
        before: 'optional:boolean',
        after: '<absent>',
      },
    ]);

    const added = diffTsLifecycle(framesBase.replace(/    "detached\?"[^\n]*\n/, ''), framesBase);
    expect(added).toEqual([
      {
        path: 'frameDefs.SubagentLifecyclePayload.detached',
        before: '<absent>',
        after: 'optional:boolean',
      },
    ]);

    const retyped = diffTsLifecycle(
      framesBase,
      framesBase.replace('"boolean", "The subagent runs', '"string", "The subagent runs'),
    );
    expect(retyped).toEqual([
      {
        path: 'frameDefs.SubagentLifecyclePayload.detached',
        before: 'optional:boolean',
        after: 'optional:string',
      },
    ]);

    const required = diffTsLifecycle(
      framesBase,
      framesBase.replace('"detached?":', '"detached":'),
    );
    expect(required[0]).toMatchObject({
      path: 'frameDefs.SubagentLifecyclePayload.detached',
      after: 'required:boolean',
    });

    const timeoutTypes = diffTsLifecycle(
      framesBase,
      framesBase.replaceAll('"timeout?": "number.integer"', '"timeout?": "string"'),
    );
    expect(timeoutTypes.map((change) => change.path).sort()).toEqual([
      'frameDefs.AskUiRequest.timeout',
      'frameDefs.SelectUiRequest.timeout',
    ]);
    for (const change of timeoutTypes) {
      expect(change).toMatchObject({
        before: 'optional:number.integer',
        after: 'optional:string',
      });
    }
  });

  it('doc(...) 文案、.describe 文案、注释与字符串示例都不算结构', () => {
    expect(
      diffTsLifecycle(
        framesBase,
        framesBase
          .replace('The subagent runs as a detached background job.', 'Rewritten doc text.')
          .replace('Every question of one extension ui.askDialog call.', 'Rewritten doc text.'),
      ),
    ).toEqual([]);

    const withComment = diffTsLifecycle(
      framesBase,
      `/** "detached?: string" 只是注释里的例子 */\n${framesBase}`,
    );
    expect(withComment).toEqual([]);

    const stringExample = 'const examples = ["detached?: boolean", "timeout?: number"];\n';
    expect(
      diffTsLifecycle(
        stringExample,
        stringExample.replace('detached?: boolean', 'detached?: string'),
      ),
    ).toEqual([]);
  });

  it('运行时结果对象 / 普通常量不是 schema，不得强写成 lifecycle', () => {
    const before = [
      'function runBash() {',
      '  const details: BashToolDetails = { async: { state: "running", jobId } };',
      '  return details;',
      '}',
      'const defaults = { timeout: 30 };',
      '',
    ].join('\n');
    const after = before.replace('state: "running"', 'state: "done"').replace('timeout: 30', 'timeout: 60');
    expect(diffTsLifecycle(before, after)).toEqual([]);
  });

  it('once(() => type(...)) 与 doc(type, ...) 包装也能抽真实 timeout 变化', () => {
    const onceBase = [
      'const getComputerParamsSchema = once(() =>',
      '  type({',
      `    action: "'run'",`,
      '    "timeout?": type("number").describe("run budget in seconds"),',
      `    "+": "reject",`,
      '  })',
      `    .or({ action: "'call'", "timeout?": type("number").describe("run budget in seconds"), "+": "reject" })`,
      `    .or({ action: "'capabilities'", "+": "reject" }),`,
      ');',
      '',
    ].join('\n');

    expect(
      diffTsLifecycle(onceBase, onceBase.replace(/run budget in seconds/g, 'rewritten budget words')),
    ).toEqual([]);
    expect(diffTsLifecycle(onceBase, onceBase.replace('type("number")', 'type("string")'))).toEqual([
      {
        path: 'getComputerParamsSchema.action=run.timeout',
        before: 'optional:number',
        after: 'optional:string',
      },
    ]);
    expect(
      diffTsLifecycle(onceBase, onceBase.replace(/    "timeout\?"[^\n]*\n/, ''))[0],
    ).toMatchObject({
      path: 'getComputerParamsSchema.action=run.timeout',
      after: '<absent>',
    });
    expect(
      diffTsLifecycle(
        onceBase,
        onceBase.replace(
          `{ action: "'capabilities'", "+": "reject" }`,
          `{ action: "'capabilities'", "timeout?": type("boolean"), "+": "reject" }`,
        ),
      ),
    ).toEqual([
      {
        path: 'getComputerParamsSchema.action=capabilities.timeout',
        before: '<absent>',
        after: 'optional:boolean',
      },
    ]);

    const docWrappedBase = [
      'const bashSchema = doc(',
      '  type({',
      '    command: "string",',
      '    "timeout?": type("number").describe("seconds to wait"),',
      '  }),',
      '  "bash tool definition",',
      ');',
      '',
    ].join('\n');
    expect(
      diffTsLifecycle(
        docWrappedBase,
        docWrappedBase
          .replace('seconds to wait', 'rewritten words')
          .replace('bash tool definition', 'rewritten'),
      ),
    ).toEqual([]);
    expect(
      diffTsLifecycle(docWrappedBase, docWrappedBase.replace('type("number")', 'type("string")')),
    ).toEqual([
      {
        path: 'bashSchema.timeout',
        before: 'optional:number',
        after: 'optional:string',
      },
    ]);
  });

  it('LIFECYCLE_FIELD_RE 必须覆盖 detached/timeout（收窄成 background|async 会红）', () => {
    for (const name of [
      'background',
      'detached',
      'async',
      'timeout',
      'timeoutMs',
      'detachedAt',
      'run_in_background',
      'waitMsBeforeAsync',
    ]) {
      expect(isLifecycleField(name), name).toBe(true);
    }
    expect(isLifecycleField('question')).toBe(false);
  });
});

describe('engine-protocol-diff $ref 与 fail-closed', () => {
  it('生命周期字段 $ref 解析目标类型：目标 boolean→string 必须报类型变化', () => {
    const before = {
      type: 'object',
      $defs: {
        AskUiRequest: {
          type: 'object',
          required: ['timeout'],
          properties: { timeout: { $ref: '#/$defs/TimeoutMs' } },
        },
        TimeoutMs: { type: 'number' },
      },
    };
    const after = JSON.parse(JSON.stringify(before));
    after.$defs.TimeoutMs.type = 'string';
    const diff = diffJsonSchema(before, after);
    expect(diff.lifecycleChanges).toEqual([
      {
        path: '$defs.AskUiRequest.properties.timeout',
        before: 'required:ref:#/$defs/TimeoutMs(number)',
        after: 'required:ref:#/$defs/TimeoutMs(string)',
      },
    ]);
  });

  it('$ref 目标内部变化（标签不变）→ REVIEW fail-closed，且不伪造 lifecycleChanges', () => {
    const before = {
      type: 'object',
      $defs: {
        AskUiRequest: {
          type: 'object',
          required: ['timeout'],
          properties: { timeout: { $ref: '#/$defs/TimeoutPolicy' } },
        },
        TimeoutPolicy: { type: 'object', properties: { value: { type: 'number' } } },
      },
    };
    const after = JSON.parse(JSON.stringify(before));
    after.$defs.TimeoutPolicy.properties.value.type = 'string';
    const diff = diffJsonSchema(before, after);
    expect(diff.structural).toBe(true);
    expect(diff.lifecycleChanges).toEqual([]);
    expect(diff.reviewEvidence).toEqual([
      {
        path: '$defs.AskUiRequest.properties.timeout',
        reason: 'ref-target-changed',
        before: '#/$defs/TimeoutPolicy',
        after: '#/$defs/TimeoutPolicy',
      },
    ]);

    const report = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'rpc-wire.schema.json',
          kind: 'json',
          status: 'changed',
          oldContent: JSON.stringify(before),
          newContent: JSON.stringify(after),
        },
      ],
    });
    expect(report.structural).toBe(true);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.review).toMatchObject({ verdict: 'REVIEW', failClosed: true });
  });

  it('相关文件增删：新增文件里的 lifecycle 字段必须 REVIEW（含内容不可读时 fail-closed）', () => {
    const addedJson = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'schema/NewTimeout.json',
          kind: 'json',
          status: 'added',
          newContent: JSON.stringify({
            type: 'object',
            properties: { timeout: { type: 'number' } },
          }),
        },
      ],
    });
    expect(addedJson.lifecycleChanges).toEqual([
      {
        file: 'schema/NewTimeout.json',
        path: 'properties.timeout',
        before: '<absent>',
        after: 'optional:number',
      },
    ]);
    expect(addedJson.review).toMatchObject({ verdict: 'REVIEW' });

    const addedText = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'tools/timeout-policy.ts',
          kind: 'text',
          status: 'added',
          newContent: 'export interface TimeoutPolicy {\n  timeout?: number;\n}\n',
        },
      ],
    });
    expect(addedText.lifecycleChanges).toEqual([
      {
        file: 'tools/timeout-policy.ts',
        path: 'TimeoutPolicy.timeout',
        before: '<absent>',
        after: 'optional:number',
      },
    ]);
    expect(addedText.review).toMatchObject({ verdict: 'REVIEW' });

    const pathOnly = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [{ path: 'tools/timeout-policy.ts', kind: 'text', status: 'added' }],
    });
    expect(pathOnly.review).toMatchObject({ verdict: 'REVIEW', failClosed: true });
  });

  it('structural=true 但抽不出前后态、变更行含 lifecycle 声明 → fail-closed REVIEW', () => {
    const classBefore = 'export class Runner {\n  timeout?: number;\n}\n';
    const classAfter = classBefore.replace('timeout?: number', 'timeout?: string');
    const report = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'schema/unrelated.json',
          kind: 'json',
          status: 'changed',
          oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
          newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
        },
        {
          path: 'tools/runner.ts',
          kind: 'text',
          status: 'changed',
          oldContent: classBefore,
          newContent: classAfter,
        },
      ],
    });
    expect(report.structural).toBe(true);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.reviewEvidence).toEqual([
      {
        file: 'tools/runner.ts',
        path: 'tools/runner.ts',
        reason: 'lifecycle-declaration-changed',
      },
    ]);
    expect(report.review).toMatchObject({ verdict: 'REVIEW', failClosed: true });
  });

  it('字符串示例 / 注释行不参与 fail-closed 证据', () => {
    const before = 'export const examples = [\n  "timeout?: number",\n];\n/*\ntimeout?: number\n*/\n';
    const after = before.replaceAll('timeout?: number', 'timeout?: string');
    const report = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'schema/unrelated.json',
          kind: 'json',
          status: 'changed',
          oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
          newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
        },
        {
          path: 'tools/examples.ts',
          kind: 'text',
          status: 'changed',
          oldContent: before,
          newContent: after,
        },
      ],
    });
    expect(report.structural).toBe(true);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.reviewEvidence).toEqual([]);
    expect(report.review).toMatchObject({ verdict: 'CLEAR', failClosed: false });
  });

  it('普通无关结构变化 → CLEAR，且不得写进 lifecycleChanges / reviewEvidence', () => {
    const report = buildProtocolReport({
      engine: 'omp',
      from: 'v1',
      to: 'v2',
      files: [
        {
          path: 'schema/unrelated.json',
          kind: 'json',
          status: 'changed',
          oldContent: JSON.stringify({ type: 'object', properties: { a: { type: 'string' } } }),
          newContent: JSON.stringify({ type: 'object', properties: { a: { type: 'number' } } }),
        },
      ],
    });
    expect(report.structural).toBe(true);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.reviewEvidence).toEqual([]);
    expect(report.review).toMatchObject({ verdict: 'CLEAR', failClosed: false });
  });
});

describe('engine-protocol-diff CLI', () => {
  const script = join(process.cwd(), 'scripts', 'engine-protocol-diff.mjs');

  it('--selftest 通过', () => {
    const out = execFileSync(process.execPath, [script, '--selftest'], { encoding: 'utf8' });
    expect(out).toContain('selftest 通过');
  });

  it('协议产物根不存在 → 非 0 且明示 unsupported（不得静默“无变化”）', () => {
    let status = 0;
    let stderr = '';
    try {
      execFileSync(
        process.execPath,
        [script, '--engine', 'kimi', '--from', 'a', '--to', 'b', '--engines-root', dir()],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      status = (err as { status?: number }).status ?? 0;
      stderr = String((err as { stderr?: string }).stderr ?? '');
    }
    expect(status).not.toBe(0);
    expect(stderr).toContain('unsupported');
  });

  it('未声明协议产物根的引擎 → 非 0 + unsupported', () => {
    let status = 0;
    let stderr = '';
    try {
      execFileSync(process.execPath, [script, '--engine', 'dsh', '--from', 'a', '--to', 'b'], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
    } catch (err) {
      status = (err as { status?: number }).status ?? 0;
      stderr = String((err as { stderr?: string }).stderr ?? '');
    }
    expect(status).not.toBe(0);
    expect(stderr).toContain('unsupported');
  });

  it('$ref 目标内部变化 → REVIEW fail-closed 且 exit 1（不得静默 exit 0）', () => {
    const enginesRoot = dir();
    const repo = join(enginesRoot, 'oh-my-pi');
    const wireDir = join(repo, 'packages', 'coding-agent', 'src', 'modes', 'rpc', 'wire');
    mkdirSync(wireDir, { recursive: true });
    const gitRun = (args: string[]): string =>
      execFileSync(
        'git',
        [
          '-C',
          repo,
          '-c',
          'user.name=protocol-diff-test',
          '-c',
          'user.email=test@example.invalid',
          ...args,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
    execFileSync('git', ['-C', repo, 'init', '-q'], { stdio: 'ignore' });
    const before = {
      type: 'object',
      $defs: {
        AskUiRequest: {
          type: 'object',
          required: ['timeout'],
          properties: { timeout: { $ref: '#/$defs/TimeoutPolicy' } },
        },
        TimeoutPolicy: { type: 'object', properties: { value: { type: 'number' } } },
      },
    };
    writeFileSync(join(wireDir, 'rpc-wire.schema.json'), JSON.stringify(before));
    gitRun(['add', '-A']);
    gitRun(['commit', '-q', '-m', 'before']);
    const after = JSON.parse(JSON.stringify(before));
    after.$defs.TimeoutPolicy.properties.value.type = 'string';
    writeFileSync(join(wireDir, 'rpc-wire.schema.json'), JSON.stringify(after));
    gitRun(['add', '-A']);
    gitRun(['commit', '-q', '-m', 'after']);

    let status = 0;
    let stdout = '';
    let stderr = '';
    try {
      execFileSync(
        process.execPath,
        [script, '--engine', 'omp', '--from', 'HEAD~1', '--to', 'HEAD', '--engines-root', enginesRoot, '--json'],
        { encoding: 'utf8', stdio: 'pipe' },
      );
    } catch (err) {
      status = (err as { status?: number }).status ?? 0;
      stdout = String((err as { stdout?: string }).stdout ?? '');
      stderr = String((err as { stderr?: string }).stderr ?? '');
    }
    expect(status).toBe(1);
    expect(stdout).toContain('"verdict": "REVIEW"');
    expect(stdout).toContain('"failClosed": true');
    expect(stderr).toContain('fail-closed');
  });
});

describe('engine-protocol-diff Rust #[experimental] 与 FeatureSpec 提取（Codex）', () => {
  it('stripRustComments 安全跳过生命周期与 raw 字符串并剥离嵌套块注释', () => {
    const src = [
      "fn f<'a>(x: &'a str) -> &'static str {",
      "  let quote = '\"';",
      '  /* outer /* nested #[experimental("nested/ignored")] */ still comment */',
      '  // #[experimental("line/ignored")]',
      '  let _raw = r#"/* keep me */ #[experimental("in_raw")]"#;',
      '  let _str = "#[experimental(\\"in_str\\")]";',
      '  "ok"',
      '}',
      '#[experimental("turn/settings/update",)]',
      'enum ClientRequest {}',
    ].join('\n');
    const stripped = stripRustComments(src);
    expect(stripped).not.toContain('nested/ignored');
    expect(stripped).not.toContain('line/ignored');
    expect(stripped).toContain('r#"/* keep me */ #[experimental("in_raw")]"#');
    expect(extractRustExperimentalAnnotations(src)).toEqual(['turn/settings/update']);
  });

  it('diffRustExperimental 忽略宏参数并准确检出新增与转正/移除的实验性方法', () => {
    const before = [
      'macro_rules! m { (#[experimental($reason:expr)] => $w:literal) => {}; }',
      '#[experimental("thread/settings/update")]',
      '#[experimental("turn/settings/update")]',
      'enum Req {}',
    ].join('\n');
    const after = [
      'macro_rules! m { (#[experimental($reason:expr)] => $w:literal) => {}; }',
      '#[experimental("thread/settings/update")]',
      '#[experimental("thread/metadata/list")]',
      'enum Req {}',
    ].join('\n');
    expect(diffRustExperimental(before, after)).toEqual({
      added: ['thread/metadata/list'],
      removed: ['turn/settings/update'],
    });
  });

  it('extractRustFeatureSpecs 与 diffRustFeatureSpecs 支持多行 Stage::Experimental 并精准识别 promoted', () => {
    const before = [
      'const FEATURES: &[FeatureSpec] = &[',
      '    FeatureSpec {',
      '        id: Feature::StepModelSwitching,',
      '        key: "step_model_switching",',
      '        stage: Stage::UnderDevelopment,',
      '        default_enabled: false,',
      '    },',
      '    FeatureSpec {',
      '        id: Feature::Multi,',
      '        key: "multi_exp",',
      '        stage: Stage::Experimental {',
      '            name: "Multi {brace}",',
      '            menu_description: "fake default_enabled: true and key: \\"hijack\\"",',
      '        },',
      '        default_enabled: false,',
      '    },',
      '];',
    ].join('\n');
    const after = before
      .replace(
        'stage: Stage::UnderDevelopment,\n        default_enabled: false,',
        'stage: Stage::Stable,\n        default_enabled: true,',
      )
      .replace(
        'default_enabled: false,\n    },\n];',
        'default_enabled: false,\n    },\n    FeatureSpec {\n        id: Feature::Wip,\n        key: "new_wip",\n        stage: Stage::UnderDevelopment,\n        default_enabled: false,\n    },\n];',
      );
    const parsedBefore = extractRustFeatureSpecs(before);
    expect(parsedBefore.get('step_model_switching')).toEqual({
      key: 'step_model_switching',
      stage: 'under-development',
      defaultEnabled: false,
    });
    expect(parsedBefore.get('multi_exp')).toEqual({
      key: 'multi_exp',
      stage: 'experimental',
      defaultEnabled: false,
    });

    const diff = diffRustFeatureSpecs(before, after);
    expect(diff).toEqual([
      {
        key: 'new_wip',
        status: 'added',
        before: '<absent>',
        after: 'under-development(false)',
        promoted: false,
      },
      {
        key: 'step_model_switching',
        status: 'changed',
        before: 'under-development(false)',
        after: 'stable(true)',
        promoted: true,
      },
    ]);

    const report = buildProtocolReport({
      engine: 'codex',
      from: 'rust-v0.177.4',
      to: 'rust-v0.180.0',
      files: [
        {
          path: 'codex-rs/features/src/lib.rs',
          kind: 'rust',
          status: 'changed',
          oldContent: before,
          newContent: after,
        },
      ],
    });
    expect(report.structural).toBe(true);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.featureFlagChanges).toHaveLength(2);
    expect(report.featureFlagChanges.find((c: { key: string }) => c.key === 'step_model_switching')?.promoted).toBe(true);
  });

  it('Rust 文件即使包含 timeout 字段也不走 TS 生命周期误报', () => {
    const before = 'pub struct Opts { pub timeout: Option<u64> }\n';
    const after = 'pub struct Opts { pub timeout: Option<u128> }\n';
    const report = buildProtocolReport({
      engine: 'codex',
      from: 'v1',
      to: 'v2',
      files: [{ path: 'codex-rs/app-server-protocol/src/protocol/v2.rs', kind: 'rust', status: 'changed', oldContent: before, newContent: after }],
    });
    expect(report.structural).toBe(false);
    expect(report.lifecycleChanges).toEqual([]);
    expect(report.review.verdict).toBe('CLEAR');
  });
});
