# ADR 001: Engine Adapter Capability Interfaces

## Status

Accepted (2026-10-21)

## Background

Current `EngineAdapter` interface contains 30+ methods, leading to:
1. Violation of Open/Closed Principle when adding new capabilities
2. Runtime capability detection instead of compile-time guarantees
3. No type system expression for adapter capability combinations

## Decision

**现状与方向**

`EngineAdapter` 当前是约 39 个成员的单体接口（8 必填 / 31 可选）。ADR 提出 capability-interface composition，但代码尚未完全落地。

**阶段性策略**

1. **存量接口维持单体**：不一次性重写现有适配器的接口形态，避免大规模重构风险。
2. **新增能力优先走 facet**：未来新增能力时，按独立 interface 组织（如 `Steerable`、`Forkable`），不再向 `EngineAdapter` 主接口平铺。
3. **渐进迁移**：当某引擎需要新增能力且改动量可控时，可逐步将该引擎的实现调整为 facet 组合形态。

**不变量**

- `ENGINE_CAPABILITIES` 三态表继续作为静态上限约束。
- parity matrix 和 conformance 测试保持独立维护，不得由 registry 自动生成期望。
- 新增能力必须同时进 `CAPABILITY_FACE_META`、`ENGINE_CAPABILITIES`、parity matrix 与 emit-parity（如适用）。

## Migration Strategy

### Phase 1: Parallel Period (0-4 weeks)
- Keep existing `EngineAdapter` interface
- New capabilities use independent interfaces
- SessionManager detects both interface types

### Phase 2: Transition Period (5-12 weeks)
- `EngineAdapter` extends composed capability interfaces
- Adapters implement capability interfaces progressively
- Compile-time verification: adapters must declare `implements X, Y, Z`

### Phase 3: Cleanup (13+ weeks)
- Deprecate monolithic `EngineAdapter`
- All capabilities through capability interfaces
- API documentation completely updated

## Impact

### Positive
✅ Type safety: compiler guarantees adapter supports required capabilities  
✅ Extensibility: new capabilities don't affect existing code  
✅ Test isolation: can mock specific capability interfaces  
✅ AI-friendly: AI generation focuses on relevant capability interfaces  

### Negative
⚠️ Initial refactoring cost: ~500 lines of interface code  
⚠️ Increased implementation complexity for adapters  
⚠️ Large documentation migration workload  

### Mitigation
- Automated tooling: `scripts/refactor-to-capability-interfaces.mjs`
- Progressive migration per engine (start simple with a single-protocol CLI engine)
- CI warnings during transition period

## Discarded Options

### Option B: TypeScript Mixins
**Rejected:** Complex type inference, error-prone AI generation, high debugging cost.

### Option C: Runtime Checks + Keep Current
**Rejected:** High runtime failure cost conflicts with "static-first" principle.

## Related
- CyberSlots AGENTS.md → docs/agents/engine.md
- test/engineParity.matrix.ts
