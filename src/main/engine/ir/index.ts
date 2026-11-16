export {
  IR_FRAME_KINDS,
  IR_FRAME_KIND_SET,
  type CanonicalFrame,
  type CanonicalFrameKind,
  type CanonicalToolUpsertFrame,
  type ToolCardFrameMode,
} from './types';
export {
  assertValidCanonicalFrame,
  validateCanonicalFrame,
  type CanonicalValidationResult,
} from './validator';
export {
  canonicalFrameToEngineEvent,
  CanonicalLifecycleKernel,
  type CanonicalLifecycleDisposeOptions,
  type CanonicalLifecycleKernelOptions,
} from './lifecycleKernel';
export {
  reportProtocolIssue,
  type ProtocolIssue,
  type ProtocolIssueKind,
} from './protocolIssue';
