import { L } from '../i18n';

export const ASK_FREE_TEXT_UNSUPPORTED_CODE = 'free_text_not_supported';

/**
 * 提问卡不支持自由文本回答时的本地校验拒收错误。
 *
 * 契约不变式：命中本错误时绝不向引擎发送 `value` 或 `cancelled: true`，
 * 绝不落库 `persistAskUserAnswer`，绝不发 `permission.resolved`，
 * 保持卡片 `awaiting` 与回合看门狗暂停，允许用户改选合法选项完成回合。
 */
export class AskFreeTextUnsupportedError extends Error {
  readonly code = ASK_FREE_TEXT_UNSUPPORTED_CODE;

  constructor(message?: string) {
    super(
      message ??
        L(
          '当前提问不支持自由文本回答，请从给定选项中选择',
          'This question does not accept free-text input. Please choose from the provided options.',
        ),
    );
    this.name = 'AskFreeTextUnsupportedError';
  }
}

export function isAskFreeTextUnsupportedError(err: unknown): err is AskFreeTextUnsupportedError {
  if (err instanceof AskFreeTextUnsupportedError) return true;
  if (typeof err === 'object' && err !== null) {
    const candidate = err as { code?: unknown; name?: unknown };
    return (
      candidate.code === ASK_FREE_TEXT_UNSUPPORTED_CODE ||
      candidate.name === 'AskFreeTextUnsupportedError'
    );
  }
  return false;
}
