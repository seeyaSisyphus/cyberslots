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
  classifyInboundFrame,
  defineDialectCatalog,
  DialectCensusTracker,
  diffDialectCensus,
  type ClassifyInboundOptions,
  type DialectCensusDiff,
  type DialectCensusSnapshot,
  type DialectFrameCatalog,
  type DialectFrameCatalogInit,
  type DialectFrameCensusEntry,
  type DialectHandledEntry,
  type InboundFrameClassification,
} from './dialectCatalog';
export {
  defaultOnInvalidMode,
  isIrTestEnvironment,
  canonicalFrameToEngineEvent,
  CanonicalLifecycleKernel,
  type CanonicalLifecycleDisposeOptions,
  type CanonicalLifecycleKernelOptions,
  type EmittedEventSink,
} from './lifecycleKernel';
export {
  issueSeverityOf,
  reportProtocolIssue,
  reportProtocolIssues,
  setProtocolIssueObserver,
  type ProtocolIssue,
  type ProtocolIssueKind,
  type ProtocolIssueSeverity,
} from './protocolIssue';
export {
  decodeResult,
  emptyDecodeResult,
  mergeDecodeResults,
  type CanonicalFrameSink,
  type NormalizedIntent,
  type PureWireDecoder,
  type WireDecodeResult,
} from './decoderContract';
export {
  ShadowDualRunComparator,
  TurnLifecycleKernel,
  type BeginPromptOptions,
  type PromptTurnHandle,
  type PromptTurnOutcome,
  type ShadowDualRunOptions,
  type ShadowMismatch,
  type TurnKernelKey,
  type TurnLifecycleKernelOptions,
  type TurnLifecycleState,
} from './turnLifecycleKernel';
