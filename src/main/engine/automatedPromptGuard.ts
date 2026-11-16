/** Re-export from infra leaf module so existing engine callers/tests stay intact while D4 stays clean. */
export {
  assertAutomatedPromptAllowed,
  automatedPromptBlockedDisplayText,
  automatedPromptBlockedError,
  automatedPromptBlockingStatus,
  type PromptOrigin,
} from '../infra/automatedPromptGuard';
