import {
  classifyInboundFrame,
  decodeResult,
  type DialectCensusTracker,
  type WireDecodeResult,
} from '../../ir';
import { CODEX_SERVER_REQUEST_CATALOG } from './catalog';

type Json = Record<string, unknown>;

function asRecord(value: unknown): Json | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Json)
    : undefined;
}

export interface CodexDecodedQuestionItem {
  readonly questionId: string;
  readonly question: string;
  readonly header?: string;
  readonly options: Array<{ label: string; description?: string }>;
}

export type CodexDecodedServerRequest =
  | {
      readonly kind: 'approval';
      readonly approvalKind: 'commandExecution' | 'fileChange';
      readonly method: string;
      readonly threadId: string;
      readonly itemId?: string;
      readonly command?: string;
      readonly reason?: string;
    }
  | {
      readonly kind: 'permissions';
      readonly method: string;
      readonly threadId: string;
      readonly itemId?: string;
      readonly reason: string;
      readonly permissions: Record<string, unknown>;
    }
  | {
      readonly kind: 'userInput';
      readonly method: string;
      readonly questions: CodexDecodedQuestionItem[];
    }
  | {
      readonly kind: 'unsupported';
      readonly method: string;
    };

export interface CodexDecodedServerRequestOutcome {
  readonly result: WireDecodeResult;
  readonly request: CodexDecodedServerRequest;
}

export function decodeCodexServerRequest(
  method: string,
  rawParams: unknown,
  census?: DialectCensusTracker,
): CodexDecodedServerRequestOutcome {
  const params = asRecord(rawParams) ?? {};
  const classification = classifyInboundFrame(CODEX_SERVER_REQUEST_CATALOG, method, params, {
    census,
    emitSafeIgnoreIssue: false,
  });

  if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval') {
    const approvalKind = method.startsWith('item/commandExecution') ? 'commandExecution' : 'fileChange';
    return {
      result: classification.result,
      request: {
        kind: 'approval',
        approvalKind,
        method,
        threadId: String(params.threadId ?? ''),
        itemId: params.itemId == null ? undefined : String(params.itemId),
        command: params.command == null ? undefined : String(params.command),
        reason: params.reason == null ? undefined : String(params.reason),
      },
    };
  }

  if (method === 'item/permissions/requestApproval') {
    const permissions = asRecord(params.permissions) ?? {};
    return {
      result: classification.result,
      request: {
        kind: 'permissions',
        method,
        threadId: String(params.threadId ?? ''),
        itemId: params.itemId == null ? undefined : String(params.itemId),
        reason: params.reason == null ? '' : String(params.reason),
        permissions,
      },
    };
  }

  if (method === 'item/tool/requestUserInput') {
    const raw = Array.isArray(params.questions) ? params.questions : [];
    const questions: CodexDecodedQuestionItem[] = [];
    for (const item of raw.slice(0, 3)) {
      const rec = asRecord(item);
      if (!rec) continue;
      const question = String(rec.question ?? '');
      if (!question) continue;
      const options = (Array.isArray(rec.options) ? rec.options : [])
        .slice(0, 3)
        .map((opt) => asRecord(opt))
        .filter((opt): opt is Json => opt !== undefined)
        .map((opt) => ({
          label: String(opt.label ?? ''),
          description: opt.description == null ? undefined : String(opt.description),
        }))
        .filter((o) => !!o.label);
      questions.push({
        questionId: String(rec.id ?? question),
        question,
        header: rec.header == null ? undefined : String(rec.header),
        options,
      });
    }
    const issues = [...classification.result.issues];
    if (questions.length === 0) {
      issues.push({
        kind: 'parse-fail',
        engine: 'codex',
        detail: 'requestUserInput:no-questions',
        raw: params,
        severity: 'error',
      });
    }
    return {
      result: decodeResult([], issues),
      request: {
        kind: 'userInput',
        method,
        questions,
      },
    };
  }

  return {
    result: classification.result,
    request: { kind: 'unsupported', method },
  };
}
