/**
 * 危险脚本/命令 AI 意图与安全风险解读 — 复用设置中的轻量辅助模型（OpenAI 兼容接口）。
 *
 * 针对权限审批弹窗中晦涩难懂的脚本/长命令，异步生成通俗用途与风险分级，
 * 辅助用户做出安全裁决。任何网络失败/超时/格式异常一律返回 null，
 * 绝不阻塞审批流程与主进程。
 */

import type { ScriptExplanation, TitleGenSettings } from '@shared/types';
import type { DirectUsageRecorder } from './usage/directUsage';
import { log } from './log/logger';

const TIMEOUT_MS = 15_000;
/** 截取脚本前 4000 字符，防超长脚本撑爆 context 与 Token。 */
const MAX_SCRIPT_LEN = 4_000;

const SYSTEM_PROMPT =
  '你是一个脚本安全审计助手。你的任务是通俗解释给出的脚本或命令的核心用途与潜在系统风险。\n' +
  '必须仅输出合法 JSON 字符串，不要包含 markdown 标记或任何解释文字：\n' +
  '{\n' +
  '  "summary": "一句话通俗说明该脚本的核心目标（中文，不超过40字，说清楚它打算做什么）",\n' +
  '  "riskLevel": "low" 或 "medium" 或 "high",\n' +
  '  "risks": ["风险或关键操作特征1", "特征2"]\n' +
  '}\n' +
  '风险分级标准：\n' +
  '- high：涉及递归删除/强删文件、终止进程、修改系统配置/注册表、下载远程未知脚本直接执行、提权操作；\n' +
  '- medium：常规工作区文件写入或覆写、安装依赖包、修改项目配置；\n' +
  '- low：只读查询、状态检查、读取日志、常规测试或编译。\n' +
  '若无突出风险，risks 可为空数组。';

/**
 * 启发式安全关键词快速兜底判定。
 */
function heuristicRiskLevel(script: string): 'low' | 'medium' | 'high' {
  if (/(?:rm\s+-[rf]{1,2}|Remove-Item.*-Recurse|del\s+\/f|\bkill\s+-9|\bpkill\b|Stop-Process.*-Force|curl.*\|\s*(?:bash|sh)|iex\s*\(|Invoke-Expression|reg\s+(?:add|delete)|mkfs|dd\s+if=)/i.test(script)) {
    return 'high';
  }
  if (/(?:npm\s+install|pip\s+install|cargo\s+install|git\s+checkout\s+-f|git\s+reset\s+--hard|chmod\s+\+x|>+\s*[^&])/i.test(script)) {
    return 'medium';
  }
  return 'low';
}

/**
 * 解析清洗模型回包。
 */
function parseExplanationResponse(raw: string, fallbackScript: string): ScriptExplanation | null {
  // 清理推理思考段与 Markdown 围栏
  const clean = raw
    .replace(/<think>[\s\S]*?<\/think>/gi, '')
    .replace(/```(?:json)?\s*([\s\S]*?)\s*```/gi, '$1')
    .trim();

  try {
    const obj = JSON.parse(clean) as {
      summary?: unknown;
      riskLevel?: unknown;
      risks?: unknown;
    };
    if (typeof obj.summary === 'string' && obj.summary.trim()) {
      const level =
        obj.riskLevel === 'high' || obj.riskLevel === 'medium' || obj.riskLevel === 'low'
          ? obj.riskLevel
          : heuristicRiskLevel(fallbackScript);
      const risks = Array.isArray(obj.risks)
        ? obj.risks.map((r) => String(r).trim()).filter(Boolean)
        : [];
      return {
        summary: obj.summary.trim(),
        riskLevel: level,
        risks: risks.length > 0 ? risks : undefined,
      };
    }
  } catch {
    // JSON 解析失败时做正则启发式提取
    const summaryMatch = clean.match(/"summary"\s*:\s*"([^"]+)"/);
    if (summaryMatch?.[1]) {
      return {
        summary: summaryMatch[1].trim(),
        riskLevel: heuristicRiskLevel(fallbackScript),
      };
    }
    // 首行非空文本作为摘要兜底
    const firstLine = clean.split('\n').map((s) => s.trim()).filter(Boolean)[0];
    if (firstLine && firstLine.length <= 80 && !firstLine.startsWith('{')) {
      return {
        summary: firstLine,
        riskLevel: heuristicRiskLevel(fallbackScript),
      };
    }
  }
  return null;
}

export async function explainScript(
  cfg: TitleGenSettings,
  params: { script: string; title?: string },
  directUsage: DirectUsageRecorder,
): Promise<ScriptExplanation | null> {
  const baseUrl = cfg.baseUrl.trim().replace(/\/+$/, '');
  const model = cfg.model.trim();
  const script = (params.script ?? '').trim();

  // 未启用 AI 或缺少关键参数，直接跳过
  if (cfg.mode !== 'ai' || !baseUrl || !model || !script) {
    return null;
  }

  const truncatedScript = script.slice(0, MAX_SCRIPT_LEN);
  const userContent = params.title
    ? `操作上下文：${params.title}\n\n待执行脚本/命令：\n\`\`\`\n${truncatedScript}\n\`\`\``
    : `待执行脚本/命令：\n\`\`\`\n${truncatedScript}\n\`\`\``;

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), TIMEOUT_MS);

  try {
    const res = await fetch(`${baseUrl}/chat/completions`, {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'Content-Type': 'application/json',
        ...(cfg.apiKey.trim() ? { Authorization: `Bearer ${cfg.apiKey.trim()}` } : {}),
      },
      body: JSON.stringify({
        model,
        temperature: 0.1,
        max_tokens: 512,
        messages: [
          { role: 'system', content: SYSTEM_PROMPT },
          { role: 'user', content: userContent },
        ],
      }),
    });

    if (!res.ok) {
      log.warn('script-explain', 'HTTP error during script explanation', { baseUrl, status: res.status });
      return null;
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: { content?: string } }>;
      usage?: { prompt_tokens?: number; completion_tokens?: number; prompt_tokens_details?: { cached_tokens?: number } };
    };

    // 记账（与辅助模型同一分桶）
    void directUsage
      .record('titlegen', model, data.usage)
      .catch((err: unknown) => log.warn('script-explain', 'direct usage record failed', { model }, err instanceof Error ? err : undefined));

    const content = data.choices?.[0]?.message?.content ?? '';
    return parseExplanationResponse(content, script);
  } catch (err) {
    log.warn('script-explain', 'script explanation failed', undefined, err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}
