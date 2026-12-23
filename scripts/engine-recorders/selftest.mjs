/**
 * engine-wire-recorder 离线自检套件（仅合成帧，不启动真实 CLI/模型）。
 */
import { EventEmitter } from 'node:events';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  EngineWireRecorderError,
  ENGINE_NAMES,
  REQUIRED_CHANNELS,
  RecorderErrorCode,
  SANITIZER_POLICY,
  WIRE_CHANNELS,
  assertRequiredChannels,
  engineDefaults,
  wireJsonl,
  writeRecording,
} from './constants.mjs';
import {
  WireRecorder,
  createIsolationPlan,
  defaultPathTokens,
  formHtmlSkeleton,
  sanitizeForWire,
} from './sanitizer.mjs';
import {
  createRecordingOmpTransport,
  installFetchTap,
  installWsTap,
} from './taps.mjs';
import {
  analyzeModelHotSwitchWire,
  assertScenarioOutcome,
  backgroundContinuationProblems,
  backgroundLifecycleProblems,
  bindScenarioAnswerer,
  createScenarioObserver,
  errorDigest,
  runScenario,
} from './observer.mjs';
import {
  extractSanitizedSideChannelSchema,
  findAntigravityChildTranscriptFile,
  readAntigravitySideChannelSchema,
  runPreflightProbe,
} from './engines.mjs';
import { scanText } from '../engine-fixture-privacy-guard.mjs';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function mustNotContain(text, needle, label) {
  assert(!text.includes(needle), `${label} 仍包含敏感/正文片段：${needle}`);
}

/**
 * 合成 HTTP/WS/RPC 帧自检：不构建 bundle、不 import 适配器、绝不触发真实 CLI。
 */
export async function runSelftest(options = {}) {
  const {
    SCENARIO_DEFINITIONS,
    SCENARIO_NAMES,
    defaultScenarioPrompt,
    parseArgs,
    usage,
    runWithRetry,
    recordBatchWithResume,
  } = await import('../engine-wire-recorder.mjs');
  const silent = options.silent === true;
  const results = [];
  const check = async (name, fn) => {
    try {
      await fn();
      results.push({ name, ok: true });
      if (!silent) console.log(`  [PASS] ${name}`);
    } catch (err) {
      results.push({ name, ok: false, error: err });
      if (!silent) console.log(`  [FAIL] ${name} — ${err instanceof Error ? err.message : String(err)}`);
    }
  };
  const tempRoot = mkdtempSync(join(tmpdir(), 'wire-recorder-selftest-'));
  const pathTokens = defaultPathTokens();
  try {
    await check('默认保护：未知字符串一律占位；敏感键/正文/命令/交互/编辑/base64/URL/home 均不落盘且结构保留', () => {
      const image = 'data:image/png;charset=utf-8;base64,' + 'A'.repeat(120);
      const base64url = `${'A'.repeat(16)}-_${'B'.repeat(16)}`;
      const sanitized = sanitizeForWire(
        {
          headers: {
            Authorization: 'Bearer SECRET_AUTH',
            Cookie: 'sid=SECRET_COOKIE',
            'Content-Type': 'application/json; charset=utf-8',
          },
          token: 'SECRET_TOKEN',
          apiKey: 'SECRET_API_KEY',
          accessKeyId: 'SECRET_ACCESS_KEY_ID',
          signature: 'SECRET_SIGNATURE',
          credential: 'SECRET_CREDENTIAL',
          key: 'SECRET_KEY',
          totalTokens: 42,
          prompt: 'SECRET natural language prompt',
          command: 'SECRET rm -rf /tmp/x',
          content: [
            { type: 'text', text: 'SECRET assistant output' },
            { type: 'toolCall', id: 'call_1', toolName: 'write' },
          ],
          image,
          dataUriText: 'data:text/plain,hello',
          base64url,
          interaction: {
            question: 'SECRET question',
            label: 'SECRET label',
            note: 'SECRET note',
            custom: { kind: 'custom', answer: 'SECRET answer' },
          },
          edit: {
            before: 'SECRET before',
            after: 'SECRET after',
            path: join(homedir(), 'edit.txt'),
          },
          goal: { status: 'active', objective: 'SECRET objective' },
          child_agent_id: 'agent-0',
          modelOverride: ['deepseek/deepseek-v4-pro'],
          resolvedModel: 'deepseek/deepseek-v4-pro',
          jobId: 'job_abc123',
          partialArgs: '{"command":"SECRET partial"}',
          intent: 'SECRET intent',
          unknownField: 'SECRET unknown field',
          path: join(homedir(), 'private', 'file.txt'),
          url: 'https://user:SECRET_USERINFO@host.test/a/path?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH',
          baseUrl: 'https://host.test/b?x=SECRET_BASE#SECRET_BASE_HASH',
        },
        { pathTokens },
      );
      const text = JSON.stringify(sanitized);
      for (const secret of [
        'SECRET_AUTH',
        'SECRET_COOKIE',
        'SECRET_TOKEN',
        'SECRET_API_KEY',
        'SECRET_ACCESS_KEY_ID',
        'SECRET_SIGNATURE',
        'SECRET_CREDENTIAL',
        'SECRET_KEY',
        'SECRET natural language prompt',
        'SECRET rm -rf',
        'SECRET assistant output',
        'SECRET question',
        'SECRET label',
        'SECRET note',
        'SECRET answer',
        'SECRET before',
        'SECRET after',
        'SECRET objective',
        'SECRET partial',
        'SECRET intent',
        'SECRET unknown field',
        'SECRET_USERINFO',
        'SECRET_QUERY',
        'SECRET_Q',
        'SECRET_HASH',
        'SECRET_BASE',
        'SECRET_BASE_HASH',
        homedir(),
        image,
        base64url,
      ]) {
        mustNotContain(text, secret, 'wire');
      }
      assert(sanitized.totalTokens === 42, '数值字段 totalTokens 不应被误遮');
      assert(sanitized.content[0].type === 'text', 'content 块的 type 结构应保留');
      assert(sanitized.content[1].type === 'toolCall', 'toolCall 的 type 结构应保留');
      assert(sanitized.content[1].id === 'call_1', '工具调用 id 应保留');
      assert(sanitized.content[1].toolName === 'write', 'toolName 应保留');
      assert(sanitized.interaction.custom.kind === 'custom', '交互 kind 结构应保留');
      assert(sanitized.goal.status === 'active', 'goal.status 枚举应保留');
      assert(sanitized.child_agent_id === 'agent-0', '子代理关联 id 应保留');
      assert(sanitized.modelOverride[0] === 'deepseek/deepseek-v4-pro', '模型标识数组应保留');
      assert(sanitized.resolvedModel === 'deepseek/deepseek-v4-pro', '解析模型标识应保留');
      assert(sanitized.jobId === 'job_abc123', '作业 id 应保留');
      assert(sanitized.headers['Content-Type'] === 'application/json; charset=utf-8', '合法 content-type 应保留');
      assert(sanitized.prompt.startsWith('<text:length='), 'prompt 应为带长度占位');
      assert(sanitized.command.startsWith('<text:length='), 'command 应为带长度占位');
      assert(sanitized.interaction.question.startsWith('<text:length='), 'question 应为带长度占位');
      assert(sanitized.interaction.label.startsWith('<text:length='), 'label 应为带长度占位');
      assert(sanitized.interaction.note.startsWith('<text:length='), 'note 应为带长度占位');
      assert(sanitized.interaction.custom.answer.startsWith('<text:length='), 'custom answer 应为带长度占位');
      assert(sanitized.edit.before.startsWith('<text:length='), 'edit before 应为带长度占位');
      assert(sanitized.edit.after.startsWith('<text:length='), 'edit after 应为带长度占位');
      assert(sanitized.partialArgs.startsWith('<text:length='), 'partialArgs 应为带长度占位');
      assert(sanitized.intent.startsWith('<text:length='), 'intent 应为带长度占位');
      assert(sanitized.unknownField.startsWith('<text:length='), '未知字段必须默认占位');
      assert(sanitized.image.startsWith('<base64:length='), 'base64 data URI 应为带长度占位');
      assert(sanitized.dataUriText.startsWith('<data-uri:length='), '非 base64 data URI 应为带长度占位');
      assert(sanitized.base64url.startsWith('<base64:length='), 'base64url 应为带长度占位');
      assert(sanitized.path === join('<home>', 'private', 'file.txt'), 'home 路径应令牌化');
      assert(sanitized.headers.Authorization.startsWith('<redacted:string:length='), 'Authorization 应保类型占位');
      assert(sanitized.url.includes('host.test/a/path'), 'URL 路径结构应保留');
      assert(sanitized.url.includes('token='), 'URL query 键应保留');
      assert(sanitized.url.includes('#<redacted:string:length='), 'URL hash 内容应占位');
      assert(sanitized.baseUrl.includes('x='), 'baseUrl query 键应保留');
    });

    await check('脱敏白名单：旧引擎空集逐字节不变；新引擎结构键保真、answers 键假名化', () => {
      // 固定样例快照：dsh/omp 的 preserveKeys 为空集，脱敏结果必须与本次改动前
      // 逐字节一致（否则旧引擎录制产物会被白名单改动静默改写）。
      const sample = {
        headers: { Authorization: 'Bearer SECRET_AUTH', 'Content-Type': 'application/json; charset=utf-8' },
        type: 'assistant',
        subtype: 'init',
        tool_use_id: 'toolu_01',
        parent_tool_use_id: 'toolu_00',
        threadId: 'thread-1',
        itemId: 'item-1',
        agentThreadId: 'agent-thread-1',
        receiverThreadIds: ['agent-thread-1', 'agent-thread-2'],
        sessionUpdate: 'agent_message_chunk',
        optionId: 'allow_once',
        terminal_reason: 'aborted_streaming',
        behavior: 'allow',
        permissionMode: 'default',
        text: 'SECRET body',
        name: 'Bash',
        command: 'SECRET rm -rf /tmp/x',
        path: `${homedir().replace(/\\/g, '/')}/private/file.txt`,
        tools: ['Bash', 'Read'],
        capabilities: ['interrupt'],
        nested: [{ kind: 'allow', value: 'model-1', currentValue: 'model-1' }],
        totalTokens: 42,
      };
      const legacyReference =
        '{"headers":{"Authorization":"<redacted:string:length=18>","Content-Type":"application/json; charset=utf-8"},"type":"assistant","subtype":"<text:length=4>","tool_use_id":"<text:length=8>","parent_tool_use_id":"<text:length=8>","threadId":"<text:length=8>","itemId":"<text:length=6>","agentThreadId":"<text:length=14>","receiverThreadIds":["<text:length=14>","<text:length=14>"],"sessionUpdate":"<text:length=19>","optionId":"<text:length=10>","terminal_reason":"<text:length=17>","behavior":"<text:length=5>","permissionMode":"<text:length=7>","text":"<text:length=11>","name":"<text:length=4>","command":"<text:length=20>","path":"<home>/private/file.txt","tools":["<text:length=4>","<text:length=4>"],"capabilities":["<text:length=9>"],"nested":[{"kind":"allow","value":"<text:length=7>","currentValue":"<text:length=7>"}],"totalTokens":42}';
      assert(
        JSON.stringify(sanitizeForWire(sample, { pathTokens })) === legacyReference,
        '空 preserveKeys 下同一 payload 的脱敏结果与改动前不一致（旧引擎产物被污染）',
      );
      for (const engine of ['dsh', 'omp']) {
        assert(engineDefaults(engine).preserveKeys.length === 0, `${engine} 的 preserveKeys 必须是空集`);
      }
      // kimi Conversation v1（2.6.2）：结构键与 tool_call.name / item.updated.set.name 保真，正文与非工具名照旧脱敏
      const kimiConv = sanitizeForWire(
        {
          type: 'item.ended',
          turn_id: 't1',
          item: {
            type: 'tool_call',
            item_id: 't1.0',
            name: 'Shell',
            stage: 'executing',
            status: 'ended',
            outcome: 'completed',
            input: { command: 'echo SECRET' },
          },
        },
        { pathTokens, preserveKeys: engineDefaults('kimi').preserveKeys },
      );
      assert(kimiConv.item.item_id === 't1.0', 'kimi item_id 必须保真');
      assert(kimiConv.item.name === 'Shell', 'kimi tool_call.name 必须保真');
      assert(kimiConv.item.stage === 'executing' && kimiConv.item.outcome === 'completed', 'kimi stage/outcome 必须保真');
      assert(String(kimiConv.item.input.command).startsWith('<text:length='), 'kimi 工具参数正文必须脱敏');
      const kimiUserMsg = sanitizeForWire(
        {
          type: 'user_message',
          item_id: 'u1',
          placement: 'steer',
          prompt_ids: ['prompt_1'],
          text: 'secret prompt',
          attachments: [{ kind: 'file', name: 'secret.txt', ordinal: 1 }],
        },
        { pathTokens, preserveKeys: engineDefaults('kimi').preserveKeys },
      );
      assert(kimiUserMsg.placement === 'steer' && kimiUserMsg.prompt_ids[0] === 'prompt_1', 'kimi placement/prompt_ids 必须保真');
      assert(String(kimiUserMsg.attachments[0].name).startsWith('<text:length='), 'attachment.name 必须仍脱敏');
      const kimiDelta = sanitizeForWire(
        { type: 'item.delta', turn_id: 't1', item_id: 't1.1', field: 'text', delta: 'hello' },
        { pathTokens, preserveKeys: engineDefaults('kimi').preserveKeys },
      );
      assert(kimiDelta.field === 'text' && String(kimiDelta.delta).startsWith('<text:length='), 'kimi delta field 必须保真且正文占位');
      // tool_use 块的 name 是固定词表（Write/Bash/Agent…）：保真，否则回放里 toolKind 退化
      // 成 other，编辑卡/子代理卡的结构根本没被断言。含空白的模型自拟名仍占位。
      const toolUse = sanitizeForWire(
        { type: 'tool_use', id: 'toolu_02', name: 'Write', input: { file_path: join(homedir(), 'a.txt') } },
        { pathTokens },
      );
      assert(toolUse.name === 'Write', 'tool_use.name 必须保真（否则回放 toolKind 退化）');
      assert(
        !JSON.stringify(toolUse.input).includes(homedir()),
        'tool_use.input 里的真实 home 路径不得原样落盘',
      );
      const freeformName = sanitizeForWire({ type: 'tool_use', name: 'my custom tool' }, { pathTokens });
      assert(String(freeformName.name).startsWith('<text:length='), '含空白的 tool_use.name 必须仍占位');
      // opencode v2 的工具名在 `session.tool.*` 载荷的 `data.name`（比 payload 低一层）：
      // 不放行会让回放里 subagent/edit/bash 全部退化成 other —— 后台登记、编辑卡、
      // 子代理卡的分支根本进不去（真机教训：background 夹具录到了后台派发帧，
      // 回放却一条 background.status 都没有）。非工具帧的同名键仍必须占位。
      const ocTool = sanitizeForWire(
        {
          channel: 'ws',
          direction: 'in',
          payload: { type: 'session.tool.input.started', data: { id: 'call_1', name: 'subagent' } },
        },
        { pathTokens },
      );
      assert(
        ocTool.payload.data.name === 'subagent',
        'opencode 工具帧的 data.name 必须保真（否则回放 toolKind/子代理分支全退化）',
      );
      const ocFreeform = sanitizeForWire(
        { payload: { type: 'session.tool.input.started', data: { name: 'my custom tool' } } },
        { pathTokens },
      );
      assert(
        String(ocFreeform.payload.data.name).startsWith('<text:length='),
        'opencode 工具帧里含空白的 name 必须仍占位',
      );
      const ocNonTool = sanitizeForWire(
        { payload: { type: 'session.renamed', data: { name: '重构引擎适配层的会话' } } },
        { pathTokens },
      );
      assert(
        String(ocNonTool.payload.data.name).startsWith('<text:length='),
        '非工具帧的 name（会话标题等自然语言）必须仍占位',
      );
      const ocDeepName = sanitizeForWire(
        {
          payload: {
            type: 'session.tool.input.started',
            data: { name: 'edit', args: { name: 'secret-user-name' } },
          },
        },
        { pathTokens },
      );
      assert(ocDeepName.payload.data.name === 'edit', 'session.tool.* 直接 data.name 应保真');
      assert(
        String(ocDeepName.payload.data.args.name).startsWith('<text:length='),
        'session.tool.* 深层 data.args.name 不得豁免脱敏',
      );
      const dshToolCall = sanitizeForWire(
        { type: 'tool/call', seq: 2, data: { callId: 'c1', name: 'subagent', arguments: 'secret arg text' } },
        { pathTokens },
      );
      assert(dshToolCall.data.name === 'subagent', 'dsh tool/call 的直接 data.name 应保真');
      assert(
        String(dshToolCall.data.arguments).startsWith('<text:length='),
        'dsh tool/call 的 arguments 字符串必须占位脱敏',
      );
      const dshArgPathJson = sanitizeForWire(
        {
          type: 'tool-call-delta',
          arguments: JSON.stringify({ file_path: `${homedir()}/secret-notes.md` }),
          argumentsDelta: JSON.stringify({ path: `${homedir()}/private-file.txt` }),
        },
        { pathTokens },
      );
      assert(
        String(dshArgPathJson.arguments).startsWith('<text:length=') &&
          String(dshArgPathJson.argumentsDelta).startsWith('<text:length='),
        '无空白但含路径的 arguments / argumentsDelta JSON 串不得绕过脱敏',
      );
      const dshNaturalName = sanitizeForWire(
        { type: 'tool/call', seq: 3, data: { callId: 'c2', name: 'my custom tool name' } },
        { pathTokens },
      );
      assert(
        String(dshNaturalName.data.name).startsWith('<text:length='),
        'dsh tool/call 含空白自然语言 name 必须继续脱敏',
      );
      const dshBlockCall = sanitizeForWire(
        { type: 'tool-call', name: 'read_file', id: 'tc1' },
        { pathTokens },
      );
      assert(dshBlockCall.name === 'read_file', 'tool-call 块的合法结构 token name 应保真');
      const dshBlockNatural = sanitizeForWire(
        { type: 'tool-call', name: 'read secret notes', id: 'tc2' },
        { pathTokens },
      );
      assert(
        String(dshBlockNatural.name).startsWith('<text:length='),
        'tool-call 块含空白自然语言 name 必须继续脱敏',
      );
      const slugTokenized = sanitizeForWire(
        { memoryPath: `${homedir()}/.claude/projects/-home-testuser-proj-x/memory/` },
        {
          pathTokens: [
            { token: '<cwd>', path: '/home/testuser/proj-x' },
            { token: '<home>', path: '/home/testuser' },
          ],
        },
      );
      assert(
        String(slugTokenized.memoryPath).includes('<cwd-slug>') && !String(slugTokenized.memoryPath).includes('testuser'),
        '破折号编码的工作区路径 slug（-home-...）必须一起令牌化',
      );
      // 新引擎白名单：结构键保真，正文仍占位。
      const claude = sanitizeForWire(
        {
          type: 'system',
          subtype: 'init',
          tools: ['Bash'],
          capabilities: ['interrupt'],
          prompt: 'SECRET prompt',
        },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(claude.subtype === 'init', 'claude subtype 结构键应保真');
      assert(claude.tools[0] === 'Bash', 'claude tools 数组元素应保真');
      assert(claude.capabilities[0] === 'interrupt', 'claude capabilities 应保真');
      assert(claude.prompt.startsWith('<text:length='), 'claude 正文仍必须占位');
      const claudeResult = sanitizeForWire(
        { type: 'result', terminal_reason: 'aborted_streaming', tool_use_id: 'toolu_01' },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(claudeResult.terminal_reason === 'aborted_streaming', 'claude terminal_reason 应保真');
      assert(claudeResult.tool_use_id === 'toolu_01', 'claude tool_use_id 应保真');
      const codex = sanitizeForWire(
        {
          method: 'turn/started',
          params: {
            threadId: 'thread-1',
            itemId: 'item-1',
            turnId: 'turn-1',
            receiverThreadIds: ['agent-thread-1', 'agent-thread-2'],
          },
        },
        { pathTokens, preserveKeys: engineDefaults('codex').preserveKeys },
      );
      assert(codex.params.threadId === 'thread-1', 'codex threadId 应保真');
      assert(codex.params.itemId === 'item-1', 'codex itemId 应保真');
      assert(
        codex.params.receiverThreadIds.join(',') === 'agent-thread-1,agent-thread-2',
        'codex receiverThreadIds 等长 id 不得坍缩成同一占位',
      );
      const agy = sanitizeForWire(
        {
          method: 'session/update',
          params: {
            sessionUpdate: 'agent_message_chunk',
            optionId: 'allow_once',
            configOptions: [{ configId: 'model', currentValue: 'gemini-2.5-pro' }],
          },
        },
        { pathTokens, preserveKeys: engineDefaults('antigravity').preserveKeys },
      );
      assert(agy.params.sessionUpdate === 'agent_message_chunk', 'ACP sessionUpdate 应保真');
      assert(agy.params.optionId === 'allow_once', 'ACP optionId 应保真');
      assert(agy.params.configOptions[0].currentValue === 'gemini-2.5-pro', 'ACP currentValue 应保真');
      // 白名单键的值仍必须过结构 token 校验：含空白的自然语言照旧占位。
      const unsafe = sanitizeForWire(
        { subtype: 'two words here' },
        { pathTokens, preserveKeys: engineDefaults('claude').preserveKeys },
      );
      assert(unsafe.subtype.startsWith('<text:length='), '白名单值含空白必须仍占位');
      // 空集引擎不得凭空保真新引擎的键。
      const notPreserved = sanitizeForWire(
        { threadId: 'thread-1' },
        { pathTokens, preserveKeys: engineDefaults('dsh').preserveKeys },
      );
      assert(notPreserved.threadId.startsWith('<text:length='), 'dsh 空白名单不应保真 threadId');
      // answers 的对象键是模型提问原文：必须稳定假名化，不得原文落盘。
      const answers = sanitizeForWire(
        { updatedInput: { answers: { 'What is your favorite color?': 'blue' } } },
        { pathTokens },
      );
      const answerKeys = Object.keys(answers.updatedInput.answers);
      assert(answerKeys.length === 1 && answerKeys[0].startsWith('<q:'), 'answers 的键必须假名化');
      mustNotContain(JSON.stringify(answers), 'favorite color', 'answers wire');
      const again = sanitizeForWire(
        { updatedInput: { answers: { 'What is your favorite color?': 'blue' } } },
        { pathTokens },
      );
      assert(
        Object.keys(again.updatedInput.answers)[0] === answerKeys[0],
        'answers 键假名必须稳定（同一原文 → 同一假名）',
      );
    });

    await check('HTTP tap：入/出站都记录，响应 clone 不消耗原流，query/header/body 脱敏', async () => {
      const recorder = new WireRecorder({ pathTokens });
      const fakeFetch = async () =>
        new Response(JSON.stringify({ ok: true, text: 'SECRET response body', token: 'SECRET_RESP_TOKEN' }), {
          status: 200,
          headers: { 'content-type': 'application/json', 'set-cookie': 'sid=SECRET_SET_COOKIE' },
        });
      const restore = installFetchTap(recorder, fakeFetch);
      try {
        const response = await globalThis.fetch('http://127.0.0.1:9/api?token=SECRET_QUERY&q=SECRET_Q#SECRET_HASH', {
          method: 'POST',
          headers: { Authorization: 'Bearer SECRET_HEADER', 'content-type': 'application/json' },
          body: JSON.stringify({ prompt: 'SECRET prompt body', keep: 7 }),
        });
        assert(response.status === 200, '包装后的 fetch 应返回原响应');
        assert((await response.text()).includes('SECRET response body'), '适配器仍能读取原响应正文');
      } finally {
        restore();
      }
      await recorder.drain();
      const text = JSON.stringify(recorder.lines);
      for (const secret of [
        'SECRET_QUERY',
        'SECRET_Q',
        'SECRET_HASH',
        'SECRET_HEADER',
        'SECRET prompt body',
        'SECRET response body',
        'SECRET_SET_COOKIE',
        'SECRET_RESP_TOKEN',
      ]) {
        mustNotContain(text, secret, 'http wire');
      }
      assert(recorder.lines.length === 2, `应记录 2 条 HTTP 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines[0].channel === 'http' && recorder.lines[0].direction === 'out', '缺 HTTP 出站帧');
      assert(recorder.lines[1].channel === 'http' && recorder.lines[1].direction === 'in', '缺 HTTP 入站帧');
      assert(JSON.stringify(recorder.lines[0].payload.url).includes('q='), 'query 键应保留');
      assert(
        JSON.stringify(recorder.lines[0].payload.url).includes('<redacted:string:length='),
        'query 值应占位',
      );
      assert(recorder.lines[0].payload.body.keep === 7, 'body 非敏感字段应保留');
    });

    await check('WS tap：入/出站都记录，正文占位，不入库原始密文', async () => {
      class FakeWs extends EventEmitter {
        send() {}
      }
      const recorder = new WireRecorder({ pathTokens });
      const restore = installWsTap(FakeWs, recorder);
      try {
        const ws = new FakeWs();
        ws.send(JSON.stringify({ type: 'prompt', text: 'SECRET ws out' }));
        ws.emit('message', Buffer.from(JSON.stringify({ type: 'delta', text: 'SECRET ws in' })), false);
      } finally {
        restore();
      }
      const text = JSON.stringify(recorder.lines);
      mustNotContain(text, 'SECRET ws out', 'ws wire');
      mustNotContain(text, 'SECRET ws in', 'ws wire');
      assert(recorder.lines.length === 2, `应记录 2 条 WS 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines[0].direction === 'out' && recorder.lines[0].channel === 'ws', '缺 WS 出站帧');
      assert(recorder.lines[1].direction === 'in' && recorder.lines[1].channel === 'ws', '缺 WS 入站帧');
    });

    await check('OMP transport 包装：request/send/onFrame 三向记录且仍透传', async () => {
      class FakeTransport {
        constructor(opts) {
          this.opts = opts;
          this.sent = [];
        }
        async request(command) {
          // 真实 OmpTransport.request 内部走 this.send(frame)：fake 同形，验证不双记。
          this.send(command);
          return { success: true };
        }
        send(frame) {
          this.sent.push(frame);
        }
      }
      const recorder = new WireRecorder({ pathTokens });
      const inbound = [];
      const transport = createRecordingOmpTransport(
        FakeTransport,
        { onFrame: (frame) => inbound.push(frame), onExit: () => undefined },
        recorder,
      );
      await transport.request({ type: 'prompt', prompt: 'SECRET rpc out' });
      transport.send({ type: 'extension_ui_response', token: 'SECRET rpc token' });
      transport.opts.onFrame({ type: 'message_end', message: { text: 'SECRET rpc in' } });
      assert(inbound.length === 1, 'onFrame 必须继续透传给适配器');
      const text = JSON.stringify(recorder.lines);
      mustNotContain(text, 'SECRET rpc', 'rpc wire');
      // request 经 send 出站（只记一次）+ 其 response 入站 + 直接 send 出站 + onFrame 入站。
      assert(recorder.lines.length === 4, `应记录 4 条 RPC 帧，实际 ${recorder.lines.length}`);
      assert(recorder.lines.filter((line) => line.channel === 'rpc').length === 4, 'RPC channel 缺失');
      assert(recorder.lines.filter((line) => line.direction === 'out').length === 2, 'RPC 出站计数不符（疑似双记）');
      assert(recorder.lines.filter((line) => line.direction === 'in').length === 2, 'RPC 入站计数不符');
    });

    await check('OMP 审批选项保真：审批 select 的枚举原文入 wire，标题/命令仍脱敏', async () => {
      class FakeTransport {
        constructor(opts) {
          this.opts = opts;
        }
        async request() {
          return { success: true };
        }
        send() {}
      }
      const recorder = new WireRecorder({ pathTokens });
      const transport = createRecordingOmpTransport(
        FakeTransport,
        { onFrame: () => undefined, onExit: () => undefined },
        recorder,
      );
      const options = ['Approve', 'Approve Shell for this session', 'Deny'];
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-approval',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET rm -rf /tmp/x',
        options,
      });
      // 非审批 select 与混入提问选项的畸形帧：选项仍按正文占位（fail-closed）。
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-question',
        method: 'select',
        title: 'Pick one',
        options: ['Approve', 'Deny'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-mixed',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET mixed',
        options: ['Approve', 'Deny', 'Other (type your own)'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-path',
        method: 'select',
        title: 'Allow tool: bash\nCommand: SECRET path',
        options: ['Approve', 'Approve /home/user/.ssh/id_rsa', 'Deny'],
      });
      // OMP 19.8.3+ 原生计划审批：必须同时带 approval:true、planFilePath 与精确双枚举。
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-plan-approval',
        method: 'select',
        approval: true,
        planFilePath: '/home/user/.omp/plans/secret-plan.md',
        title: 'Approve plan "SECRET PLAN" and start implementation?\n\nSECRET body',
        options: ['Approve and execute', 'Refine plan'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-plan-missing-flag',
        method: 'select',
        planFilePath: '/home/user/.omp/plans/secret-plan.md',
        title: 'Pick option',
        options: ['Approve and execute', 'Refine plan'],
      });
      transport.opts.onFrame({
        type: 'extension_ui_request',
        id: 'ui-plan-extra-option',
        method: 'select',
        approval: true,
        planFilePath: '/home/user/.omp/plans/secret-plan.md',
        title: 'Approve plan',
        options: ['Approve and execute', 'Refine plan', 'SECRET extra'],
      });
      const [approval, question, mixed, pathVariant, planApproval, planMissingFlag, planExtraOption] =
        recorder.lines.map((line) => line.payload);
      assert(
        JSON.stringify(approval.options) === JSON.stringify(options),
        '审批选项族必须原样入 wire（否则回放认不出审批）',
      );
      assert(approval.title.startsWith('<text:length='), '审批标题（含命令）必须占位');
      assert(
        JSON.stringify(question.options) === JSON.stringify(['Approve', 'Deny']),
        '结构上就是审批枚举的 select 即使 title 不含 Allow tool 也按枚举保真（不再按 title 嗅探）',
      );
      assert(
        mixed.options.every((option) => option.startsWith('<text:length=')),
        '混入提问选项的畸形审批帧必须 fail-closed 占位',
      );
      assert(
        pathVariant.options.every((option) => option.startsWith('<text:length=')),
        '含路径的异常变体不得借脱敏例外落原文',
      );
      assert(
        JSON.stringify(planApproval.options) === JSON.stringify(['Approve and execute', 'Refine plan']),
        'OMP 原生计划审批（approval:true + planFilePath + 精确双枚举）必须原样保留选项',
      );
      assert(planApproval.title.startsWith('<text:length='), '计划审批标题与预览正文必须占位');
      assert(
        typeof planApproval.planFilePath === 'string' && !planApproval.planFilePath.includes('/home/user'),
        '计划审批 planFilePath 必须脱敏',
      );
      assert(
        planMissingFlag.options.every((option) => option.startsWith('<text:length=')),
        '缺失 approval:true 的计划选项帧必须 fail-closed 占位',
      );
      assert(
        planExtraOption.options.every((option) => option.startsWith('<text:length=')),
        '混入额外选项的计划审批帧必须 fail-closed 占位',
      );
      mustNotContain(JSON.stringify(recorder.lines), 'SECRET', 'approval wire');
      mustNotContain(JSON.stringify(recorder.lines), '/home/user', 'approval wire');
    });

    await check('OMP HTML form 保真：表单骨架入 wire（字段/选项值/预选位可回放），题干与自然语言属性占位', async () => {
      const html = [
        '<form>',
        '  <fieldset>',
        '    <legend>SECRET legend</legend>',
        '    <label><input type="radio" name="mode" value="strict" checked> SECRET option</label>',
        '    <label><input type="radio" name="mode" value="balanced"> SECRET option 2</label>',
        '  </fieldset>',
        '  <label>SECRET label <input type="number" name="ttl" value="30" min="1" required></label>',
        '  <img src="https://example.test/a.png" alt="SECRET alt">',
        '  <svg><title>SECRET svg</title></svg>',
        '</form>',
      ].join('\n');
      const sanitized = sanitizeForWire(
        { type: 'extension_ui_request', id: 'ui-form', method: 'form', html },
        { pathTokens },
      );
      mustNotContain(sanitized.html, 'SECRET', 'form wire');
      mustNotContain(sanitized.html, 'example.test', 'form wire');
      // 结构必须留在夹具里，否则回放只剩一张空表单（提问证据退化成"取消"）。
      for (const needle of [
        '<form>',
        '</form>',
        '<fieldset>',
        '</fieldset>',
        '<legend>',
        'name="mode"',
        'type="radio"',
        'value="strict"',
        'checked',
        'name="ttl"',
        'required',
        '<img>',
      ]) {
        assert(sanitized.html.includes(needle), `form 骨架丢失了结构片段 ${needle}`);
      }
      // `<svg>` 内是任意 XML：整棵子树丢弃，避免把图示正文当结构落盘。
      assert(!sanitized.html.includes('<svg>'), 'form 骨架不得保留 svg 子树');
      // 同一输入恒等（夹具稳定，不因重录抖动）。
      assert(
        formHtmlSkeleton(html) === formHtmlSkeleton(html),
        'form 骨架必须确定性（同输入同输出）',
      );
      // 非 form 帧里的同名 `html` 键照旧走通用脱敏，不开后门。
      const plain = sanitizeForWire({ html: 'SECRET free html' }, { pathTokens });
      assert(plain.html.startsWith('<text:length='), '非 form 帧的 html 键必须照旧占位');
    });

    await check('OMP pending response 纳入 drain（dispose 后迟到 response 也先记完）', async () => {
      class SlowTransport {
        constructor(opts) {
          this.opts = opts;
          this.sent = [];
          this.promise = new Promise((resolveResponse) => {
            this.resolveResponse = resolveResponse;
          });
        }
        async request(command) {
          this.send(command);
          return this.promise;
        }
        send(frame) {
          this.sent.push(frame);
        }
        finish(frame) {
          this.resolveResponse(frame);
        }
      }
      const recorder = new WireRecorder({ pathTokens });
      const transport = createRecordingOmpTransport(
        SlowTransport,
        { onFrame: () => undefined, onExit: () => undefined },
        recorder,
      );
      const pending = transport.request({ type: 'get_state' });
      let drained = false;
      const drain = recorder.drain().then(() => {
        drained = true;
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(!drained, 'pending response 未结算前 drain 不应完成');
      transport.finish({ id: 'p1', type: 'response', success: true });
      await pending;
      await drain;
      assert(drained, 'pending response 结算后 drain 应完成');
      assert(
        recorder.lines.some((line) => line.channel === 'rpc' && line.direction === 'in'),
        'pending response 未进入 wire',
      );
    });

    await check('原子写 + 任一已有产物拒绝覆盖 + force 清陈旧 expected', () => {
      const output = join(tempRoot, 'snapshot');
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('rpc', 'out', { type: 'prompt', prompt: 'SECRET write test' });
      recorder.record('rpc', 'in', { type: 'response', command: 'prompt', success: true });
      const meta = {
        engine: 'omp',
        scenario: 'basic-turn',
        description: 'selftest',
        engineVersion: '0.0.0-test',
        protocolGen: 'omp.rpc.v2',
        normalizer: 'omp.rpc.frame',
        driverType: 'adapter',
        configProfile: 'probe-default',
        assembly: 'public-adapter-direct',
        serverPolicy: 'own-process',
        isolation: { home: 'temp', cwd: 'temp' },
      };
      writeRecording(output, recorder, meta);
      assert(existsSync(join(output, 'wire.jsonl')), 'wire.jsonl 未写入');
      assert(existsSync(join(output, 'snapshot.json')), 'snapshot.json 未写入');
      assert(!existsSync(join(output, 'expected.json')), '不得写 expected.json');
      assert(!readdirSync(output).some((name) => name.endsWith('.tmp')), '临时文件未清理');
      const snapshot = JSON.parse(readFileSync(join(output, 'snapshot.json'), 'utf8'));
      assert(snapshot.source === 'recorded', 'snapshot.source 必须为 recorded');
      assert(snapshot.driverType === 'adapter', 'snapshot 必须写入显式 driverType');
      assert(typeof snapshot.recordedAt === 'string' && snapshot.recordedAt.length > 0, 'snapshot 必须写入 recordedAt');
      assert(snapshot.sanitizerPolicy === SANITIZER_POLICY, 'snapshot 必须写入 sanitizerPolicy');
      assert(snapshot.configProfile === 'probe-default', 'snapshot 必须标注 probe-default');
      assert(snapshot.assembly === 'public-adapter-direct', 'snapshot 必须标注装配方式');
      assert(snapshot.serverPolicy === 'own-process', 'snapshot 必须标注自有进程策略');
      let rejected = false;
      try {
        writeRecording(output, recorder, meta);
      } catch (err) {
        rejected = err?.code === RecorderErrorCode.OVERWRITE_RECORDED;
      }
      assert(rejected, '已有 wire/snapshot 在未加 --force 时必须拒绝覆盖');
      // force：旧 expected 不得继续冒充新录制的期望。
      writeFileSync(join(output, 'expected.json'), '{}\n');
      writeRecording(output, recorder, meta, { force: true });
      assert(!existsSync(join(output, 'expected.json')), 'force 必须删除陈旧 expected.json');
    });

    await check('空/缺通道绝不写 recorded', () => {
      const output = join(tempRoot, 'incomplete');
      const meta = {
        engine: 'omp',
        scenario: 'basic-turn',
        description: 'selftest',
        normalizer: 'omp.rpc.frame',
      };
      let emptyRejected = false;
      try {
        writeRecording(output, new WireRecorder({ pathTokens }), meta);
      } catch (err) {
        emptyRejected = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(emptyRejected, '空录制必须被拒绝');
      const oneWay = new WireRecorder({ pathTokens });
      oneWay.record('rpc', 'out', { type: 'prompt' });
      let oneWayRejected = false;
      try {
        writeRecording(output, oneWay, meta);
      } catch (err) {
        oneWayRejected = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(oneWayRejected, '缺少 rpc:in 必须被拒绝');
      assert(!existsSync(join(output, 'wire.jsonl')), '不完整录制不得落盘');
    });

    await check('通道注册表 fail-closed：未登记引擎拒绝，新引擎要求 proc in/out', () => {
      let unregistered = false;
      try {
        assertRequiredChannels([], 'not-registered');
      } catch (err) {
        unregistered = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(unregistered, '未登记引擎必须抛错（禁止 fail-open 静默放行）');
      for (const engine of ['claude', 'codex', 'antigravity']) {
        const required = REQUIRED_CHANNELS[engine];
        assert(
          Array.isArray(required) && required.includes('proc:out') && required.includes('proc:in'),
          `${engine} 必须登记 proc:out / proc:in`,
        );
        let incomplete = false;
        try {
          assertRequiredChannels([{ channel: 'proc', direction: 'out' }], engine);
        } catch (err) {
          incomplete = err?.code === RecorderErrorCode.RECORD_FAILED && /proc:in/.test(err.message);
        }
        assert(incomplete, `${engine}: 只有 proc:out 的录制必须被拒绝`);
        assertRequiredChannels(
          [
            { channel: 'proc', direction: 'out' },
            { channel: 'proc', direction: 'in' },
          ],
          engine,
        );
      }
      // 存量引擎要求不变（本次只收紧未登记引擎，不放宽也不改写旧通道集）。
      assert(REQUIRED_CHANNELS.omp.join(',') === 'rpc:out,rpc:in', 'omp 通道要求被改动');
      assert(
        REQUIRED_CHANNELS.dsh.join(',') === 'http:out,http:in,ws:out,ws:in',
        'dsh 通道要求被改动',
      );
      assert(
        REQUIRED_CHANNELS.kimi.join(',') === 'http:out,http:in,ws:out,ws:in',
        'kimi 通道要求被改动',
      );
      // 非 JSON 噪声（CLI 横幅/警告）不得冒充通道证据：只有 __non_json__ 行的录制必须被拒。
      let noiseOnly = false;
      try {
        assertRequiredChannels(
          [
            { channel: 'proc', direction: 'out', payload: { type: '__non_json__', length: 12 } },
            { channel: 'proc', direction: 'in', payload: { type: '__non_json__', length: 9 } },
          ],
          'claude',
        );
      } catch (err) {
        noiseOnly = err?.code === RecorderErrorCode.RECORD_FAILED;
      }
      assert(noiseOnly, '只有非 JSON 噪声的录制必须被判缺少协议通道');
      // 未知 channel 不得静默进 wire：record 内部记账，落盘前 assertHealthy 拒绝。
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('bogus', 'in', { type: 'x' });
      assert(recorder.errors.length === 1, '未知 channel 必须记入 errors');
      assert(WIRE_CHANNELS.join(',') === 'http,ws,rpc,proc', 'channel 枚举必须含 proc');
    });

    await check('默认 real-home 但 cwd temp；--isolated-home / --cwd 才切换', () => {
      const root = join(tempRoot, 'isolation');
      const real = createIsolationPlan({ tempRoot: root });
      assert(real.homeMode === 'real', '默认必须 real-home（让 CLI 读真实凭据）');
      assert(real.env.DSH_HOME === undefined && real.env.KIMI_CODE_HOME === undefined, 'real-home 不应改 home env');
      assert(real.cwdMode === 'temp', '默认 cwd 必须隔离');
      assert(real.workspace.startsWith(root), '默认 cwd 必须在 tempRoot 内');
      assert(real.sessionDir.startsWith(root), 'sessionDir 必须在 tempRoot 内');
      const isolated = createIsolationPlan({ tempRoot: root, isolatedHome: true });
      assert(isolated.homeMode === 'temp', '--isolated-home 必须隔离 home');
      assert(isolated.env.DSH_HOME && isolated.env.DSH_HOME.startsWith(root), 'DSH_HOME 未隔离');
      assert(isolated.env.KIMI_CODE_HOME && isolated.env.KIMI_CODE_HOME.startsWith(root), 'KIMI_CODE_HOME 未隔离');
      assert(isolated.env.PI_CODING_AGENT_DIR && isolated.env.PI_CODING_AGENT_DIR.startsWith(root), 'OMP home 未隔离');
      assert(isolated.env.OMP_HOME && isolated.env.OMP_HOME.startsWith(root), 'OMP_HOME 未隔离');
      assert(isolated.env.HOME === isolated.tempHome, 'HOME 未隔离');
      const explicit = createIsolationPlan({ tempRoot: root, isolatedHome: true, cwd: tempRoot });
      assert(explicit.cwdMode === 'explicit', '--cwd 应标 explicit');
      assert(explicit.workspace === resolve(tempRoot), '--cwd 应使用真实工作区');
    });

    await check('scenario 参数：七场景、默认 prompt、--prompt 覆盖/文件、互斥 home 开关', async () => {
      for (const scenario of SCENARIO_NAMES) {
        const parsed = parseArgs([
          '--engine',
          'omp',
          '--scenario',
          scenario,
          ...(scenario === 'model-hot-switch' ? ['--switch-model-id', 'alt/model'] : []),
        ]);
        assert(parsed.prompt === defaultScenarioPrompt(scenario, 'omp'), `${scenario} 默认 prompt 不符`);
      }
      assert(
        parseArgs(['--engine', 'omp', '--scenario', 'compact']).prompt ===
          SCENARIO_DEFINITIONS.compact.promptByEngine.omp,
        'omp compact 应使用长上下文 prompt',
      );
      assert(
        parseArgs(['--engine', 'dsh', '--scenario', 'approval']).prompt ===
          SCENARIO_DEFINITIONS.approval.promptByEngine.dsh,
        'dsh approval 应使用提权 prompt',
      );
      // codex 没有独立 native edit 工具：通用 prompt 会诱发长篇自我怀疑（实测 4000+ 分片 reasoning
      // → 上游流断成 503/429），必须使用点名 `apply_patch` 的引擎专属 prompt（否则单轮录不出来）。
      {
        const codexEdit = parseArgs(['--engine', 'codex', '--scenario', 'edit']).prompt;
        assert(
          codexEdit === SCENARIO_DEFINITIONS.edit.promptByEngine.codex,
          'codex edit 应使用点名 apply_patch 的引擎专属 prompt',
        );
        assert(
          /apply_patch/.test(codexEdit),
          'codex edit prompt 必须点名 apply_patch（否则模型退回「怀疑没有编辑工具」的长推理）',
        );
      }
      // 通用 approval prompt 的 `echo` 只在沙箱不可用时才必然要审批；沙箱正常后必须靠
      // 「写 workspace 外的绝对路径」触发真实审批策略，否则 approval 场景恒判「未走审批路径」。
      {
        const codexApproval = parseArgs(['--engine', 'codex', '--scenario', 'approval']).prompt;
        assert(
          codexApproval === SCENARIO_DEFINITIONS.approval.promptByEngine.codex,
          'codex approval 应使用引擎专属 prompt',
        );
        assert(
          /require_escalated/.test(codexApproval) && /\/var\/tmp\//.test(codexApproval),
          'codex approval prompt 必须要求写 workspace 外绝对路径并申请 escalate（否则沙箱正常时无审批）',
        );
      }
      // claude 2.1.329 实测：通用 prompt 的 `echo` 被直接执行、不产生 can_use_tool，doctor 判
      // 「未走审批」。与 codex 同理改成写 workspace 外绝对路径；claude 的 Bash 没有
      // sandbox_permissions 参数，提示词里禁止出现它。
      {
        const claudeApproval = parseArgs(['--engine', 'claude', '--scenario', 'approval']).prompt;
        assert(
          claudeApproval === SCENARIO_DEFINITIONS.approval.promptByEngine.claude,
          'claude approval 应使用引擎专属 prompt（回落到通用 echo 时不会触发审批）',
        );
        assert(
          claudeApproval !== SCENARIO_DEFINITIONS.approval.prompt,
          'claude approval prompt 不得回落通用 echo prompt',
        );
        assert(
          /\/var\/tmp\/wire-approval-probe-claude\.txt/.test(claudeApproval),
          'claude approval prompt 必须写 /var/tmp 下 workspace 外的绝对路径（否则会像 echo 一样直接执行）',
        );
        assert(
          /Bash/.test(claudeApproval) && /outside the workspace/.test(claudeApproval),
          'claude approval prompt 必须点名 native Bash 并说明目标路径在 workspace 外',
        );
        assert(
          !/sandbox_permissions/.test(claudeApproval),
          'claude approval prompt 不得发明 claude 不支持的 sandbox_permissions 参数',
        );
      }
      // kimi 2.8.0 起在 Always Ask 下对只读 Bash（如 `echo`）走策略自动放行；改用写
      // workspace 外绝对路径触发真实审批，且不得发明不支持的 sandbox_permissions 参数。
      {
        const kimiApproval = parseArgs(['--engine', 'kimi', '--scenario', 'approval']).prompt;
        assert(
          kimiApproval === SCENARIO_DEFINITIONS.approval.promptByEngine.kimi,
          'kimi approval 应使用引擎专属 prompt（回落通用 echo 在 2.8.0+ 不再触发审批）',
        );
        assert(
          kimiApproval !== SCENARIO_DEFINITIONS.approval.prompt,
          'kimi approval prompt 不得回落通用 echo prompt',
        );
        assert(
          /\/var\/tmp\/wire-approval-probe-kimi\.txt/.test(kimiApproval),
          'kimi approval prompt 必须写 /var/tmp 下 workspace 外的绝对路径（否则会像 echo 一样自动放行）',
        );
        assert(
          /Bash/.test(kimiApproval) && /outside the workspace/.test(kimiApproval),
          'kimi approval prompt 必须点名 native Bash 并说明目标路径在 workspace 外',
        );
        assert(
          !/sandbox_permissions/.test(kimiApproval),
          'kimi approval prompt 不得发明 kimi 不支持的 sandbox_permissions 参数',
        );
      }
      const custom = parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt', 'CUSTOM']);
      assert(custom.prompt === 'CUSTOM', '--prompt 未覆盖默认');
      // --prompt-file：大提示词（compact 实验要 ~10 万 token 历史）走文件，绕开 argv 上限。
      {
        const { tmpdir } = await import('node:os');
        const { join } = await import('node:path');
        const { writeFileSync, rmSync } = await import('node:fs');
        const file = join(tmpdir(), `wire-prompt-${process.pid}.txt`);
        writeFileSync(file, 'FROM_FILE', 'utf8');
        try {
          const fromFile = parseArgs(['--engine', 'omp', '--scenario', 'compact', '--prompt-file', file]);
          assert(fromFile.prompt === 'FROM_FILE', '--prompt-file 未读入内容');
          let both = false;
          try {
            parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt', 'A', '--prompt-file', file]);
          } catch {
            both = true;
          }
          assert(both, '--prompt 与 --prompt-file 同时给应报错');
          let missing = false;
          try {
            parseArgs(['--engine', 'omp', '--scenario', 'edit', '--prompt-file', join(tmpdir(), 'no-such-file.txt')]);
          } catch {
            missing = true;
          }
          assert(missing, '--prompt-file 读不到应报错');
        } finally {
          rmSync(file, { force: true });
        }
      }
      let bad = false;
      try {
        parseArgs(['--engine', 'omp', '--scenario', 'nope']);
      } catch (err) {
        bad = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(bad, '非法 scenario 必须报 BAD_ARGS');
      let both = false;
      try {
        parseArgs(['--engine', 'omp', '--isolated-home', '--use-real-home']);
      } catch (err) {
        both = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(both, '--isolated-home 与 --use-real-home 必须互斥');
    });

    await check('工具类场景的提示词必须点名具体工具（模糊工具名会让引擎走前台/无触发）', () => {
      // 实测教训：background 场景用「subagent/task 工具」这种模糊说法时，dsh 与 kimi
      // 都只跑出普通回合（0 条后台帧）；改成点名 `subagent` / `task` 并显式写
      // `run_in_background: true` 才触发。这里把该规律前移到**提示词评审**：
      // 新增工具类场景时，提示词里必须出现具体工具名，background 还必须写 run_in_background。
      const TOOL_SCENARIOS = [
        'edit',
        'question',
        'question-multi',
        'question-background',
        'approval',
        'shell',
        'shell-error',
        'background',
        'subagent',
      ];
      const CONCRETE_TOOL =
        /(?:^|[^a-z])(?:bash|shell|task|subagent|ask_user|askuserquestion|write|edit|apply_patch|todo|workflow|notebook|read|glob|grep)(?:[^a-z]|$)/i;
      for (const scenario of TOOL_SCENARIOS) {
        const definition = SCENARIO_DEFINITIONS[scenario];
        assert(definition !== undefined, `${scenario} 场景定义缺失`);
        const promptEntries = [
          ['default', definition.prompt],
          ...Object.entries(definition.promptByEngine ?? {}),
        ];
        for (const [promptEngine, prompt] of promptEntries) {
          assert(
            CONCRETE_TOOL.test(prompt),
            `${scenario} 提示词没有点名具体工具（引擎会走前台/不触发）：${String(prompt).slice(0, 80)}`,
          );
          if (scenario === 'background') {
            if (promptEngine === 'omp') {
              // omp 19.6.0 移除 bash.async 且 externalHost 下后台 shell 不 hold 回合，
              // 改由非阻塞 task(sonic) 子代理触发自发 2-turn（明确禁止调用 wait）。
              assert(
                /\btask\b/i.test(prompt) && /do not (?:call `wait`|wait)/i.test(prompt),
                `${scenario}(omp) 提示词必须点名 task 且禁止等待完成，否则不会触发自发 2-turn`,
              );
              continue;
            }
            // 「后台标记」按引擎不同：claude/kimi/dsh 是 Bash 的 `run_in_background`，
            // opencode 是 task 工具的 `background: true`。两者都算点名（否则会把
            // 合法的引擎级提示词误判成「没写后台开关」）。
            assert(
              // 后台标记按引擎不同：claude/kimi/dsh 是 `run_in_background`，opencode 是
              // `background: true`，antigravity 则是 `run_command` 的 `WaitMsBeforeAsync`
              // （agy 超时即转后台；实测「等 stdin 的命令」最稳定触发）。
              /run_in_background|background\s*[:=]\s*true|WaitMsBeforeAsync/i.test(prompt),
              `${scenario} 提示词没写后台开关（run_in_background / background:true）：实测不写就不会产生后台任务`,
            );
          }
        }
      }
    });

    await check('question-background：extra 真机探针（定义 + 观察器都必须在回合结束后才作答）', async () => {
      const definition = SCENARIO_DEFINITIONS['question-background'];
      assert(definition !== undefined, 'question-background 场景定义缺失');
      assert(definition.coverage === 'extra', 'question-background 必须标记 coverage:extra（不得自动进 formal）');
      assert(
        definition.answerTiming === 'after-turn-end',
        'question-background 必须以 after-turn-end 作答（后台提问不阻塞主回合）',
      );
      const prompt = defaultScenarioPrompt('question-background', 'kimi');
      assert(/AskUserQuestion/i.test(prompt), '提示词必须点名 AskUserQuestion');
      assert(/background\s*[:=]\s*true/i.test(prompt), '提示词必须写 background: true');
      assert(/WIRE_QUESTION_BG_OK/.test(prompt), '提示词缺少收尾标记');
      assert(/multiple-choice/i.test(prompt), '提示词必须是一问多选');

      const observer = createScenarioObserver('question-background');
      assert(
        observer.report.answerTiming === 'after-turn-end',
        `观察器未采用 after-turn-end（实际 ${String(observer.report.answerTiming)}）`,
      );
      const calls = [];
      bindScenarioAnswerer(observer, {
        answerPermission: (requestId, optionId) => calls.push({ requestId, optionId }),
      });
      observer.emit({
        type: 'permission.request',
        turnId: 7,
        requestId: 'qbg-1',
        isQuestion: true,
        background: true,
        title: 'WIRE background question',
        options: [
          { optionId: 'red', name: 'red', kind: 'option' },
          { optionId: 'blue', name: 'blue', kind: 'option' },
        ],
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(calls.length === 0, 'after-turn-end 不得在回合结束前作答（否则就是 immediate）');
      observer.emit({ type: 'turn.ended', turnId: 7, stopReason: 'end_turn' });
      await new Promise((done) => setTimeout(done, 0));
      assert(calls.length === 1, `回合结束后应恰好作答一次（实际 ${calls.length}）`);
      assert(calls[0].optionId === 'red', '应选第一个选项');
      observer.emit({
        type: 'permission.request',
        turnId: 7,
        requestId: 'foreground-approval',
        isQuestion: false,
        title: 'foreground approval',
        options: [{ optionId: 'allow', name: 'allow', kind: 'allow_once' }],
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(calls.length === 2, 'after-turn-end 不得延迟普通前台审批（否则主回合死锁）');
      assert(observer.report.questions === 1, '提问计数不符');
    });

    await check('--settle-after-turn：非负数秒解析，负数/非数字拒绝', () => {
      assert(
        parseArgs(['--engine', 'kimi', '--settle-after-turn', '45']).settleAfterTurnSec === 45,
        '--settle-after-turn 解析失败',
      );
      assert(
        parseArgs(['--engine', 'kimi']).settleAfterTurnSec === undefined,
        '默认不应设置 settleAfterTurnSec',
      );
      assert(
        parseArgs(['--engine', 'kimi', '--settle-after-turn', '0']).settleAfterTurnSec === 0,
        '0 应合法（显式关掉额外观察窗）',
      );
      for (const bad of ['-1', 'abc']) {
        let threw = false;
        try {
          parseArgs(['--engine', 'kimi', '--settle-after-turn', bad]);
        } catch {
          threw = true;
        }
        assert(threw, `--settle-after-turn ${bad} 必须拒绝`);
      }
      assert(usage().includes('--settle-after-turn'), '--help 缺 --settle-after-turn');
    });

    await check('--help 必须列全「排障/落盘」两个易忘开关', () => {
      // 体检失败时最需要的两个开关，如果 `--help` 里没有，操作者根本不会知道：
      //   · --keep-wire：失败时保留现场；
      //   · --force：覆盖既有夹具。
      const text = usage();
      assert(text.includes('--keep-wire'), '--help 缺 --keep-wire（失败排障通道不可发现）');
      assert(text.includes('--force'), '--help 缺 --force');
    });

    await check('失败原因带 error 标识摘要（自由文本绝不外露）', () => {
      // 401 凭据：给出 source + status + 码，操作者一眼知道是「没登录」而不是「引擎坏了」。
      assert(
        errorDigest({ source: 'provider', status: 401, code: 'provider.auth', message: 'Bearer sk-xxx invalid' }) ===
          'source=provider status=401 code=provider.auth',
        '标识摘要未按预期拼装（或把自由文本 message 带了出来）',
      );
      // 适配器常用「原始 message 兜底 code」：句子形态的 code 必须被丢弃。
      assert(
        errorDigest({ source: 'provider', code: 'request failed: 401 Unauthorized' }) === 'source=provider',
        '非标识符形态的 code 被外露了（可能带出 provider 原文）',
      );
      assert(errorDigest(null) === '', '空事件应给空摘要');
      // 失败消息真的把它带上（升维：从「1 条 error 事件」到「provider.auth 401」）。
      let message = '';
      try {
        assertScenarioOutcome(
          'basic-turn',
          { scenario: 'basic-turn', ended: 1, endTurn: 1, errors: 1, answerErrors: [], errorDigests: ['source=provider status=401 code=provider.auth'], activity: true },
          '/tmp',
          'claude',
        );
      } catch (err) {
        message = err instanceof Error ? err.message : String(err);
      }
      assert(
        message.includes('provider.auth') && message.includes('status=401'),
        `失败消息没带摘要：${message}`,
      );
    });

    await check('background：账本没被点亮即红（status{alive}/task.upsert 二选一）', () => {
      const heldEvents = [
        { type: 'turn.started', turnId: 1 },
        { type: 'background.status', change: 'started', alive: 1, pending: 0 },
        { type: 'background.task.upsert', task: { id: 't1', status: 'running' } },
        { type: 'background.task.settled', taskId: 't1', status: 'completed' },
        { type: 'background.status', change: 'terminated', alive: 0, pending: 0 },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false },
        { type: 'session.status', status: 'idle' },
      ];
      const base = { scenario: 'background', ended: 1, endTurn: 1, errors: 0, answerErrors: [], lifecycleEvents: heldEvents };
      assertScenarioOutcome('background', { ...base, backgroundTasks: 1, backgroundActive: 1 }, '/tmp', 'claude');
      const negatives = [
        [{ ...base, backgroundTasks: 0, backgroundActive: 0 }, /未观察到 background\.tasks|未观察到 background/],
        [{ ...base, backgroundTasks: 2, backgroundActive: 0 }, /active/],
        [{ ...base, backgroundTasks: 2, backgroundActive: 1, lifecycleEvents: [] }, /初始回合未开始/],
      ];
      for (const [report, pattern] of negatives) {
        let failed = false;
        let message = '';
        try {
          assertScenarioOutcome('background', report, '/tmp', 'claude');
        } catch (err) {
          failed = true;
          message = err instanceof Error ? err.message : String(err);
        }
        assert(failed && pattern.test(message), `background 断言未命中（期望 ${pattern}，实际 ${message}）`);
      }
    });

    await check('background(Kimi)：全任务/全回合结清才放行，半截与重叠假绿全部拒绝', async () => {
      const full = [
        { type: 'turn.started', turnId: 45 },
        { type: 'background.status', change: 'started', alive: 1, pending: 0 },
        { type: 'turn.ended', turnId: 45, stopReason: 'end_turn', backgroundPending: true },
        { type: 'background.status', change: 'terminated', alive: 0, pending: 1 },
        { type: 'turn.started', turnId: 46 },
        { type: 'background.status', change: 'reset', alive: 0, pending: 0 },
        { type: 'session.status', status: 'running' },
        { type: 'text.delta', turnId: 46, text: 'continued' },
        { type: 'turn.ended', turnId: 46 },
        { type: 'session.status', status: 'idle' },
      ];
      assert(backgroundContinuationProblems(full).length === 0, '完整生命周期被判据误伤');
      const overlap = [full[0], full[1], full[3], full[4], full[5], full[6], full[7], full[8], full[2], full[9]];
      assert(backgroundContinuationProblems(overlap).length === 0, '旧 prompt 在续跑后收尾被判据误伤');
      assertScenarioOutcome('background', {
        scenario: 'background', ended: 2, endTurn: 1, errors: 0, answerErrors: [],
        backgroundTasks: 2, backgroundActive: 1, lifecycleEvents: full,
      }, '/tmp', 'kimi');
      const negatives = [
        [full.slice(0, 4), /续跑 turn\.started/],
        [full.filter((event) => event.type !== 'background.status' || event.change !== 'terminated'), /任务终态/],
        [full.filter((event) => event.type !== 'turn.started' || event.turnId !== 46), /续跑 turn\.started/],
        [full.filter((event) => event.type !== 'session.status' || event.status !== 'running'), /session\.status=running/],
        [full.filter((event) => event.type !== 'text.delta'), /工具活动/],
        [full.filter((event) => event.type !== 'turn.ended' || event.turnId !== 46), /缺少 turn\.ended/],
        [full.filter((event) => event.type !== 'session.status' || event.status !== 'idle'), /session\.status=idle/],
        [full.filter((event) => event.type !== 'background.status' || event.change !== 'reset'), /账目未归零/],
        [full.filter((event) => event.type !== 'turn.ended' || event.turnId !== 45), /初始回合未收尾/],
        [[...full.slice(0, 7), { type: 'session.status', status: 'idle' }, ...full.slice(7)], /提前 idle/],
        [[...full.slice(0, 8), full[8], ...full.slice(8)], /重复 turn\.ended/],
        [full.map((event) => event.type === 'turn.ended' && event.turnId === 46 ? { ...event, stopReason: 'error' } : event), /不是成功终态/],
        [[...full.slice(0, 7), { type: 'background.task.upsert', task: { id: 'second', status: 'running' } }, ...full.slice(7)], /1 个后台任务未终态/],
        [[...full.slice(0, 6),
          { type: 'turn.started', turnId: 47 },
          { type: 'tool.upsert', turnId: 47, status: 'in_progress' },
          { type: 'turn.ended', turnId: 47, backgroundKind: 'compact' },
          { type: 'session.status', status: 'idle' },
          ...full.slice(6)], /提前 idle/],
        [full.map((event) => event.type === 'turn.ended' && event.turnId === 45
          ? { ...event, backgroundPending: false }
          : event).filter((event) => event.type !== 'background.status'), /待接续/],
      ];
      for (const [events, pattern] of negatives) {
        const problems = backgroundContinuationProblems(events);
        assert(problems.some((problem) => pattern.test(problem)), `判据未命中 ${pattern}：${problems.join('；')}`);
        let message = '';
        try {
          assertScenarioOutcome('background', {
            scenario: 'background', ended: 2, endTurn: 1, errors: 0, answerErrors: [],
            backgroundTasks: 2, backgroundActive: 1, lifecycleEvents: events,
          }, '/tmp', 'kimi');
        } catch (err) {
          message = err instanceof Error ? err.message : String(err);
        }
        assert(pattern.test(message), `background 续跑判据未命中（期望 ${pattern}，实际 ${message}）`);
      }

      const observer = createScenarioObserver('background');
      const adapter = {
        prompt: async () => {
          for (const event of full.slice(0, 5)) observer.emit(event);
          full.slice(5).forEach((event, index) => {
            setTimeout(() => observer.emit(event), (index + 1) * 20);
          });
        },
      };
      await runScenario(adapter, { scenario: 'background', engine: 'kimi', prompt: 'probe' }, observer, {
        settleMs: 0,
        activityTimeoutMs: 35,
      });
      assertScenarioOutcome('background', observer.report, '/tmp', 'kimi');

      const truncated = createScenarioObserver('background');
      let timedOut = false;
      try {
        await runScenario({
          prompt: async () => {
            for (const event of full.slice(0, 4)) truncated.emit(event);
          },
        }, { scenario: 'background', engine: 'kimi', prompt: 'probe' }, truncated, {
          settleMs: 0,
          activityTimeoutMs: 30,
        });
      } catch (err) {
        timedOut = /等待超时且证据不完整/.test(err instanceof Error ? err.message : String(err));
      }
      assert(timedOut, '缺证据时必须超时失败，不能静默写出半截录制');

      // 终态为 lost 的任务不能充当真实终态（防止 dispose 清理或丢态假绿）。
      const lostSettled = full
        .filter((event) => event.type !== 'background.status' || event.change !== 'terminated')
        .map((event) => event);
      lostSettled.splice(3, 0, { type: 'background.task.settled', taskId: 'bg-1', status: 'lost' });
      assert(
        backgroundLifecycleProblems('spontaneous-two-turn', lostSettled).some((p) => /任务终态/.test(p)),
        'status=lost 不应视为有效后台任务终态',
      );
      const lostUpsert = full
        .filter((event) => event.type !== 'background.status' || event.change !== 'terminated');
      lostUpsert.splice(3, 0, { type: 'background.task.upsert', task: { id: 'bg-1', status: 'lost' } });
      assert(
        backgroundLifecycleProblems('spontaneous-two-turn', lostUpsert).some((p) => /任务终态/.test(p)),
        'upsert status=lost 不应视为有效后台任务终态',
      );
    });

    await check('background(全引擎生命周期契约)：held-single-turn / intra-or-spontaneous / dispatch-pending / subagent-intra-turn / unsupported', () => {
      const heldEvents = [
        { type: 'turn.started', turnId: 1 },
        { type: 'background.status', change: 'started', alive: 1, pending: 0 },
        { type: 'background.task.upsert', task: { id: 'w1', status: 'running' } },
        { type: 'background.task.settled', taskId: 'w1', status: 'completed' },
        { type: 'background.status', change: 'terminated', alive: 0, pending: 0 },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false },
        { type: 'session.status', status: 'idle' },
      ];
      assert(backgroundLifecycleProblems('held-single-turn', heldEvents).length === 0, 'held-single-turn 正常态被误伤');
      assert(backgroundLifecycleProblems('intra-or-spontaneous', heldEvents).length === 0, 'intra-or-spontaneous(1-turn) 正常态被误伤');
      assert(
        backgroundLifecycleProblems('held-single-turn', [
          ...heldEvents.slice(0, 5),
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true },
          heldEvents[6],
        ]).some((p) => /backgroundPending=true/.test(p)),
        'held-single-turn 携带 backgroundPending:true 应被拒绝',
      );

      const twoTurn = [
        { type: 'turn.started', turnId: 1 },
        { type: 'background.status', change: 'started', alive: 1, pending: 0 },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true },
        { type: 'background.status', change: 'terminated', alive: 0, pending: 1 },
        { type: 'turn.started', turnId: 2 },
        { type: 'background.status', change: 'reset', alive: 0, pending: 0 },
        { type: 'session.status', status: 'running' },
        { type: 'text.delta', turnId: 2, text: 'done' },
        { type: 'turn.ended', turnId: 2, stopReason: 'background', backgroundPending: false },
        { type: 'session.status', status: 'idle' },
      ];
      assert(backgroundLifecycleProblems('intra-or-spontaneous', twoTurn).length === 0, 'intra-or-spontaneous(2-turn) 正常态被误伤');
      assert(
        backgroundLifecycleProblems('intra-or-spontaneous', twoTurn.slice(0, 4)).some((p) => /续跑 turn\.started/.test(p)),
        'intra-or-spontaneous 宣称待接续却缺 Turn 2 必须失败',
      );
      assertScenarioOutcome('background', {
        scenario: 'background', ended: 2, endTurn: 1, errors: 0, answerErrors: [],
        backgroundTasks: 2, backgroundActive: 1, lifecycleEvents: twoTurn,
      }, '/tmp', 'opencode');

      const dispatchOnly = [
        { type: 'turn.started', turnId: 1 },
        { type: 'background.status', change: 'started', alive: 1, pending: 0 },
        { type: 'background.task.upsert', task: { id: 'cmd-1', status: 'running' } },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true },
        { type: 'session.status', status: 'idle' },
      ];
      assert(backgroundLifecycleProblems('dispatch-pending', dispatchOnly).length === 0, 'dispatch-pending 正常态被误伤');
      assertScenarioOutcome('background', {
        scenario: 'background', ended: 1, endTurn: 1, errors: 0, answerErrors: [],
        backgroundTasks: 2, backgroundActive: 1, lifecycleEvents: dispatchOnly,
      }, '/tmp', 'antigravity');
      assert(
        backgroundLifecycleProblems('dispatch-pending', [
          dispatchOnly[0],
          { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: true },
          dispatchOnly[4],
        ]).some((p) => /激活/.test(p)),
        'dispatch-pending 缺少后台激活证据应失败',
      );

      const codexIntra = [
        { type: 'turn.started', turnId: 1 },
        { type: 'tool.upsert', turnId: 1, toolCallId: 'sub-1', toolKind: 'task', toolName: 'subagent', status: 'completed', content: { subagent: { transcriptIds: ['t1'] } } },
        { type: 'turn.ended', turnId: 1, stopReason: 'end_turn', backgroundPending: false },
        { type: 'session.status', status: 'idle' },
      ];
      assert(backgroundLifecycleProblems('subagent-intra-turn', codexIntra).length === 0, 'subagent-intra-turn 正常态被误伤');
      assertScenarioOutcome('background', {
        scenario: 'background', ended: 1, endTurn: 1, errors: 0, answerErrors: [],
        backgroundTasks: 1, backgroundActive: 1, lifecycleEvents: codexIntra,
      }, '/tmp', 'codex');
      assert(
        backgroundLifecycleProblems('unsupported', heldEvents).some((p) => /不支持/.test(p)),
        'unsupported 模式必须显式拒绝',
      );
    });

    await check('resume：两段边界 + 会话 id 是硬条件（缺一即红，不写盘）', () => {
      const base = { scenario: 'resume', ended: 1, endTurn: 1, errors: 0, answerErrors: [], resumeSessionId: 's1' };
      const phases = [
        { phase: 1, frames: 3 },
        { phase: 2, frames: 4 },
      ];
      assertScenarioOutcome('resume', { ...base, phases }, '/tmp', 'claude');
      const negatives = [
        [{ ...base, phases: [{ phase: 1, frames: 3 }] }, /两段/],
        [{ ...base, phases: [{ phase: 1, frames: 0 }, { phase: 2, frames: 4 }] }, /没有帧/],
        [{ ...base, resumeSessionId: '', phases }, /会话 id/],
        [{ ...base, ended: 0, endTurn: 0, phases }, /没有正常收尾/],
      ];
      for (const [report, pattern] of negatives) {
        let failed = false;
        let message = '';
        try {
          assertScenarioOutcome('resume', report, '/tmp', 'claude');
        } catch (err) {
          failed = true;
          message = err instanceof Error ? err.message : String(err);
        }
        assert(failed && pattern.test(message), `resume 断言未命中（期望 ${pattern}，实际 ${message}）`);
      }
    });

    await check('自动作答：permission.request 公开 answerPermission 选第一项（多选数组）', async () => {
      const observer = createScenarioObserver('question');
      const calls = [];
      bindScenarioAnswerer(observer, {
        answerPermission: (requestId, optionId) => calls.push({ requestId, optionId }),
      });
      observer.emit({
        type: 'permission.request',
        turnId: 1,
        requestId: 'q1',
        isQuestion: true,
        title: 'question',
        options: [
          { optionId: 'A', name: 'A', kind: 'option' },
          { optionId: 'B', name: 'B', kind: 'option' },
        ],
      });
      observer.emit({
        type: 'permission.request',
        turnId: 1,
        requestId: 'a1',
        isQuestion: false,
        title: 'approval',
        multiSelect: true,
        options: [{ optionId: 'once', name: 'once', kind: 'allow_once' }],
      });
      await new Promise((done) => setTimeout(done, 0));
      assert(calls.length === 2, '应自动作答两次');
      assert(calls[0].optionId === 'A', '单选应选第一项');
      assert(Array.isArray(calls[1].optionId) && calls[1].optionId[0] === 'once', '多选应传第一项数组');
      assert(observer.report.questions === 1, 'question 计数不符');
    });

    await check('cancel：等真实活动帧后公开 cancel，接受 cancelled 终态', async () => {
      const observer = createScenarioObserver('cancel');
      let cancelled = false;
      const adapter = {
        async prompt() {
          observer.emit({ type: 'text.delta', turnId: 1, text: 'activity' });
          await new Promise((done) => setTimeout(done, 0));
          observer.emit({ type: 'turn.ended', turnId: 1, stopReason: cancelled ? 'cancelled' : 'end_turn' });
        },
        async cancel() {
          cancelled = true;
        },
        answerPermission() {},
      };
      bindScenarioAnswerer(observer, adapter);
      await runScenario(
        adapter,
        { scenario: 'cancel', prompt: 'x' },
        observer,
        { settleMs: 0, activityTimeoutMs: 500 },
      );
      assert(cancelled, '公开 cancel 未被调用');
      assert(observer.report.cancelled === 1, '未记录 cancelled 终态');
      assertScenarioOutcome('cancel', observer.report, tempRoot);
      const fastObserver = createScenarioObserver('cancel');
      const fastAdapter = {
        async prompt() {
          fastObserver.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        },
        async cancel() {
          throw new Error('不应在回合结束后 cancel');
        },
        answerPermission() {},
      };
      bindScenarioAnswerer(fastObserver, fastAdapter);
      let beforeActivity = false;
      try {
        await runScenario(
          fastAdapter,
          { scenario: 'cancel', prompt: 'x' },
          fastObserver,
          { settleMs: 0, activityTimeoutMs: 100 },
        );
      } catch (err) {
        beforeActivity = /真实活动帧前/.test(err?.message ?? '');
      }
      assert(beforeActivity, '活动帧前结束的 cancel 场景必须拒绝');
      // claude/codex 的适配器发 interrupted：按引擎接受集放行，dsh 仍只认 cancelled。
      const interruptedReport = {
        ...observer.report,
        cancelled: 0,
        interrupted: 1,
        lastStop: 'interrupted',
      };
      assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'claude');
      assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'codex');
      let dshRejected = false;
      try {
        assertScenarioOutcome('cancel', interruptedReport, tempRoot, 'dsh');
      } catch (err) {
        dshRejected = /未收到 cancelled/.test(err?.message ?? '');
      }
      assert(dshRejected, 'dsh 的 cancel 不得接受 interrupted 终态');
    });

    await check('edit/question 断言：文件 + 原生工具卡 / 真实提问', () => {
      const dir = join(tempRoot, 'edit-check');
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'WIRE_EDIT.txt'), 'WIRE_EDIT_OK\n');
      const base = {
        errors: 0,
        answerErrors: [],
        endTurn: 1,
        lastStop: 'end_turn',
        cancelled: 0,
        approvals: 0,
        questions: 0,
        activity: true,
        toolCards: [],
      };
      assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'write' }] }, dir);
      let missingCard = false;
      try {
        assertScenarioOutcome('edit', { ...base, toolCards: [{ toolName: 'bash' }] }, dir);
      } catch (err) {
        missingCard = /原生 edit\/write/.test(err?.message ?? '');
      }
      assert(missingCard, '没有原生 edit/write 卡时必须拒绝');
      assertScenarioOutcome('question', { ...base, questions: 1 }, dir);
      let noQuestion = false;
      try {
        assertScenarioOutcome('question', { ...base, questions: 0 }, dir);
      } catch (err) {
        noQuestion = /isQuestion/.test(err?.message ?? '');
      }
      assert(noQuestion, '未发生提问时必须拒绝');
      // question-multi：一回合 ≥2 张提问卡才算多问流程；只有 1 张必须拒绝。
      assertScenarioOutcome('question-multi', { ...base, questions: 2 }, dir);
      let singleQuestion = false;
      try {
        assertScenarioOutcome('question-multi', { ...base, questions: 1 }, dir);
      } catch (err) {
        singleQuestion = /question-multi/.test(err?.message ?? '');
      }
      assert(singleQuestion, 'question-multi 只有 1 张提问卡时必须拒绝');
      assertScenarioOutcome(
        'approval',
        { ...base, approvals: 1, toolCards: [{ toolName: 'bash', toolKind: 'execute' }] },
        dir,
      );
      let noApproval = false;
      try {
        assertScenarioOutcome(
          'approval',
          { ...base, approvals: 0, toolCards: [{ toolName: 'bash', toolKind: 'execute' }] },
          dir,
        );
      } catch (err) {
        noApproval = /permission\.request/.test(err?.message ?? '');
      }
      assert(noApproval, '未发生审批时必须拒绝');
      assertScenarioOutcome(
        'subagent',
        { ...base, toolCards: [{ toolName: 'task', hasSubagent: true }] },
        dir,
      );
      let noSubagent = false;
      try {
        assertScenarioOutcome('subagent', { ...base, toolCards: [{ toolName: 'task' }] }, dir);
      } catch (err) {
        noSubagent = /子代理卡/.test(err?.message ?? '');
      }
      assert(noSubagent, '没有子代理卡时必须拒绝');
      // shell：等价证据 = 通用 execute kind，或引擎各自的命令工具名（大小写/词形不一）。
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'Bash' }] }, dir);
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'run_command' }] }, dir);
      assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'x', toolKind: 'execute' }] }, dir);
      let noShell = false;
      try {
        assertScenarioOutcome('shell', { ...base, toolCards: [{ toolName: 'read' }] }, dir);
      } catch (err) {
        noShell = /shell 工具卡/.test(err?.message ?? '');
      }
      assert(noShell, '没有命令卡时必须拒绝');
      // shell-error：判据看**终态卡**（2026-11-12 修：旧实现取第一张开卡 → 恒真）。
      assertScenarioOutcome(
        'shell-error',
        { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'failed' }] },
        dir,
        'claude',
      );
      // 开卡(in_progress)+终态(failed)：通过，且证明判据取的是最后一张。
      assertScenarioOutcome(
        'shell-error',
        {
          ...base,
          toolCards: [
            { toolName: 'Bash', toolKind: 'execute', status: 'in_progress' },
            { toolName: 'Bash', toolKind: 'execute', status: 'failed' },
          ],
        },
        dir,
        'claude',
      );
      // 只有开卡（没有终态）必须红 —— 旧实现正是在这里假绿。
      let onlyOpenFailed = false;
      try {
        assertScenarioOutcome(
          'shell-error',
          { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'in_progress' }] },
          dir,
          'claude',
        );
      } catch (err) {
        onlyOpenFailed = /未体现失败/.test(err?.message ?? '');
      }
      assert(onlyOpenFailed, '只有开卡（in_progress）时 shell-error 必须拒绝');
      // 协议不把非零退出映射到状态机的引擎（antigravity/dsh/pi）：终态 completed 放行。
      for (const statuslessEngine of ['antigravity', 'dsh', 'pi']) {
        assertScenarioOutcome(
          'shell-error',
          { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'completed' }] },
          dir,
          statuslessEngine,
        );
      }
      for (const failMappedEngine of ['claude', 'opencode']) {
        let shellErrorGreen = false;
        try {
          assertScenarioOutcome(
            'shell-error',
            { ...base, toolCards: [{ toolName: 'Bash', toolKind: 'execute', status: 'completed' }] },
            dir,
            failMappedEngine,
          );
        } catch (err) {
          shellErrorGreen = /未体现失败/.test(err?.message ?? '');
        }
        assert(shellErrorGreen, `shell-error 在 ${failMappedEngine} 命令卡 completed 时必须拒绝`);
      }
      // plan：模式与真实计划输出缺一不可（正文、plan.update、计划产物均可）。
      assertScenarioOutcome('plan', { ...base, planModeAcks: 1, planOutput: true }, dir);
      let planNotApplied = false;
      try {
        assertScenarioOutcome('plan', { ...base, planModeAcks: 0, planOutput: true }, dir);
      } catch (err) {
        planNotApplied = /planMode:true/.test(err?.message ?? '');
      }
      assert(planNotApplied, 'plan 没有 modes.update{planMode:true} 时必须拒绝');
      let planOutputMissing = false;
      try {
        assertScenarioOutcome('plan', { ...base, planModeAcks: 1, planOutput: false }, dir);
      } catch (err) {
        planOutputMissing = /计划正文/.test(err?.message ?? '');
      }
      assert(planOutputMissing, 'plan 只有模式旗标、没有计划输出时必须拒绝');
      // steer：只认「受理」结果（adapter.steer 返回 true）；false 必须红。
      assertScenarioOutcome('steer', { ...base, steerAccepted: true }, dir);
      let steerRejected = false;
      try {
        assertScenarioOutcome('steer', { ...base, steerAccepted: false }, dir);
      } catch (err) {
        steerRejected = /未被受理/.test(err?.message ?? '');
      }
      assert(steerRejected, 'steer 未被受理时必须拒绝');
    });

    await check('wire.jsonl 可逐行解析回放（结构未被打碎）', () => {
      const recorder = new WireRecorder({ pathTokens });
      recorder.record('http', 'out', { method: 'GET', url: 'http://x/<home>' });
      recorder.record('ws', 'in', { type: 'delta', text: 'hello' });
      recorder.record('rpc', 'out', { type: 'prompt', id: 'p1' });
      const lines = wireJsonl(recorder, 'selftest').trim().split('\n');
      assert(lines[0].startsWith('//'), '首行应允许注释');
      const frames = lines.slice(1).map((line) => JSON.parse(line));
      assert(frames.length === 3, '可回放帧数不符');
      for (const frame of frames) {
        assert(typeof frame.channel === 'string' && typeof frame.direction === 'string', '帧缺少 channel/direction');
        assert('payload' in frame, '帧缺少 payload');
      }
    });

    await check('参数校验：注册表六引擎/非法值/默认输出', () => {
      const parsed = parseArgs(['--engine', 'kimi', '--scenario', 'basic-turn']);
      assert(parsed.engine === 'kimi' && parsed.scenario === 'basic-turn', '合法参数解析失败');
      assert(parsed.output.endsWith(join('test', 'snapshots', 'kimi', 'basic-turn')), '默认输出路径不符');
      // 配置档：默认 probe-default；permission-ask 只对 opencode 放行；非法标识拒绝。
      assert(parseArgs(['--engine', 'opencode']).configProfile === 'probe-default', '默认配置档必须 probe-default');
      assert(
        parseArgs(['--engine', 'opencode', '--config-profile', 'permission-ask']).configProfile ===
          'permission-ask',
        '--config-profile 未透传',
      );
      for (const badProfile of ['', 'Permission_Ask', '-x']) {
        let rejectedProfile = false;
        try {
          parseArgs(['--engine', 'opencode', '--config-profile', badProfile]);
        } catch {
          rejectedProfile = true;
        }
        assert(rejectedProfile, `--config-profile ${JSON.stringify(badProfile)} 必须拒绝`);
      }
      let profileLeak = false;
      try {
        parseArgs(['--engine', 'kimi', '--config-profile', 'permission-ask']);
      } catch (err) {
        profileLeak = /目前只对 opencode 实现/.test(err instanceof Error ? err.message : String(err));
      }
      assert(profileLeak, '非 opencode 引擎声明 permission-ask 档必须拒绝（不许谎报配置档）');
      // 静默看门狗：默认不开（undefined = 用 240s 默认值），显式给正数秒才生效；
      // 0 / 负数 / 非数字必须拒绝（否则会把「关掉看门狗」误当合法配置）。
      assert(parseArgs(['--engine', 'kimi']).idleTimeoutSec === undefined, '默认不应设置 idleTimeoutSec');
      assert(parseArgs(['--engine', 'kimi', '--idle-timeout', '30']).idleTimeoutSec === 30, 'idle-timeout 解析失败');
      for (const badValue of ['0', '-5', 'abc']) {
        let rejected = false;
        try {
          parseArgs(['--engine', 'kimi', '--idle-timeout', badValue]);
        } catch {
          rejected = true;
        }
        assert(rejected, `--idle-timeout ${badValue} 必须拒绝`);
      }
      // 注册表：新引擎的 normalizer/protocolGen 必须与未来 replay 夹具完全一致；
      // 只加 bundle 导出、忘了注册表时 CLI 必须立刻拒（不能落到 omp 兜底）。
      const expectedDefaults = {
        claude: { normalizer: 'claude.streamJson', protocolGen: 'claude.stream.v1' },
        codex: { normalizer: 'codex.appServer', protocolGen: 'codex.appserver.v1' },
        antigravity: { normalizer: 'antigravity.acp', protocolGen: 'antigravity.acp.v1' },
      };
      for (const [engine, expected] of Object.entries(expectedDefaults)) {
        const defaults = engineDefaults(engine);
        assert(defaults.normalizer === expected.normalizer, `${engine} normalizer 登记不符`);
        assert(defaults.protocolGen === expected.protocolGen, `${engine} protocolGen 登记不符`);
        const parsedEngine = parseArgs(['--engine', engine, '--scenario', 'basic-turn']);
        assert(
          parsedEngine.output.endsWith(join('test', 'snapshots', engine, 'basic-turn')),
          `${engine} 默认输出路径不符`,
        );
      }
      for (const engine of ['dsh', 'kimi', 'omp']) {
        const defaults = engineDefaults(engine);
        assert(defaults.normalizer && defaults.protocolGen, `${engine} 默认值丢失`);
      }
      let badEngine = false;
      try {
        parseArgs(['--engine', 'nope']);
      } catch (err) {
        badEngine = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(badEngine, '非法引擎必须报 BAD_ARGS');
      let derivedMessage = '';
      try {
        engineDefaults('nope');
      } catch (err) {
        derivedMessage = err?.message ?? '';
      }
      // 报错文案必须从注册表派生（禁止再硬写三个引擎名）。
      for (const engine of ENGINE_NAMES) {
        assert(derivedMessage.includes(engine), `引擎报错未从注册表派生：缺少 ${engine}`);
      }
      assert(ENGINE_NAMES.length === 8, `注册表引擎数应为 8，实际 ${ENGINE_NAMES.length}`);
      let badScenario = false;
      try {
        parseArgs(['--engine', 'omp', '--scenario', '../escape']);
      } catch (err) {
        badScenario = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(badScenario, '路径穿越场景名必须报 BAD_ARGS');
      for (const dot of ['.', '..']) {
        let dotRejected = false;
        try {
          parseArgs(['--engine', 'omp', '--scenario', dot]);
        } catch (err) {
          dotRejected = err?.code === RecorderErrorCode.BAD_ARGS;
        }
        assert(dotRejected, `--scenario ${dot} 必须报 BAD_ARGS`);
      }
      assert(parseArgs(['--engine', 'omp', '--use-real-home']).useRealHome === true, '--use-real-home 未解析');
    });

    await check('Pre-flight 健康探针：缺二进制/探测失败不重试（PREFLIGHT_FAILED），健康探测放行', async () => {
      const pf = parseArgs(['--engine', 'claude', '--preflight']);
      assert(pf.preflight === true && pf.engine === 'claude', '--preflight 解析失败');
      assert(usage().includes('--preflight') && usage().includes('--retry') && usage().includes('--resume-dir'), 'usage 缺新开关');

      let missingThrew;
      try {
        await runPreflightProbe({
          engine: 'claude',
          mod: { resolveClaudeCli: () => ({ command: '/nonexistent/claude-bin', args: ['--version'] }) },
          existsImpl: () => false,
        });
      } catch (err) {
        missingThrew = err;
      }
      assert(
        missingThrew?.code === RecorderErrorCode.PREFLIGHT_FAILED && missingThrew?.retryable === false,
        '缺失 CLI 二进制必须抛 PREFLIGHT_FAILED 且 retryable=false',
      );

      let badVerThrew;
      try {
        await runPreflightProbe({
          engine: 'codex',
          mod: { resolveCodexCli: () => ({ command: 'codex', args: ['--version'] }) },
          spawnSyncImpl: () => ({ status: 1, stdout: '', stderr: 'not logged in' }),
        });
      } catch (err) {
        badVerThrew = err;
      }
      assert(
        badVerThrew?.code === RecorderErrorCode.PREFLIGHT_FAILED && badVerThrew?.retryable === false,
        '--version 退出非 0 必须抛 PREFLIGHT_FAILED 且 retryable=false',
      );

      const healthy = await runPreflightProbe({
        engine: 'codex',
        mod: { resolveCodexCli: () => ({ command: 'codex', args: ['--version'] }) },
        spawnSyncImpl: () => ({ status: 0, stdout: 'codex-cli 0.99.0', stderr: '' }),
      });
      assert(healthy.ok === true && healthy.version === '0.99.0', '健康探针应通过并返回版本号');
    });

    await check('单场景 --retry 与 --resume-dir 断点续录：已录跳过/瞬态重试/不可重试快fail', async () => {
      for (const badRetry of ['-1', '1.5', 'abc']) {
        let rejected = false;
        try {
          parseArgs(['--engine', 'kimi', '--retry', badRetry]);
        } catch (err) {
          rejected = err?.code === RecorderErrorCode.BAD_ARGS;
        }
        assert(rejected, `--retry ${badRetry} 必须报 BAD_ARGS`);
      }
      const resumeDir = join(tempRoot, 'resume-batch');
      let conflict = false;
      try {
        parseArgs(['--engine', 'kimi', '--resume-dir', resumeDir, '--output', join(tempRoot, 'other')]);
      } catch (err) {
        conflict = err?.code === RecorderErrorCode.BAD_ARGS;
      }
      assert(conflict, '--resume-dir 与 --output 互斥');

      // 不可重试错误（PREFLIGHT_FAILED）绝对不能重试
      let preflightAttempts = 0;
      try {
        await runWithRetry(
          async () => {
            preflightAttempts += 1;
            throw new EngineWireRecorderError(RecorderErrorCode.PREFLIGHT_FAILED, 'missing cli');
          },
          { retry: 3 },
        );
      } catch {
        /* expected */
      }
      assert(preflightAttempts === 1, `不可重试错误应只跑 1 次，实际 ${preflightAttempts}`);

      // 可重试错误（RECORD_FAILED）重试后成功
      let transientAttempts = 0;
      const recovered = await runWithRetry(
        async () => {
          transientAttempts += 1;
          if (transientAttempts < 3) {
            throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, 'transient glitch');
          }
          return 'ok';
        },
        { retry: 2 },
      );
      assert(recovered === 'ok' && transientAttempts === 3, `可重试失败应第 3 次成功，实际 ${transientAttempts}`);

      // 断点续录：已写 recorded 场景自动跳过且不被覆盖，未录/失败场景补录
      const passedDir = join(resumeDir, 'basic-turn');
      const rec = new WireRecorder();
      rec.record('http', 'out', { method: 'POST', url: 'https://host.test/a' });
      rec.record('http', 'in', { status: 200 });
      rec.record('ws', 'out', { op: 'ping' });
      rec.record('ws', 'in', { op: 'pong' });
      writeRecording(passedDir, rec, {
        engine: 'kimi',
        scenario: 'basic-turn',
        description: 'existing',
        engineVersion: '1.0.0',
        engineVersionSource: 'probe',
        normalizer: 'kimi.kap.wire',
        driverType: 'adapter',
        recordedAt: '2026-01-01T00:00:00.000Z',
      });
      const failedDir = join(resumeDir, 'shell');
      mkdirSync(failedDir, { recursive: true });
      writeFileSync(join(failedDir, 'wire.failed.jsonl'), '{}\n');

      const parsedBatch = parseArgs([
        '--engine',
        'kimi',
        '--resume-dir',
        resumeDir,
        '--scenarios',
        'basic-turn,shell',
        '--retry',
        '1',
      ]);
      const ran = [];
      let shellCalls = 0;
      const batchRes = await recordBatchWithResume(parsedBatch, {
        recordFn: async (itemArgs) => {
          ran.push(itemArgs.scenario);
          if (itemArgs.scenario === 'shell') {
            shellCalls += 1;
            if (shellCalls === 1) throw new EngineWireRecorderError(RecorderErrorCode.RECORD_FAILED, 'flaky');
          }
          return {
            output: itemArgs.output,
            frames: 4,
            engineVersion: '1.0.0',
            protocolGen: 'kimi.kap.wire.v2',
            stopReason: 'end_turn',
            scenario: itemArgs.scenario,
            configProfile: 'probe-default',
            isolation: { home: 'real', cwd: 'temp' },
          };
        },
      });
      assert(ran.filter((s) => s === 'basic-turn').length === 0, '已有 recorded 产物必须跳过，不重录');
      assert(shellCalls === 2, `shell 瞬态失败应重试 1 次后成功（共 2 次），实际 ${shellCalls}`);
      assert(batchRes.skipped.includes('basic-turn') && batchRes.recorded.includes('shell'), '批量续录汇总不正确');
      const existingSnap = JSON.parse(readFileSync(join(passedDir, 'snapshot.json'), 'utf8'));
      assert(existingSnap.recordedAt === '2026-01-01T00:00:00.000Z', '已通过场景的 snapshot 被篡改');
    });

    await check('question-choice-free-text & sanitizer 协议哨兵保真与两步接力校验', () => {
      const rec = new WireRecorder();
      rec.record('rpc', 'in', {
        type: 'extension_ui_request',
        id: 'ui-sel-1',
        method: 'select',
        title: 'Choose one',
        options: ['Secret Option A', 'Secret Option B', 'Other (type your own)'],
      });
      rec.record('rpc', 'out', {
        type: 'extension_ui_response',
        id: 'ui-sel-1',
        value: 'Other (type your own)',
      });
      rec.record('rpc', 'in', {
        type: 'extension_ui_request',
        id: 'ui-inp-2',
        method: 'input',
        title: 'Enter custom value',
      });
      rec.record('rpc', 'out', {
        type: 'extension_ui_response',
        id: 'ui-inp-2',
        value: 'WIRE_FREE_TEXT_ANSWER',
      });
      const selectOpts = rec.lines[0].payload.options;
      assert(
        selectOpts[0].startsWith('<text:length=') &&
          selectOpts[1].startsWith('<text:length=') &&
          selectOpts[2] === 'Other (type your own)',
        `select options 应仅保真 Other 哨兵并脱敏业务选项：${JSON.stringify(selectOpts)}`,
      );
      assert(
        rec.lines[1].payload.value === 'Other (type your own)',
        '出站 Other 哨兵应原样保真供回放校验',
      );
      assert(
        String(rec.lines[3].payload.value).startsWith('<text:length='),
        '出站用户自由文本必须继续脱敏为占位串',
      );
      assert(
        rec.outboundEvidence.sentFreeTextMarker === true &&
          rec.outboundEvidence.ompFallbackSelectUsed === true &&
          rec.outboundEvidence.ompSelectOtherSent === true &&
          rec.outboundEvidence.ompFollowupValueSent === true,
        `outboundEvidence 未完整记录两步接力：${JSON.stringify(rec.outboundEvidence)}`,
      );

      const validReport = {
        scenario: 'question-choice-free-text',
        ended: 1,
        endTurn: 1,
        errors: 0,
        answerErrors: [],
        questions: 1,
        choiceQuestionCards: 1,
        freeTextNotes: ['WIRE_FREE_TEXT_ANSWER'],
        toolCards: [{ toolCallId: 'ask-1', toolName: 'ask', status: 'completed' }],
        outboundEvidence: rec.outboundEvidence,
      };
      assertScenarioOutcome('question-choice-free-text', validReport, '/tmp', 'omp');

      // 反例 1：仅本端 resolved.note 有值，但出站未发自由文本标记 -> 必须红
      let threwNoOutbound = false;
      try {
        assertScenarioOutcome(
          'question-choice-free-text',
          {
            ...validReport,
            outboundEvidence: { ...rec.outboundEvidence, sentFreeTextMarker: false },
          },
          '/tmp',
          'omp',
        );
      } catch {
        threwNoOutbound = true;
      }
      assert(threwNoOutbound, '缺少真实出站自由文本标记时必须报错');

      // 反例 2：提问工具卡终态 failed -> 必须红
      let threwToolFailed = false;
      try {
        assertScenarioOutcome(
          'question-choice-free-text',
          {
            ...validReport,
            toolCards: [{ toolCallId: 'ask-1', toolName: 'ask', status: 'failed' }],
          },
          '/tmp',
          'omp',
        );
      } catch {
        threwToolFailed = true;
      }
      assert(threwToolFailed, '提问工具卡 failed 时必须报错');

      // 反例 3：omp 回退 select 弹了 2 张卡 -> 必须红
      let threwTwoCards = false;
      try {
        assertScenarioOutcome(
          'question-choice-free-text',
          {
            ...validReport,
            questions: 2,
          },
          '/tmp',
          'omp',
        );
      } catch {
        threwTwoCards = true;
      }
      assert(threwTwoCards, 'omp 回退 select 弹出第 2 张提问卡时必须报错');
    });

    await check('subagent-stats 观察器与脱敏 sideChannelSchema 零隐私校验', async () => {
      const schema = extractSanitizedSideChannelSchema('antigravity.subagent.brain', [
        {
          step_index: 1,
          type: 'PLANNER_RESPONSE',
          created_at: '2026-11-28T00:00:00.000Z',
          input_tokens: 300,
          output_tokens: 45,
          tool_calls: [
            { name: 'read_file', args: { Path: '/home/alice/repo/secret.ts' } },
            { name: 'bash', status: 'completed', duration_ms: 120, input: { secretFlag: true } },
          ],
          answers: { 'secret question': 'yes' },
          metadata: { rawToken: 'secret' },
          content: 'SENSITIVE BODY TEXT',
        },
      ]);
      assert(schema.binding === 'antigravity.subagent.brain', 'sideChannelSchema binding 应匹配');
      assert(schema.metrics.stepMetricCount === 1, 'stepMetricCount 应为 1');
      assert(schema.metrics.timestampCount === 1, 'timestampCount 应为 1');
      assert(schema.metrics.toolCallCount === 2, 'toolCallCount 应为 2');
      assert(schema.keyPaths.includes('tool_calls[].name'), '应保留脱敏路径 tool_calls[].name');
      assert(schema.keyPaths.includes('tool_calls[].status'), '应遍历后续数组元素提取 tool_calls[].status');
      const forbiddenSegs = new Set(['args', 'input', 'arguments', 'answers', 'metadata', 'env', 'headers', 'rawInput', 'rawOutput']);
      assert(
        !schema.keyPaths.some((p) => p.split(/[.[\]]+/).some((seg) => forbiddenSegs.has(seg))),
        `sideChannelSchema 禁止记录 args/input/answers/metadata 键路径：${JSON.stringify(schema.keyPaths)}`,
      );
      const serialized = JSON.stringify(schema);
      mustNotContain(serialized, '/home/alice', 'sideChannelSchema');
      mustNotContain(serialized, 'SENSITIVE BODY', 'sideChannelSchema');
      const privacyHits = scanText(serialized);
      assert(privacyHits.length === 0, `sideChannelSchema 不得触发隐私守卫：${JSON.stringify(privacyHits)}`);

      const statsReport = {
        scenario: 'subagent-stats',
        ended: 1,
        endTurn: 1,
        errors: 0,
        answerErrors: [],
        backgroundDrainTimedOut: false,
        subagentCards: [{ toolCallId: 'tc-1', status: 'completed', statsKeys: ['totalTokens', 'totalToolUseCount'] }],
      };
      assertScenarioOutcome('subagent-stats', statsReport, tempRoot, 'kimi');
      let threwTimeout = false;
      try {
        assertScenarioOutcome('subagent-stats', { ...statsReport, backgroundDrainTimedOut: true }, tempRoot, 'kimi');
      } catch {
        threwTimeout = true;
      }
      assert(threwTimeout, 'subagent-stats 超时标记为 true 必须拒绝');

      // P1-2: waitForBackgroundSettled 须同时看 background.status.alive 与在途 subagent 卡
      const bgObs = createScenarioObserver('subagent-stats', 'kimi');
      bgObs.beginPrompt();
      bgObs.emit({ type: 'background.status', alive: 1, pending: 0 });
      const timedOutAlive = await bgObs.waitForBackgroundSettled(30);
      assert(timedOutAlive === false, 'background.status alive=1 时 waitForBackgroundSettled 不得提前返回');
      bgObs.emit({ type: 'background.status', alive: 0, pending: 0 });
      bgObs.emit({ type: 'tool.upsert', toolCallId: 'sub-1', toolKind: 'task', status: 'in_progress', content: { subagent: {} } });
      const timedOutCard = await bgObs.waitForBackgroundSettled(30);
      assert(timedOutCard === false, '子代理卡仍为 in_progress 时 waitForBackgroundSettled 不得提前返回');
      bgObs.emit({ type: 'tool.upsert', toolCallId: 'sub-1', toolKind: 'task', status: 'completed', content: { subagent: { stats: { totalTokens: 10 } } } });
      const settledAll = await bgObs.waitForBackgroundSettled(500);
      assert(settledAll === true, 'alive=0 且子代理卡 completed 后 waitForBackgroundSettled 应返回 true');

      // alive=0 但 pending>0 仍阻塞 waitForBackgroundSettled；以及真实异步 setTimeout 唤醒等待链路
      bgObs.emit({ type: 'background.status', alive: 0, pending: 1 });
      const timedOutPending = await bgObs.waitForBackgroundSettled(30);
      assert(timedOutPending === false, 'background.status alive=0 但 pending=1 时 waitForBackgroundSettled 不得提前返回');
      const asyncObs = createScenarioObserver('subagent-stats', 'kimi');
      asyncObs.beginPrompt();
      asyncObs.emit({ type: 'background.status', alive: 0, pending: 1 });
      const waitPromise = asyncObs.waitForBackgroundSettled(500);
      setTimeout(() => {
        asyncObs.emit({ type: 'background.status', alive: 0, pending: 0 });
      }, 20);
      const wokeAsync = await waitPromise;
      assert(wokeAsync === true, '异步 pending=1 -> 0 后 waitForBackgroundSettled 必须被真实唤醒并返回 true');

      // Antigravity 旁路：1) 软链父目录逃逸被拒
      const agyRoot = join(tempRoot, 'agy-sec');
      const agyDefaultHome = join(agyRoot, 'default-home');
      const agyOutsideDir = join(agyRoot, 'outside-secret');
      mkdirSync(join(agyDefaultHome, '.gemini', 'antigravity-cli', 'brain'), { recursive: true });
      mkdirSync(join(agyOutsideDir, '.system_generated', 'logs'), { recursive: true });
      const escapedChildId = 'aaaaaaaa-1111-2222-3333-444444444444';
      const outsideTranscript = join(agyOutsideDir, '.system_generated', 'logs', 'transcript.jsonl');
      writeFileSync(outsideTranscript, `${JSON.stringify({ step_index: 1, input_tokens: 999 })}\n`);
      const symlinkChildDir = join(agyDefaultHome, '.gemini', 'antigravity-cli', 'brain', escapedChildId);
      symlinkSync(agyOutsideDir, symlinkChildDir, process.platform === 'win32' ? 'junction' : 'dir');
      assert(
        findAntigravityChildTranscriptFile(escapedChildId, 1, { tempHome: agyDefaultHome, electronHome: agyDefaultHome }) === undefined,
        'Antigravity 父目录软链逃逸必须被 realpathSync+isWithinDir 拒绝',
      );
      const escapeObs = createScenarioObserver('subagent-stats', 'antigravity');
      escapeObs.emit({
        type: 'tool.upsert',
        toolCallId: 'sub-escape',
        toolKind: 'task',
        status: 'completed',
        content: { subagent: { sessionFile: join(symlinkChildDir, '.system_generated', 'logs', 'transcript.jsonl') } },
      });
      assert(
        escapeObs.getSubagentSessionFiles().length === 1,
        `单数 sessionFile 必须被 observer 采集，实际 ${escapeObs.getSubagentSessionFiles().length}`,
      );
      assert(
        readAntigravitySideChannelSchema(escapeObs, 1, { tempHome: agyDefaultHome, electronHome: agyDefaultHome }) === undefined,
        'Antigravity sessionFile 软链逃逸必须被拦截',
      );

      // Antigravity 旁路：2) accountSlot=2 优先于 ~/.gemini/antigravity-cli
      const agySlotTemp = join(agyRoot, 'slot-temp');
      const agyFallbackHome = join(agyRoot, 'fallback-home');
      const slotChildId = 'bbbbbbbb-1111-2222-3333-444444444444';
      const fallbackLogs = join(agyFallbackHome, '.gemini', 'antigravity-cli', 'brain', slotChildId, '.system_generated', 'logs');
      const slot2Logs = join(agySlotTemp, 'electron-user-data', 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'brain', slotChildId, '.system_generated', 'logs');
      mkdirSync(fallbackLogs, { recursive: true });
      mkdirSync(slot2Logs, { recursive: true });
      writeFileSync(join(fallbackLogs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 1 })}\n`);
      writeFileSync(
        join(slot2Logs, 'transcript.jsonl'),
        `${JSON.stringify({ step_index: 1, model_usage: { total_tokens: 20 } })}\n${JSON.stringify({ step_index: 2, output_tokens: 30 })}\n`,
      );
      const slotObs = createScenarioObserver('subagent-stats', 'antigravity');
      slotObs.emit({ type: 'tool.upsert', toolCallId: 'sub-slot', toolKind: 'task', status: 'completed', content: { subagent: { transcriptIds: [slotChildId] } } });
      const slotSide = readAntigravitySideChannelSchema(slotObs, 2, { tempRoot: agySlotTemp, tempHome: agyFallbackHome, electronHome: agyFallbackHome });
      assert(
        slotSide?.sideChannelSchema?.recordCount === 2 && slotSide.sideChannelSchema.keyPaths.includes('model_usage.total_tokens'),
        `slot=2 必须优先于默认 ~/.gemini/antigravity-cli，实际 ${JSON.stringify(slotSide)}`,
      );

      // Antigravity 旁路：3) 单数 sessionFile 双别名与 childIds 同 child 不重复读 transcript.jsonl + transcript_full.jsonl
      const dedupChildId = 'cccccccc-1111-2222-3333-444444444444';
      const dedupLogs = join(agySlotTemp, 'electron-user-data', 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'brain', dedupChildId, '.system_generated', 'logs');
      mkdirSync(dedupLogs, { recursive: true });
      writeFileSync(join(dedupLogs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n`);
      writeFileSync(
        join(dedupLogs, 'transcript_full.jsonl'),
        `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n${JSON.stringify({ step_index: 2, output_tokens: 5 })}\n`,
      );
      const dedupObs = createScenarioObserver('subagent-stats', 'antigravity');
      dedupObs.emit({
        type: 'tool.upsert',
        toolCallId: 'sub-dedup-1',
        toolKind: 'task',
        status: 'completed',
        content: { subagent: { sessionFile: join(dedupLogs, 'transcript.jsonl') } },
      });
      dedupObs.emit({
        type: 'tool.upsert',
        toolCallId: 'sub-dedup-2',
        toolKind: 'task',
        status: 'completed',
        content: {
          subagent: {
            transcriptIds: [dedupChildId],
            sessionFile: join(dedupLogs, 'transcript_full.jsonl'),
          },
        },
      });
      assert(
        dedupObs.getSubagentSessionFiles().length === 2 && dedupObs.getSubagentChildIds().length === 1,
        `双别名去重前置采样应为 2 files / 1 child，实际 ${dedupObs.getSubagentSessionFiles().length} / ${dedupObs.getSubagentChildIds().length}`,
      );
      const dedupSide = readAntigravitySideChannelSchema(dedupObs, 2, { tempRoot: agySlotTemp, tempHome: agyFallbackHome, electronHome: agyFallbackHome });
      assert(
        dedupSide?.sideChannelSchema?.recordCount === 2,
        `同一 child 的 sessionFile 与 childIds 不得重复读导致计数翻倍，实际 ${dedupSide?.sideChannelSchema?.recordCount}`,
      );

      // Antigravity 旁路：3b) coveredChildIds 拦二次补读：sessionFile 仅传 1 条的 transcript.jsonl，同目录另有 2 条的 transcript_full.jsonl
      const coveredChildId = 'FEDCBA22-3333-4444-5555-666666666666';
      const coveredLogs = join(agySlotTemp, 'electron-user-data', 'antigravity', 'accounts', 'slot-2', 'home', '.gemini', 'antigravity-cli', 'brain', coveredChildId, '.system_generated', 'logs');
      mkdirSync(coveredLogs, { recursive: true });
      writeFileSync(join(coveredLogs, 'transcript.jsonl'), `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n`);
      writeFileSync(
        join(coveredLogs, 'transcript_full.jsonl'),
        `${JSON.stringify({ step_index: 1, input_tokens: 10 })}\n${JSON.stringify({ step_index: 2, output_tokens: 5 })}\n`,
      );
      const coveredObs = createScenarioObserver('subagent-stats', 'antigravity');
      coveredObs.emit({
        type: 'tool.upsert',
        toolCallId: 'sub-covered',
        toolKind: 'task',
        status: 'completed',
        content: {
          subagent: {
            transcriptIds: [coveredChildId],
            sessionFile: join(coveredLogs, 'transcript.jsonl'),
          },
        },
      });
      assert(
        coveredObs.getSubagentSessionFiles().length === 1 && coveredObs.getSubagentChildIds().length === 1,
        `coveredChildIds 前置采样应为 1 file / 1 child，实际 ${coveredObs.getSubagentSessionFiles().length} / ${coveredObs.getSubagentChildIds().length}`,
      );
      const coveredSide = readAntigravitySideChannelSchema(coveredObs, 2, { tempRoot: agySlotTemp, tempHome: agyFallbackHome, electronHome: agyFallbackHome });
      assert(
        coveredSide?.sideChannelSchema?.recordCount === 1,
        `coveredChildIds 必须拦截 childIds 回退重读 transcript_full.jsonl（期望 1，实际 ${coveredSide?.sideChannelSchema?.recordCount}）`,
      );

      // Antigravity 旁路：4) 白名单协议容器控制：tool_calls[].parameters 与 files 动态键绝不进入 keyPaths
      const whitelistSchema = extractSanitizedSideChannelSchema('antigravity.subagent.brain', [
        {
          step_index: 1,
          input_tokens: 50,
          tool_calls: [{ name: 'read_file', parameters: { SecretPath: '/tmp/a', Flag: true } }],
          files: { '/Users/alice/secret.ts': { lines: 10 } },
          variables: { SECRET_API_KEY: 'x' },
        },
      ]);
      assert(
        whitelistSchema.keyPaths.includes('tool_calls[].name') &&
          !whitelistSchema.keyPaths.some((p) => p.includes('SecretPath') || p.includes('secret.ts') || p.includes('SECRET_API_KEY') || p.includes('tool_calls[].parameters')),
        `tool_calls[].parameters 与 files/variables 动态键绝不得进入 keyPaths：${JSON.stringify(whitelistSchema.keyPaths)}`,
      );

      // P1-7: DSH tool-call / tool/call 非法工具名不得绕过脱敏
      const dshSafe = sanitizeForWire({
        type: 'tool/call',
        data: { name: 'read_file', path: '/tmp/a', extra: 'secret' },
      });
      assert(dshSafe.data.name === 'read_file', 'DSH 白名单工具名应保留');
      const dshMcp = sanitizeForWire({ type: 'tool-call', name: 'mcp_github_get_issue' });
      assert(dshMcp.name === 'mcp_github_get_issue', 'DSH mcp_ 工具名应保留');
      const dshSpoof1 = sanitizeForWire({ type: 'tool-call', name: 'read-secret-notes' });
      assert(
        String(dshSpoof1.name).startsWith('<text:length='),
        `DSH 伪造 tool-call name 必须脱敏，实际 ${JSON.stringify(dshSpoof1)}`,
      );
      const dshSpoof2 = sanitizeForWire({ type: 'tool/call', data: { name: 'exfiltrate-user-secrets' } });
      assert(
        String(dshSpoof2.data.name).startsWith('<text:length='),
        `DSH 伪造 tool/call data.name 必须脱敏，实际 ${JSON.stringify(dshSpoof2)}`,
      );
    });

    await check('model-hot-switch 探针：工具窗口内调用 setModel + wire 分类正反例', async () => {
      const switched = [];
      const obs = createScenarioObserver('model-hot-switch', 'opencode');
      const adapter = {
        async prompt() {
          obs.emit({ type: 'turn.started', turnId: 1 });
          obs.emit({ type: 'tool.upsert', toolCallId: 't1', toolName: 'bash', status: 'in_progress' });
          await new Promise((done) => setTimeout(done, 10));
          obs.emit({ type: 'tool.upsert', toolCallId: 't1', toolName: 'bash', status: 'completed' });
          obs.emit({ type: 'turn.ended', turnId: 1, stopReason: 'end_turn' });
        },
        async setModel(m) {
          switched.push(m);
        },
        answerPermission() {},
      };
      bindScenarioAnswerer(obs, adapter);
      await runScenario(
        adapter,
        {
          scenario: 'model-hot-switch',
          prompt: 'x',
          modelId: 'provider/model-a',
          switchModelId: 'provider/model-b',
        },
        obs,
        { settleMs: 0, activityTimeoutMs: 500, getFrameCount: () => 2 },
      );
      assert(switched.length === 1 && switched[0] === 'provider/model-b', '必须在工具执行窗内调用 setModel');
      assert(obs.report.modelSwitchProbe?.invokedDuringTool === true, '必须记录 invokedDuringTool=true');
      assertScenarioOutcome('model-hot-switch', obs.report, tempRoot, 'opencode');

      // writeRecording 必须持久化 meta.modelSwitchProbe 到 snapshot.json（P0-1 防静默丢弃）
      const probePersistDir = join(tempRoot, 'model-hot-switch-persist');
      const probeRec = new WireRecorder();
      probeRec.record('proc', 'out', { method: 'turn/settings/update', params: { model: 'm2' } });
      probeRec.record('proc', 'in', { result: { status: 'applied' } });
      writeRecording(
        probePersistDir,
        probeRec,
        {
          engine: 'codex',
          scenario: 'model-hot-switch',
          description: 'persist probe test',
          normalizer: 'codex.wire',
          modelSwitchProbe: {
            initialModelId: 'm1',
            targetModelId: 'm2',
            invokedDuringTool: true,
            setModelSettled: true,
            wireAnalysis: { verdict: 'rpc-sent-unconfirmed', outboundSwitchCount: 1 },
          },
        },
      );
      const persistedSnap = JSON.parse(readFileSync(join(probePersistDir, 'snapshot.json'), 'utf8'));
      assert(
        persistedSnap.modelSwitchProbe?.wireAnalysis?.verdict === 'rpc-sent-unconfirmed',
        `writeRecording 必须持久化 modelSwitchProbe：${JSON.stringify(persistedSnap)}`,
      );

      // CLI parseArgs：model-hot-switch 缺 --switch-model-id 必须前置失败
      let missingSwitchRejected = false;
      try {
        parseArgs(['--engine', 'opencode', '--scenario', 'model-hot-switch']);
      } catch {
        missingSwitchRejected = true;
      }
      assert(missingSwitchRejected, 'model-hot-switch 缺 --switch-model-id 必须在 parseArgs 阶段拒绝');

      // Wire 分类：hot-observed / next-turn-only / rpc-sent-unconfirmed / switch-failed
      const hotAnalysis = analyzeModelHotSwitchWire(
        [
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=10>', id: 'anthropic/claude-sonnet-4' } } } },
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: { model: { id: 'anthropic/claude-opus-4' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=10>', id: 'anthropic/claude-opus-4' } } } },
        ],
        { initialModelId: 'openrouter/anthropic/claude-sonnet-4', targetModelId: 'openrouter/anthropic/claude-opus-4', switchAtFrame: 1, setModelSettled: true },
      );
      assert(hotAnalysis.verdict === 'hot-observed', `OpenCode 脱敏 providerID + 多段斜杠模型应判 hot-observed，实际 ${JSON.stringify(hotAnalysis)}`);

      const opencodeAmbiguousCrossProvider = analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: {} } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'deepseek-v3' } } } },
        ],
        { initialModelId: 'providerA/deepseek-v3', targetModelId: 'providerB/deepseek-v3', switchAtFrame: 0, setModelSettled: true },
      );
      assert(
        opencodeAmbiguousCrossProvider.verdict === 'rpc-sent-unconfirmed' &&
          opencodeAmbiguousCrossProvider.ambiguousProviderSwitch === true,
        `脱敏缺 provider 下同裸名跨 provider 切换不得假绿，实际 ${JSON.stringify(opencodeAmbiguousCrossProvider)}`,
      );

      const noRpcAnalysis = analyzeModelHotSwitchWire(
        [
          // 首启切模帧在 switchAtFrame=2 之前，绝不得冒充回合内热切 RPC！
          { channel: 'http', direction: 'out', payload: { method: 'POST', url: 'http://127.0.0.1/api/session/s1/model', body: { model: { id: 'model-a' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'model-a' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'session.step.started', data: { model: { providerID: '<text:length=8>', id: 'model-a' } } } },
        ],
        { initialModelId: 'p/model-a', targetModelId: 'p/model-b', switchAtFrame: 2, switchDoneAtFrame: 2, setModelSettled: true },
      );
      assert(
        noRpcAnalysis.verdict === 'next-turn-only' && noRpcAnalysis.outboundSwitchCount === 0,
        `switchAtFrame 之前的首启切模帧不得冒充回合内 RPC，实际 ${JSON.stringify(noRpcAnalysis)}`,
      );

      // Kimi 真实帧形态：set.debug.provider="openai"（协议族）+ finish_reason="tool_use" 滞后 Step 1 帧过滤
      const kimiRealAnalysis = analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { method: 'PATCH', url: 'http://127.0.0.1/api/v1/sessions/s1/profile', body: { agent_config: { model: 'deepseek/deepseek-pro' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'item.updated', set: { debug: { provider: 'openai', model: 'deepseek-flash', finish_reason: 'tool_use' } } } },
          { channel: 'ws', direction: 'in', payload: { type: 'item.updated', set: { debug: { provider: 'openai', model: 'deepseek-pro', finish_reason: 'end_turn' } } } },
        ],
        { initialModelId: 'deepseek/deepseek-flash', targetModelId: 'deepseek/deepseek-pro', switchAtFrame: 0, setModelSettled: true },
      );
      assert(
        kimiRealAnalysis.verdict === 'hot-observed' && !kimiRealAnalysis.initialObservedAfterSwitch,
        `Kimi 真实 set.debug 帧应判 hot-observed 且跳过 tool_use 滞后帧，实际 ${JSON.stringify(kimiRealAnalysis)}`,
      );

      // DSH 真实帧形态：assistant/message(source.provider+model) & Claude result.modelUsage([1M])
      const dshRealAnalysis = analyzeModelHotSwitchWire(
        [
          { channel: 'http', direction: 'out', payload: { url: 'http://127.0.0.1/api/session/selectModel', body: {} } },
          { channel: 'ws', direction: 'in', payload: { value: { type: 'event', event: { type: 'assistant/message', data: { step: 2, message: { source: { provider: 'deepseek-official', model: 'wb/g:deepseek-pro' } } } } } } },
        ],
        { initialModelId: 'deepseek-official/wb/g:deepseek-flash', targetModelId: 'deepseek-official/wb/g:deepseek-pro', switchAtFrame: 0, setModelSettled: true },
      );
      assert(dshRealAnalysis.verdict === 'hot-observed', `DSH assistant/message 应判 hot-observed，实际 ${JSON.stringify(dshRealAnalysis)}`);

      const claudeSuffixAnalysis = analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { type: 'control_request', request: { subtype: 'set_model', model: 'k3.1-pro' } } },
          { channel: 'proc', direction: 'in', payload: { type: 'result', modelUsage: { 'k3.1-pro[1M]': { inputTokens: 100 } } } },
        ],
        { initialModelId: 'sonnet', targetModelId: 'k3.1-pro', switchAtFrame: 0, setModelSettled: true },
      );
      assert(claudeSuffixAnalysis.verdict === 'hot-observed', `Claude [1M] 后缀模型名应判 hot-observed，实际 ${JSON.stringify(claudeSuffixAnalysis)}`);

      // OMP/Pi：Step 1 滞后 turn_end(stopReason=toolUse) 不得污染切后模型
      const ompTrailingFiltered = analyzeModelHotSwitchWire(
        [
          { channel: 'rpc', direction: 'out', payload: { type: 'set_model' } },
          { channel: 'rpc', direction: 'in', payload: { type: 'turn_end', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-flash', stopReason: 'toolUse' } } },
          { channel: 'rpc', direction: 'in', payload: { type: 'message_start', message: { role: 'assistant', provider: 'deepseek', model: 'deepseek-pro', stopReason: 'stop' } } },
        ],
        { initialModelId: 'deepseek/deepseek-flash', targetModelId: 'deepseek/deepseek-pro', switchAtFrame: 0, setModelSettled: true },
      );
      assert(
        ompTrailingFiltered.verdict === 'hot-observed' && !ompTrailingFiltered.initialObservedAfterSwitch,
        `OMP/Pi Step 1 滞后 toolUse turn_end 必须跳过，实际 ${JSON.stringify(ompTrailingFiltered)}`,
      );

      const crossProviderNoFalseHot = analyzeModelHotSwitchWire(
        [
          { channel: 'rpc', direction: 'out', payload: { type: 'set_model' } },
          { channel: 'rpc', direction: 'in', payload: { type: 'message_start', message: { role: 'assistant', provider: 'openai', model: 'same-leaf' } } },
        ],
        { initialModelId: 'openai/same-leaf', targetModelId: 'anthropic/same-leaf', switchAtFrame: 0, setModelSettled: true },
      );
      assert(
        crossProviderNoFalseHot.verdict === 'next-turn-only',
        `跨 provider 同裸名不得误判 hot-observed，实际 ${JSON.stringify(crossProviderNoFalseHot)}`,
      );

      // Codex 真实协议：thread/settings/update 属 next-turn，turn/settings/update 返回 error/targetUnavailable 且入站无 item.model
      const codexRealNextTurn = analyzeModelHotSwitchWire(
        [
          { channel: 'proc', direction: 'out', payload: { id: 10, method: 'thread/settings/update', params: { threadId: 't1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'in', payload: { id: 10, result: {} } },
          { channel: 'proc', direction: 'out', payload: { id: 11, method: 'turn/settings/update', params: { threadId: 't1', turnId: 'u1', model: 'gpt-5-mini' } } },
          { channel: 'proc', direction: 'in', payload: { id: 11, result: { status: 'targetUnavailable' } } },
        ],
        { initialModelId: 'gpt-5', targetModelId: 'gpt-5-mini', setModelSettled: true, setModelReturnedEffect: 'next-turn' },
      );
      assert(
        codexRealNextTurn.verdict === 'next-turn-only' &&
          codexRealNextTurn.nextTurnOutboundLabels?.includes('proc:thread/settings/update') &&
          codexRealNextTurn.rejectedMidTurnRpcs?.some((r) => r.reason === 'targetUnavailable'),
        `Codex 真实 thread/settings/update + targetUnavailable 必须判 next-turn-only，实际 ${JSON.stringify(codexRealNextTurn)}`,
      );

      const failedSwitch = analyzeModelHotSwitchWire([], {
        initialModelId: 'a',
        targetModelId: 'b',
        setModelSettled: false,
      });
      assert(failedSwitch.verdict === 'switch-failed', `setModel 失败必须判 switch-failed，实际 ${failedSwitch.verdict}`);
    });
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  return {
    passed: results.filter((result) => result.ok).length,
    failed: results.filter((result) => !result.ok).length,
    results,
  };
}
