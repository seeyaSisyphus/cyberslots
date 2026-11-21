/**
 * errorDetail 单测 —— 报错卡信息分层的**安全边界**锚点。
 *
 * 本文件的重点不是「字段能透传」，而是**原文脱敏**：raw 会在适配层出口被归一，
 * 随后落盘进消息文件、并经 RPC 下发给手机。一旦脱敏有漏，凭据就进了磁盘与网络
 * （契约 36 红线）。故这里逐条钉住脱敏行为，退化实现必须红。
 */

import { describe, expect, it } from 'vitest';

import {
  ERROR_RAW_HARD_MAX,
  buildErrorDetail,
  errorActualTypeOf,
  errorCardView,
  normalizeErrorCode,
  normalizeErrorRaw,
  normalizeErrorRawIdempotent,
  normalizeErrorSource,
  normalizeErrorMessage,
  normalizeErrorStatus,
  redactErrorMessage,
  redactErrorRaw,
} from './errorDetail';

describe('normalizeErrorSource', () => {
  it('三态原样通过', () => {
    expect(normalizeErrorSource('client')).toBe('client');
    expect(normalizeErrorSource('engine')).toBe('engine');
    expect(normalizeErrorSource('provider')).toBe('provider');
  });

  it('非法/缺省返回 undefined（卡面不猜来源）', () => {
    for (const v of [undefined, null, '', 'PROVIDER', 'upstream', 1, {}]) {
      expect(normalizeErrorSource(v)).toBeUndefined();
    }
  });
});

describe('normalizeErrorCode', () => {
  it('字符串去空白后保留；全空白丢弃', () => {
    expect(normalizeErrorCode('invalid_request')).toBe('invalid_request');
    expect(normalizeErrorCode('  x  ')).toBe('x');
    expect(normalizeErrorCode('   ')).toBeUndefined();
  });

  it('数字转字符串（引擎偶尔给数字码）', () => {
    expect(normalizeErrorCode(429)).toBe('429');
    expect(normalizeErrorCode(Number.NaN)).toBeUndefined();
  });

  it('非字符串/数字一律丢弃（防 [object Object] 进卡面）', () => {
    expect(normalizeErrorCode({ a: 1 })).toBeUndefined();
    expect(normalizeErrorCode(['x'])).toBeUndefined();
    expect(normalizeErrorCode(null)).toBeUndefined();
  });
});

describe('normalizeErrorStatus', () => {
  it('只认 100~599 整数', () => {
    expect(normalizeErrorStatus(400)).toBe(400);
    expect(normalizeErrorStatus(599)).toBe(599);
    expect(normalizeErrorStatus('503')).toBe(503);
  });

  it('越界与非整数丢弃（防「HTTP 0」/「HTTP abc」这类自相矛盾诊断）', () => {
    for (const v of [0, 99, 600, 1000, -1, 400.5, 'abc', '', null, undefined, {}]) {
      expect(normalizeErrorStatus(v)).toBeUndefined();
    }
  });
});

describe('redactErrorRaw 脱敏（红线）', () => {
  it('key=value / JSON 字段 / Bearer 三类敏感值打码，保留首四位便于辨认', () => {
    const out = redactErrorRaw(
      'api_key=sk-abcdef123456 token: "ghp_ABCDEFGHIJ" Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload',
    );
    expect(out).not.toContain('sk-abcdef123456');
    expect(out).not.toContain('ghp_ABCDEFGHIJ');
    expect(out).not.toContain('eyJhbGciOiJIUzI1NiJ9.payload');
    // 首四位保留（用户仍能辨认「是不是我以为的那个 key」）
    expect(out).toContain('sk-a');
    expect(out).toContain('ghp_');
  });

  it('JSON 形态的敏感字段同样打码', () => {
    const out = redactErrorRaw('{"api_key":"sk-live-9f8e7d6c5b4a","model":"gpt-5"}');
    expect(out).not.toContain('sk-live-9f8e7d6c5b4a');
    // 非敏感字段原样保留（诊断信息不能一起打掉）
    expect(out).toContain('gpt-5');
  });

  it('URL 的 query 与 fragment 整体剥除（令牌常藏其中）', () => {
    const out = redactErrorRaw('failed: https://api.example.com/v1/chat?api_key=sk-secret#access_token=tok');
    expect(out).not.toContain('sk-secret');
    expect(out).not.toContain('tok');
    expect(out).toContain('https://api.example.com/v1/chat');
  });

  it('URL 内的 userinfo 凭据剥除', () => {
    const out = redactErrorRaw('https://user:pa55word@api.example.com/v1');
    expect(out).not.toContain('pa55word');
    expect(out).toContain('api.example.com');
  });

  it('非法 URL（错误体里常见的半截串）退化为剥 query/fragment', () => {
    const out = redactErrorRaw('bad url https://api.example.com/v1?key=abc more text');
    expect(out).not.toContain('key=abc');
    expect(out).toContain('more text');
  });

  it('普通正文不被误伤（诊断信息必须留下）', () => {
    const body = '{"error":{"message":"Invalid parameter: temperature must be <= 2","type":"invalid_request_error"}}';
    expect(redactErrorRaw(body)).toBe(body);
  });

  /**
   * 绕过向量回归锚点 —— 以下每条都是**自审实测发现过的真实漏网**（修复前原样透出）。
   * 保留它们是为了防止后续「简化正则」把洞重新打开。
   */
  describe('绕过向量（均为实测修复过的漏网）', () => {
    it('`Authorization:` 头（裸 auth 因 \\b 锚定而漏网 → 键名显式在列）', () => {
      const out = redactErrorRaw('Authorization: sk-live-abcdef123456');
      expect(out).not.toContain('sk-live-abcdef123456');
      expect(out).toContain('Authorization:');
    });

    it('裸 JWT（无 `Bearer ` 前缀 → 按 eyJ 三段点分形态识别）', () => {
      const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghijklmnop';
      expect(redactErrorRaw(`token rejected: ${jwt}`)).not.toContain(jwt);
    });

    it('非 http(s) 连接串的凭据（postgres/redis/ftp/mongodb+srv）', () => {
      for (const [input, secret] of [
        ['postgres://user:pa55word@host:5432/db', 'pa55word'],
        ['redis://:pa55word@host:6379', 'pa55word'],
        ['ftp://user:pa55word@host/path', 'pa55word'],
        ['mongodb+srv://u:pa55word@c.example.net/db', 'pa55word'],
      ] as const) {
        expect(redactErrorRaw(input), input).not.toContain(secret);
      }
    });

    it('无凭据的非 http(s) URL 原样保留（诊断信息不该一起打掉）', () => {
      expect(redactErrorRaw('ws://host:8080/stream')).toContain('ws://host:8080/stream');
      expect(redactErrorRaw('file:///D:/proj/src/a.ts')).toContain('file:///D:/proj/src/a.ts');
    });

    it('键名大小写与连字符变体（x-api-key / apikey / API_KEY）', () => {
      for (const input of ['x-api-key: sk-live-abcdef123456', 'apikey=sk-live-abcdef123456', 'API_KEY=sk-live-abcdef123456']) {
        expect(redactErrorRaw(input), input).not.toContain('sk-live-abcdef123456');
      }
    });

    it('值在下一行 / 值含空格', () => {
      expect(redactErrorRaw('api_key:\n  sk-live-abcdef123456')).not.toContain('sk-live-abcdef123456');
      expect(redactErrorRaw('api_key = "sk live abc def"')).not.toContain('sk live abc def');
    });

    it('裸凭据前缀（无 `key=` 标签，密钥被当普通词嵌进句子）', () => {
      // 实测漏网形态：`{"error":{"message":"bad key sk-live-…"}}`
      for (const [input, secret] of [
        ['{"error":{"message":"bad key sk-live-AAAA1111"}}', 'sk-live-AAAA1111'],
        ['github ghp_BBBB2222 invalid', 'ghp_BBBB2222'],
        ['slack=xoxb-CCCC3333', 'xoxb-CCCC3333'],
        ['AWS key AKIAIOSFODNN7EXAMPLE rejected', 'AKIAIOSFODNN7EXAMPLE'],
        ['google key AIzaSyA1234567890abcdefghijklmnop bad', 'AIzaSyA1234567890abcdefghijklmnop'],
      ] as const) {
        expect(redactErrorRaw(input), input).not.toContain(secret);
      }
    });

    /**
     * 带前缀修饰的复合键名 —— 对抗审核实测的三条「输入输出完全相同」漏网。
     *
     * 根因：裸 `\b` 在 `db_password` 里因 `_` 属单词字符而不成立；JSON 形态要求
     * 键名紧贴引号。故 `x-api-key` 当时能挡住纯属「值恰好长得像已知前缀」，
     * 键名规则本身是漏的 —— 值改成 base64/普通口令/随机 hex 即穿透。
     */
    it('复合键名（前缀修饰 / 连字符）不得漏网', () => {
      for (const [input, secret] of [
        ['{"proxy-authorization":"Basic YWJjOmRlZmc="}', 'YWJjOmRlZmc'],
        ['db_password=pa55word123456', 'pa55word123456'],
        ['{"ocp-apim-subscription-key":"abcdef1234567890abcdef"}', 'abcdef1234567890abcdef'],
        ['my_api_key=abcdef1234567890', 'abcdef1234567890'],
        ['secret_key: zzzz1234567890', 'zzzz1234567890'],
      ] as const) {
        expect(redactErrorRaw(input), input).not.toContain(secret);
      }
    });

    /** URL 内嵌括号时 query 仍须剥离（括号曾被排除在字符类外，导致提前截断）。 */
    it('含括号的 URL：query 仍被剥离', () => {
      const out = redactErrorRaw('see https://a.com/x_(y)?sig=abcdef1234567890abcdef end');
      expect(out).not.toContain('sig=');
      expect(out).not.toContain('abcdef1234567890abcdef');
      expect(out).toContain('a.com');
    });

    /** path 内凭据（剥 query/fragment 覆盖不到）—— telegram/Slack/网关前缀三类。 */
    it('URL path 内的凭据同样打码', () => {
      for (const [input, secret] of [
        ['https://api.telegram.org/bot123456789:AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw/sendMessage', 'AAHdqTcvCH1vGWJxfSeofSAs0K5PALDsaw'],
        ['https://hooks.slack.com/services/T00000000/B00000000/XXXXXXXXXXXXXXXXXXXXXXXX', 'XXXXXXXXXXXXXXXXXXXXXXXX'],
        ['https://gw.example.com/v1/sk-live-abcdef123456/completions', 'sk-live-abcdef123456'],
      ] as const) {
        expect(redactErrorRaw(input), input).not.toContain(secret);
      }
    });

    /**
     * ★ **性能红线**：URL 正则不得二次方回溯。
     *
     * 事故形态：`[a-z][a-z0-9+.-]*` 无上界时在长小写串上先贪婪吃到尾再逐字符回退找
     * `://`，整体 O(n²)。实测 40k 字符 2.8s、100KB minified JSON **17.6s** ——
     * 而脱敏跑在**截断之前**（20k 上限不保护）、调用点在**主进程同步 SSE 路径**，
     * 一个长错误体即可冻结整个 Electron 主进程。加 scheme 上界后降到毫秒级。
     *
     * 阈值取宽（真实值 ~40ms，退化实现 >10000ms），避免满载假红。
     */
    it('★ 长无空格串不得触发二次方回溯（主进程阻塞红线）', () => {
      const started = Date.now();
      redactErrorRaw('a'.repeat(160_000));
      redactErrorRaw(JSON.stringify({ k: 'a'.repeat(100_000) }));
      const elapsed = Date.now() - started;
      // 退化实现（无 scheme 上界）在此输入下需 >40s，健康实现 <1s。
      expect(elapsed, `脱敏 260k 字符耗时 ${elapsed}ms（疑似二次方回溯）`).toBeLessThan(8_000);
    });

    /**
     * ★ 广度扫描：真实 provider 错误体的多种形态一次过。
     *
     * 保留为常驻用例而非一次性脚本 —— 后续任何「简化正则」的改动都必须让它继续绿。
     * 覆盖：JSON/裸键值/带引号/HTTP 头/裸 JWT/连接串 URL/裸前缀凭据。
     */
    it('★ 广度扫描：17 种错误体形态零泄漏，且诊断正文不被误伤', () => {
      const secrets = [
        'sk-live-AAAA1111',
        'ghp_BBBB2222',
        'xoxb-CCCC3333',
        'pa55wordDDDD',
        'eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.SIG4444',
        'AKIAIOSFODNN7EXAMPLE',
        'AIzaSyA1234567890abcdefghijklmnop',
      ];
      const bodies = [
        '{"error":{"message":"bad key sk-live-AAAA1111"}}',
        'api_key=sk-live-AAAA1111',
        'api-key: sk-live-AAAA1111',
        '"api_key":"sk-live-AAAA1111"',
        'token=ghp_BBBB2222',
        'slack=xoxb-CCCC3333',
        'password=pa55wordDDDD',
        'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.SIG4444',
        'jwt eyJhbGciOiJIUzI1NiJ9.eyJhIjoxfQ.SIG4444 here',
        'postgres://u:pa55wordDDDD@h/db',
        'https://a.com/x?api_key=sk-live-AAAA1111',
        'https://u:pa55wordDDDD@a.com/x',
        'secret: "pa55wordDDDD"',
        'X-Api-Key: sk-live-AAAA1111',
        'AWS key AKIAIOSFODNN7EXAMPLE rejected',
        'google key AIzaSyA1234567890abcdefghijklmnop bad',
        'github ghp_BBBB2222 invalid',
      ];
      for (const body of bodies) {
        const out = redactErrorRaw(body);
        for (const secret of secrets) {
          expect(out, `${body} 泄漏了 ${secret}`).not.toContain(secret);
        }
      }
      // 反向保证：普通诊断正文必须原样留下（脱敏不能把报错信息一起毁掉）
      const diag = '{"error":{"message":"temperature must be <= 2","type":"invalid_request_error"}}';
      expect(redactErrorRaw(diag)).toBe(diag);
    });
  });
});

describe('normalizeErrorRaw', () => {
  it('空白/非字符串返回 undefined（绝大多数错误没有响应体）', () => {
    for (const v of [undefined, null, '', '   ', '\n\t ', 123, {}, []]) {
      expect(normalizeErrorRaw(v)).toBeUndefined();
    }
  });

  it('正常原文保留并附规模元信息', () => {
    const out = normalizeErrorRaw('  boom  ');
    expect(out).toEqual({ text: 'boom', chars: 4, truncated: false });
  });

  it('超硬上限截断，chars 记截断前总长、truncated 置位', () => {
    const out = normalizeErrorRaw('x'.repeat(ERROR_RAW_HARD_MAX + 500))!;
    expect(out.text.length).toBe(ERROR_RAW_HARD_MAX);
    expect(out.chars).toBe(ERROR_RAW_HARD_MAX + 500);
    expect(out.truncated).toBe(true);
  });

  it('硬上限刀口落在代理对中间 → 回退一位（孤立代理项毒死 codex 的 serde_json）', () => {
    // 😀 占 2 码元且跨在 20000 刀口上：旧 slice 会劈出孤立代理项，JS 能忍、下游不能。
    const out = normalizeErrorRaw('x'.repeat(ERROR_RAW_HARD_MAX - 1) + '😀'.repeat(3))!;
    expect(out.text).toBe('x'.repeat(ERROR_RAW_HARD_MAX - 1));
    expect(out.chars).toBe(ERROR_RAW_HARD_MAX - 1 + 6);
    expect(out.truncated).toBe(true);
    expect(out.text.includes('\ud83d')).toBe(false);
    expect(out.text.includes('\ude00')).toBe(false);
  });

  it('原文在截断前先脱敏（防「截断把敏感值切成两半逃过正则」）', () => {
    // 敏感值跨在硬上限附近：若先截断再脱敏，被切断的 key 可能不匹配正则。
    const pad = 'a'.repeat(ERROR_RAW_HARD_MAX - 10);
    const out = normalizeErrorRaw(`${pad} api_key=sk-super-secret-value`)!;
    expect(out.text).not.toContain('sk-super-secret-value');
  });
});

describe('buildErrorDetail', () => {
  it('全空返回 undefined（卡面维持旧观感，不渲染空 meta 行与空展开区）', () => {
    expect(buildErrorDetail({})).toBeUndefined();
    expect(buildErrorDetail({ source: 'nope', code: '  ', status: 0, raw: '   ' })).toBeUndefined();
  });

  it('部分字段可用即产出（raw 缺失也保留来源与码）', () => {
    expect(buildErrorDetail({ source: 'provider', code: 'invalid_request' })).toEqual({
      source: 'provider',
      code: 'invalid_request',
    });
  });

  it('完整输入组装为分层结构', () => {
    const out = buildErrorDetail({
      source: 'provider',
      code: 'invalid_request_error',
      status: 400,
      raw: '{"message":"bad temperature"}',
    })!;
    expect(out.source).toBe('provider');
    expect(out.code).toBe('invalid_request_error');
    expect(out.status).toBe(400);
    expect(out.raw?.text).toContain('bad temperature');
  });

  it('status 越界时该字段不出现（其余字段照常）', () => {
    const out = buildErrorDetail({ code: 'x', status: 9999 })!;
    expect(out.status).toBeUndefined();
    expect(out.code).toBe('x');
  });
});

/**
 * `errorCardView` —— 双端展示判据的**唯一真源**。
 *
 * 本组用例是「假绿」的补丁：审核用变异实验证实，在只有两端渲染测试的情况下，
 * 把 `hasMeta` 里的 `status` 判据删掉、或把两端 `{view.hasMeta && …}` 改成
 * `{true && …}`，**两端 19 条测试全绿**（空 meta 行的 textContent 是空串，
 * `not.toContain` 恒真）。故判据本身必须在此直接钉住。
 */
describe('errorCardView（双端展示判据单一真源）', () => {
  it('无 detail / 空 detail：不渲染 meta、不给原文入口', () => {
    for (const d of [undefined, {}]) {
      const v = errorCardView(d);
      expect(v.hasMeta).toBe(false);
      expect(v.rawText).toBeUndefined();
      expect(v.sourceKey).toBeUndefined();
    }
  });

  it('★ 仅 status 也必须渲染 meta 行（唯一数字型诊断信息，两端同源）', () => {
    const v = errorCardView({ status: 400 });
    expect(v.hasMeta).toBe(true);
    expect(v.status).toBe(400);
    expect(v.sourceKey).toBeUndefined();
    expect(v.code).toBeUndefined();
  });

  it('★ 仅 source / 仅 code 同样渲染 meta 行', () => {
    expect(errorCardView({ source: 'engine' }).hasMeta).toBe(true);
    expect(errorCardView({ code: 'crash' }).hasMeta).toBe(true);
  });

  it('来源三态 → i18n 键名逐字映射', () => {
    expect(errorCardView({ source: 'provider' }).sourceKey).toBe('errSourceProvider');
    expect(errorCardView({ source: 'engine' }).sourceKey).toBe('errSourceEngine');
    expect(errorCardView({ source: 'client' }).sourceKey).toBe('errSourceClient');
  });

  it('raw 正文为空串时不视为有原文（不给空展开区）', () => {
    expect(errorCardView({ raw: { text: '', chars: 0, truncated: false } }).rawText).toBeUndefined();
    expect(errorCardView({ raw: { text: 'x', chars: 1, truncated: false } }).rawText).toBe('x');
  });

  it('截断标记与规模原样透出（卡面据此诚实提示）', () => {
    const v = errorCardView({ raw: { text: 'head', chars: 25_000, truncated: true } });
    expect(v.rawTruncated).toBe(true);
    expect(v.rawChars).toBe(25_000);
  });

  it('未截断时 rawTruncated 为 false（防「无谓噪音」提示）', () => {
    const v = errorCardView({ raw: { text: 'head', chars: 4, truncated: false } });
    expect(v.rawTruncated).toBe(false);
  });
});

/**
 * 幂等性红线 —— 本组用例钉住「二次归一刻意不重复截断」。
 *
 * 事故形态：适配层已把 25k 原文归一成 20k 摘录（chars=25000, truncated=true），
 * fold 若再调一次 `normalizeErrorRaw`，chars 会被改写成 20000、truncated 翻回
 * false —— 卡面于是显示「原文完整」，而实际已被砍掉 5k 字符。用户据此以为
 * 自己看到了全部诊断信息。
 */
describe('二次归一幂等性（防截断标记被洗掉）', () => {
  it('normalizeErrorRaw 二次调用**会**洗掉 truncated —— 故 fold 禁用该路径', () => {
    const first = normalizeErrorRaw('x'.repeat(ERROR_RAW_HARD_MAX + 5000))!;
    expect(first.truncated).toBe(true);
    const second = normalizeErrorRaw(first.text)!;
    // 记录该函数的固有性质：第二次调用把「截断前总长」改写成摘录长度。
    expect(second.chars).toBe(ERROR_RAW_HARD_MAX);
    expect(second.truncated).toBe(false);
  });

  it('normalizeErrorRawIdempotent 对已归一结构原样保留 chars/truncated', () => {
    const first = normalizeErrorRaw('x'.repeat(ERROR_RAW_HARD_MAX + 5000))!;
    const again = normalizeErrorRawIdempotent(first)!;
    expect(again.chars).toBe(first.chars);
    expect(again.truncated).toBe(true);
    expect(again.text).toBe(first.text);
  });

  it('buildErrorDetail 走幂等路径：结构化 raw 的截断标记不被洗掉', () => {
    const raw = { text: 'x'.repeat(ERROR_RAW_HARD_MAX), chars: ERROR_RAW_HARD_MAX + 5000, truncated: true };
    const out = buildErrorDetail({ source: 'provider', raw })!;
    expect(out.raw).toEqual(raw);
  });

  /**
   * ⚠ **安全红线回归锚点**（对抗审核实测发现的真实漏洞）。
   *
   * 早期实现对结构化 `raw` 直接「原样返回」，理由是「适配层出口已归一」——
   * 这使纵深防御在**唯一真实生产路径**（适配层发结构化 raw）上完全失效：
   * 任何新增适配器直接喂结构化 raw，凭据就原样落盘并进 RPC（契约 36）。
   * 实测当时 50k 字符原样穿透 20k 硬上限、密钥明文保留。
   */
  it('★ 结构化 raw 也必须脱敏（纵深防御不能只靠上游自律）', () => {
    const out = buildErrorDetail({
      source: 'provider',
      raw: { text: 'leaked api_key=sk-live-SUPERSECRET123', chars: 35, truncated: false },
    })!;
    expect(out.raw!.text).not.toContain('sk-live-SUPERSECRET123');
    expect(out.raw!.text).toContain('api_key=');
  });

  it('★ 结构化 raw 也必须受硬上限约束（防单条消息被错误体灌爆）', () => {
    const out = buildErrorDetail({
      source: 'provider',
      raw: { text: 'api_key=sk-live-LEAK123 ' + 'x'.repeat(50_000), chars: 50_021, truncated: false },
    })!;
    expect(out.raw!.text.length).toBeLessThanOrEqual(ERROR_RAW_HARD_MAX);
    expect(out.raw!.text).not.toContain('sk-live-LEAK123');
    // 规模元信息仍如实反映原始体量（卡面据此提示「只看到头部摘录」）
    expect(out.raw!.chars).toBeGreaterThanOrEqual(50_021);
    expect(out.raw!.truncated).toBe(true);
  });

  it('结构化 raw 重复归一是幂等的（脱敏不二次损伤、chars 不缩水）', () => {
    const once = buildErrorDetail({
      source: 'provider',
      raw: { text: 'api_key=sk-live-abcdef token=ghp_ABCDEFGH', chars: 40, truncated: false },
    })!;
    const twice = buildErrorDetail({ source: 'provider', raw: once.raw })!;
    expect(twice.raw!.text).toBe(once.raw!.text);
    expect(twice.raw!.chars).toBe(once.raw!.chars);
  });

  it('buildErrorDetail 仍接受裸字符串（绕过适配层的调用方）并完成归一', () => {
    const out = buildErrorDetail({ raw: '  api_key=sk-live-abcdef  ' })!;
    expect(out.raw?.text).not.toContain('sk-live-abcdef');
    expect(out.raw?.truncated).toBe(false);
  });
});

describe('标准错误事实（cause/impact/phase/evidence）', () => {
  it('cause 存在而 source 缺失时按不变式派生 source，旧客户端仍能显示徽标', () => {
    const d = buildErrorDetail({ cause: 'engine-config', impact: 'blocking', phase: 'config' })!;
    expect(d.source).toBe('engine');
    expect(d.cause).toBe('engine-config');
    expect(errorCardView(d).badgeKey).toBe('errCauseEngineConfig');
    expect(errorCardView(d).badgeKind).toBe('cause');
  });

  it('evidence 只保留事实字段，非法 line/column 被丢弃且合法 actualType 保留', () => {
    const d = buildErrorDetail({
      cause: 'app',
      evidence: {
        sourceId: 'claude.settings',
        locator: 'file',
        displayPath: '~/.claude/settings.json',
        keyPath: 'env.CLAUDE_CODE_SKILL_PROPOSALS',
        line: 0,
        column: 3,
        actualType: 'number',
      },
    })!;
    expect(d.evidence).toEqual({
      sourceId: 'claude.settings',
      locator: 'file',
      displayPath: '~/.claude/settings.json',
      keyPath: 'env.CLAUDE_CODE_SKILL_PROPOSALS',
      actualType: 'number',
    });
  });

  it('actualType 合法联合值全部保留', () => {
    const values = ['string', 'number', 'boolean', 'object', 'array', 'null', 'undefined', 'unknown'] as const;
    for (const actualType of values) {
      const d = buildErrorDetail({
        evidence: { sourceId: 'claude.settings', locator: 'file', actualType },
      })!;
      expect(d.evidence?.actualType).toBe(actualType);
    }
  });

  it('actualType 非法、空或非字符串一律丢弃', () => {
    const values: unknown[] = ['', '   ', 'Number', 'integer', 0, false, null, undefined, {}, []];
    for (const actualType of values) {
      const d = buildErrorDetail({
        evidence: { sourceId: 'claude.settings', locator: 'file', actualType },
      })!;
      expect(d.evidence?.actualType, String(actualType)).toBeUndefined();
    }
  });

  it('运行时 actualType 映射沿用同一联合口径', () => {
    expect(errorActualTypeOf('x')).toBe('string');
    expect(errorActualTypeOf(1)).toBe('number');
    expect(errorActualTypeOf(true)).toBe('boolean');
    expect(errorActualTypeOf({})).toBe('object');
    expect(errorActualTypeOf([])).toBe('array');
    expect(errorActualTypeOf(null)).toBe('null');
    expect(errorActualTypeOf(undefined)).toBe('undefined');
    expect(errorActualTypeOf(() => undefined)).toBe('undefined');
  });

  it('cause 优先 source；旧 source 仍保留为 fallback；未知 cause 不渲染', () => {
    const d = buildErrorDetail({ source: 'client', cause: 'engine-config', impact: 'degraded', phase: 'config' })!;
    const v = errorCardView(d);
    expect(v.badgeKey).toBe('errCauseEngineConfig');
    expect(v.sourceKey).toBe('errSourceClient');
    expect(errorCardView({ source: 'engine' }).badgeKey).toBe('errSourceEngine');
    expect(errorCardView({ cause: 'nope' as never }).badgeKey).toBeUndefined();
  });

  it('messageKey/params 透传；非法 params 丢弃', () => {
    const d = buildErrorDetail({ messageKey: 'errMsgConfigParse', messageParams: { path: 'x', n: 1, bad: {} } })!;
    expect(d.messageKey).toBe('errMsgConfigParse');
    expect(d.messageParams).toEqual({ path: 'x', n: 1 });
    expect(errorCardView(d).messageKey).toBe('errMsgConfigParse');
  });
});


describe('normalizeErrorMessage', () => {
  it('单行化 + 脱敏 + 1000 字上限', () => {
    const raw = 'line1\nline2 token=sk-live-SECRET ' + 'x'.repeat(2_000);
    const out = normalizeErrorMessage(raw)!;
    expect(out).not.toContain('\n');
    expect(out).not.toContain('sk-live-SECRET');
    expect(out.length).toBeLessThanOrEqual(1_000);
  });

  it('1000 字刀口落在代理对中间 → 回退一位，不产出孤立代理项', () => {
    const out = normalizeErrorMessage('x'.repeat(999) + '😀'.repeat(3))!;
    expect(out).toBe('x'.repeat(999));
    expect(out.includes('\ud83d')).toBe(false);
  });
});

describe('redactErrorMessage', () => {
  it('保留 >1000 字与多行换行，同时执行凭据脱敏', () => {
    const raw = `line1 token=sk-live-SECRET\n${'E'.repeat(1_500)}-END`;
    const out = redactErrorMessage(raw)!;
    expect(out).toContain('\n');
    expect(out).not.toContain('sk-live-SECRET');
    expect(out).toContain(`${'E'.repeat(1_500)}-END`);
    expect(out.length).toBeGreaterThan(1_500);
  });
});

describe('短凭据值脱敏（≤8 字符不得保留原值）', () => {
  it.each(['password=abc', 'token=abc', 'api_key=1234', 'secret=xy'])('%s 全遮', (input) => {
    const out = redactErrorRaw(input);
    expect(out).not.toContain('abc');
    expect(out).not.toContain('1234');
    expect(out).not.toContain('xy');
    expect(out).toContain('*');
  });

  it('Authorization: Bearer 方案词不被二次打码，token 仍遮', () => {
    const out = redactErrorRaw('Authorization: Bearer abc');
    expect(out).toContain('Bearer');
    expect(out).not.toContain('abc');
  });
});
