/**
 * 重启中断任务的「继续处理」提示词单一真源（双端共用，契约 206）。
 *
 * 桌面总控台（i18n mission）与远程 RPC `session.resumeInterrupted` 共用此常量，
 * 避免手机端或服务端再抄第二份字面量导致文案或语言分裂。
 */
export const INTERRUPTED_RESUME_PROMPT = {
  zh: '继续处理中断的任务，从上次中断处接着完成。',
  en: 'Continue the interrupted task and finish it from where it left off.',
} as const;

export function getInterruptedResumePrompt(lang?: string): string {
  return lang === 'en' ? INTERRUPTED_RESUME_PROMPT.en : INTERRUPTED_RESUME_PROMPT.zh;
}
