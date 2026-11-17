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
  TurnLifecycleKernel,
  type BeginPromptOptions,
  type PromptTurnHandle,
  type PromptTurnOutcome,
  type TurnKernelKey,
  type TurnLifecycleKernelOptions,
  type TurnLifecycleState,
} from './turnLifecycleKernel';
export {
  ShadowDualRunComparator,
  diffKernelConclusionEvents,
  isKernelConclusionEvent,
  type ShadowDualRunOptions,
  type ShadowMismatch,
} from './shadowComparator';
export {
  EVIDENCE_FRAME_KINDS,
  EVIDENCE_FRAME_KIND_SET,
  validateEvidenceFrame,
  type BackgroundEvidence,
  type CompactionSignalEvidence,
  type EvidenceFrame,
  type EvidenceKind,
  type EvidenceQuestionItem,
  type EvidenceValidationResult,
  type QuestionSignalEvidence,
  type RetrySignalEvidence,
  type SubagentSignalEvidence,
  type TurnSignalEvidence,
  type UsageSampleEvidence,
} from './evidenceTypes';
export {
  createLegacyKernelModes,
  defineProtocolProfile,
  resolveProtocolProfile,
  type KernelId,
  type KernelMode,
  type ProtocolProfile,
  type ProtocolProfileBase,
  type ProtocolProfilePatch,
  type ProtocolVersionOverride,
  type QuestionKernelProfile,
  type ResolvedProtocolProfile,
  type RetryKernelProfile,
  type SubagentCardKernelProfile,
  type TurnSettlementKernelProfile,
  type UsageKernelProfile,
} from './protocolProfile';
