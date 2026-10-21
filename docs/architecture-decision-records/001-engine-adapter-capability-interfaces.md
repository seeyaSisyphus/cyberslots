# ADR 001: Engine Adapter Capability Interfaces

## Status

Accepted (2026-10-21)

## Background

Current `EngineAdapter` interface contains 30+ methods, leading to:
1. Violation of Open/Closed Principle when adding new capabilities
2. Runtime capability detection instead of compile-time guarantees
3. No type system expression for adapter capability combinations

## Decision

**Adopt capability-interface composition pattern**

### Design Principles

```typescript
// ❌ Current approach: monolithic interface
interface EngineAdapter {
  start(): Promise<any>;
  prompt(...): void;
  setGoal(...): void;        // not supported by some engines
  steer(...): boolean;       // not supported by some engines
  fork(): Promise<any>;      // not supported by some engines
  // ... 30+ methods
}

// ✅ New approach: composed capability interfaces
interface EngineCore {
  start(): Promise<{ engineSessionId: string }>;
  prompt(text: string): Promise<void>;
  cancel(): Promise<void>;
  dispose(): Promise<void>;
}

interface GoalControl extends EngineCore {
  setGoal(objective: string): Promise<void>;
  controlGoal(action: GoalControlAction): Promise<void>;
}

interface Steerable extends EngineCore {
  steer(text: string, ...): Promise<boolean>;
  cancelSteer?(messageId: string): Promise<SteerCancelResult>;
}

interface Forkable extends EngineCore {
  fork?(): Promise<{ engineSessionId: string } | null>;
}

// Adapter implementation
class CodexAdapter implements GoalControl, Steerable, Forkable {
  // only implements supported capabilities
}

class KimiAdapter implements EngineCore, GoalControl {
  // no fork capability
}
```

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
- Progressive migration per engine (start simple like antigravity)
- CI warnings during transition period

## Discarded Options

### Option B: TypeScript Mixins
**Rejected:** Complex type inference, error-prone AI generation, high debugging cost.

### Option C: Runtime Checks + Keep Current
**Rejected:** High runtime failure cost conflicts with "static-first" principle.

## Related
- CyberSlots AGENTS.md → docs/agents/engine.md
- test/engineParity.matrix.ts
