#!/usr/bin/env node
/**
 * 引擎脚手架生成器 (Engine Template Generator)
 * 
 * 用途：降低新引擎接入成本，自动生成标准化的适配器骨架
 * 运行：node scripts/gen-engine-template.mjs <engineName>
 * 
 * 产出结构:
 * src/main/engine/<lowercase-name>/
 *   ├── <PascalCase>Adapter.ts      # 适配器骨架
 *   ├── resolve<PascalCase>.ts       # 注册逻辑
 *   ├── <PascalCase>Adapter.test.ts  # 桩测试用例矩阵
 *   └── README.md                    # 接入检查清单
 */

import { writeFileSync, readFileSync } from 'fs';
import { join } from 'path';

const BASE_DIR = '/home/user/ai-agent/cyberslots/src/main/engine';
const SHARED_TYPES = '/home/user/ai-agent/cyberslots/src/shared/types.ts';

// Parse command line args
const args = process.argv.slice(2);
if (args.length < 1) {
  console.error('Usage: node scripts/gen-engine-template.mjs <EngineName>');
  console.error('Example: node scripts/gen-engine-template.mjs MyEngine');
  process.exit(1);
}

const engineName = args[0];
const engineId = engineName.toLowerCase().replace(/[^a-z0-9]/g, '');
const adapterName = `${engineName}Adapter`;
const capitalize = (s) => s.charAt(0).toUpperCase() + s.slice(1);

console.log(`🏗️  Generating template for ${adapterName}...`);
console.log(`   Engine ID: ${engineId}`);

// Read shared types to extract capability definitions
const sharedTypesContent = readFileSync(SHARED_TYPES, 'utf-8');

// Extract capability interfaces from shared types
const capabilities = extractCapabilities(sharedTypesContent);

// Generate files
generateAdapterSkeleton(engineId, adapterName, capabilities);
generateResolveFile(engineId, adapterName);
generateTestSkeleton(engineId, adapterName, capabilities);
generateReadme(engineName, engineId, capabilities);

console.log(`✅ Generated ${adapterName} skeleton`);
console.log(`\nNext steps:`);
console.log(`  1. Review generated files in src/main/engine/${engineId}/`);
console.log(`  2. Implement protocol translation logic`);
console.log(`  3. Run: npm run test:${engineId}`);
console.log(`  4. Update docs/features/new-engine-integration.md`);

function extractCapabilities(typesContent) {
  // Find all capability-related type/interface definitions
  const capabilities = [];
  
  const interfaceMatches = typesContent.matchAll(/export (interface|type) (\w+)(?:<[^]>+>)?\s*{([^}]+)}/g);
  
  for (const match of interfaceMatches) {
    const interfaceName = match[2];
    const methods = match[3].trim();
    
    // Filter for capability interfaces
    if (['EngineEvent', 'EngineAdapter', 'UsageInfo'].includes(interfaceName)) continue;
    
    // Extract method names
    const methodNames = methods
      .split('\n')
      .map(l => l.trim())
      .filter(l => l && !l.startsWith('//'))
      .map(l => l.match(/^(\w+)\??\(/)?.[1])
      .filter(Boolean);
    
    capabilities.push({
      name: interfaceName,
      methods: methodNames,
      isCapability: true,
    });
  }
  
  return capabilities.filter(c => c.methods.length > 0).slice(0, 10); // Limit to first 10
}

function generateAdapterSkeleton(engineId, adapterName, capabilities) {
  const content = `/**
 * ${adapterName} — Protocol adapter for ${capitalize(engineId)} engine.
 *
 * ## Responsibilities
 * 1. Spawn/connect to ${engineId} CLI or RPC endpoint
 * 2. Translate ${engineId} wire events → \`EngineEvent\` (shared)
 * 3. Project user actions → ${engineId} protocol commands
 *
 * ## Protocol Documentation
 * TODO: Replace with actual ${engineId} documentation URL
 * - Wire format: JSON-RPC 2.0 / WebSocket / Stdio?
 * - Event names: ${engineId} specific event naming convention
 * - Error codes: Native error taxonomy
 *
 * ## Implementation Checklist
 * [ ] start(): Connect and authenticate
 * [ ] prompt(): Send user message, await turn completion
 * [ ] cancel(): Interrupt active turn
 * [ ] dispose(): Clean up resources (kill process/close connection)
 * 
 * [Optional capabilities - implement only if supported]
 * [ ] fork(): Session fork for sidechat
 * [ ] compact(): Context compression
 * [ ] setGoal()/controlGoal(): Goal control surface
 * [ ] steer(): In-flight turn guidance
 * [ ] nativeSlashCommand: Native slash command support
 * 
 * ## Testing Strategy
 * 1. Unit tests: Protocol codec layer (isolated from network)
 * 2. Integration tests: Real ${engineId} process with fixtures
 * 3. Replay tests: Recorded sessions → wire frame comparison
 * 
 * See: docs/workflows/ai-development-guidelines.md for AI collaboration rules
 */

import { EngineAdapter, EngineEventSink, EngineEvent } from '../EngineAdapter';
import type { TurnEndData, PermissionMode, UsageInfo } from '@shared/types';

interface ${adapterName}Config {
  /** Configuration options passed by SessionManager */
  cwd?: string;
  env?: Record<string, string>;
  timeoutMs?: number;
}

export class ${adapterName} implements EngineAdapter {
  private config: ${adapterName}Config;
  private eventSink: EngineEventSink;
  private childProcess?: any; // TODO: Replace with actual process handle type
  private sessionId?: string;
  
  constructor(config: ${adapterName}Config, eventSink: EngineEventSink) {
    this.config = config;
    this.eventSink = eventSink;
  }
  
  /**
   * Step 1: Spawn/connect to ${engineId}
   * Must return valid engineSessionId (UUID format)
   */
  async start(): Promise<{ engineSessionId: string }> {
    // TODO: Implement connection logic
    // - Spawn CLI process OR connect to RPC endpoint
    // - Perform authentication handshake
    // - Initialize session state
    
    const sessionId = crypto.randomUUID();
    this.sessionId = sessionId;
    
    // Emit initialization event
    this.eventSink({
      kind: 'init',
      data: { sessionId },
    });
    
    return { engineSessionId: sessionId };
  }
  
  /**
   * Step 2: Send user prompt
   * Resolves when turn completes (turn_end event received)
   */
  async prompt(
    text: string, 
    attachments?: string[], 
    effort?: string
  ): Promise<void> {
    // TODO: Implement prompt sending logic
    // - Serialize prompt to ${engineId} wire format
    // - Attach attachments (image paths, file references)
    // - Register turn callback for turn_end event
    // - Await resolution
    
    return new Promise((resolve, reject) => {
      // Example structure:
      /*
      const payload = {
        type: 'prompt',
        text,
        attachments,
        ...(effort ? { effort } : {}),
      };
      
      this.sendMessage(payload);
      
      this.registerTurnHandler((event) => {
        if (event.kind === 'turn_end') {
          resolve();
        }
      });
      */
      
      reject(new Error('TODO: Implement prompt()'));
    });
  }
  
  /**
   * Interrupt active turn (soft cancel)
   */
  async cancel(): Promise<void> {
    // TODO: Implement cancellation logic
    // - Send interrupt signal to ${engineId}
    // - Wait for graceful shutdown
    // - Emit interruption event
    
    throw new Error('TODO: Implement cancel()');
  }
  
  /**
   * Cleanup: Kill process, close connections, release resources
   */
  async dispose(): Promise<void> {
    if (this.childProcess) {
      // Windows: taskkill /f /pid <pid>
      // POSIX: kill -TERM <pid>
      this.childProcess.kill('SIGTERM');
      this.childProcess = undefined;
    }
    
    this.sessionId = undefined;
  }
  
  /* ==================== OPTIONAL CAPABILITIES ==================== */
  /* Uncomment and implement only if supported by ${engineId}           */
  
  /*
  fork?(): Promise<{ engineSessionId: string } | null> {
    // Check if ${engineId} supports native session fork
    // If no: return null (fallback to history replay)
    // If yes: create forked thread/session
    
    return Promise.resolve(null);
  }
  
  compact?(): Promise<void> {
    // Invoke ${engineId} context compression API
    // Map to COMPACT_STARTED → COMPACT_COMPLETED flow
    throw new Error('Not implemented');
  }
  
  setGoal?(objective: string): Promise<void> {
    // Set goal for ${engineId} (if supports codex-style goals)
    throw new Error('Not implemented');
  }
  
  setMode?(mode: PermissionMode): Promise<void> {
    // Update permission mode (restricted/authorised/safe)
    throw new Error('Not implemented');
  }
  
  snapshotInFlightUsage?(): InFlightUsageSnapshot | null {
    // Return current turn usage snapshot (input/output tokens)
    // Used for checkpoint/recovery on crash
    return null;
  }
  
  takeBackgroundUsage?(): UsageInfo | undefined {
    // Consume background usage (subagents, async jobs)
    // Returns accumulated usage, clears internal ledger
    return undefined;
  }
  
  cancelSubagent?(subagentId: string): Promise<boolean> {
    // Cancel running subagent by ID
    // Returns true if cancelled, false if not found
    return Promise.resolve(false);
  }
  
  listSubagents?(): Promise<Array<{ id: string }>> {
    // List all active subagents in current session
    return Promise.resolve([]);
  }
  
  readSubagentTranscript?(ref: { subagentId?: string }): Promise<any> {
    // Fallback transcript reader (file-based preferred)
    return Promise.resolve({ entries: [] });
  }
  */
  
  /* ==================== PRIVATE HELPERS ==================== */
  
  private sendMessage(payload: unknown): void {
    // TODO: Implement wire protocol serialization
    // - Convert payload to ${engineId} format
    // - Write to stdout pipe or send via WebSocket
    // - Buffer for reliability checks
    
    console.log('[${adapterName}] Sending:', JSON.stringify(payload));
  }
  
  private registerTurnHandler(callback: (event: EngineEvent) => void): void {
    // TODO: Register event listener for turn lifecycle
    // This should be called internally when start() establishes connection
    
    // Example:
    // this.process.on('message', (msg) => {
    //   const event = this.decodeWireMessage(msg);
    //   callback(event);
    // });
  }
  
  private decodeWireMessage(raw: unknown): EngineEvent {
    // TODO: Transform ${engineId} wire format → canonical EngineEvent
    // Key mappings:
    // - Message type → event kind (text_delta, tool_call, etc.)
    // - Error codes → provider field
    // - Token counts → usage fields
    
    throw new Error('TODO: Implement wire decoding');
  }
}
`;

  writeFileSync(
    join(BASE_DIR, engineId, `${adapterName}.ts`),
    content,
    'utf-8'
  );
}

function generateResolveFile(engineId, adapterName) {
  const content = `/**
 * Resolve ${capitalize(engineId)} engine registration
 * 
 * This file exports the adapter factory function required by
 * SessionManager to instantiate adapters on demand.
 */

import { ${adapterName} } from './${adapterName}Adapter';

/**
 * Factory function signature expected by SessionManager
 */
export function resolve${adapterName}(
  config: { cwd?: string; env?: Record<string, string> },
  eventSink: (event: any) => void,
): any {
  return new ${adapterName}(config, eventSink);
}

/**
 * Optional: Add engine-specific validation hooks
 */
export async function validate${adapterName}Installation(): Promise<void> {
  // TODO: Verify ${engineId} CLI is installed and accessible
  // Examples:
  // - Check binary exists in PATH
  // - Verify version meets minimum requirement
  // - Test basic command execution
  
  try {
    const result = await spawn('${engineId}', ['--version']);
    console.log('[${adapterName}] Installed version:', result.stdout);
  } catch (err) {
    throw new Error(
      '${engineId} CLI not found. Install from: https://example.com/install'
    );
  }
}

/**
 * Optional: Version compatibility matrix
 */
export const SUPPORTED_VERSIONS = {
  min: '1.0.0',
  max: '2.0.0',
  recommended: '1.5.0',
};
`;

  writeFileSync(
    join(BASE_DIR, engineId, `resolve${adapterName}.ts`),
    content,
    'utf-8'
  );
}

function generateTestSkeleton(engineId, adapterName, capabilities) {
  const content = `/**
 * Tests for ${adapterName}
 * 
 * Coverage targets:
 * - Protocol codec layer: >80%
 * - Integration tests (real process): ≥5 per capability
 * - Snapshot tests (replay mode): 1 scenario per capability
 */

import { ${adapterName} } from './${adapterName}Adapter';
import { validate${adapterName}Installation } from './resolve${adapterName}';

describe('${adapterName}', () => {
  let adapter: ${adapterName};
  let eventSink: jest.Mock;
  
  beforeEach(() => {
    eventSink = jest.fn();
    adapter = new ${adapterName}({}, eventSink);
  });
  
  afterEach(() => {
    adapter.dispose();
  });
  
  describe('start()', () => {
    it('spawns ${engineId} process and returns sessionId', async () => {
      const result = await adapter.start();
      
      expect(result.engineSessionId).toMatch(/[0-9a-f]{8}-.../);
      expect(eventSink).toHaveBeenCalledWith({
        kind: 'init',
        data: { sessionId: result.engineSessionId },
      });
    });
    
    it('throws if ${engineId} not installed', async () => {
      // Mock invalid configuration
      const badAdapter = new ${adapterName}({ cwd: '/nonexistent' }, eventSink);
      await expect(badAdapter.start()).rejects.toThrow();
    });
  });
  
  describe('prompt()', () => {
    it('resolves when turn completes', async () => {
      // TODO: Add fixture for ${engineId} response
      await expect(adapter.prompt('Hello')).resolves.toBeUndefined();
    });
    
    it('includes attachments in payload', async () => {
      // Mock attachment handling
      const attachments = ['/path/to/image.png'];
      await expect(adapter.prompt('Describe image', attachments)).resolves.toBeUndefined();
    });
    
    it('applies effort parameter if supported', async () => {
      // Check if ${engineId} supports effort/thinking depth
      await expect(adapter.prompt('Task', [], 'high')).resolves.toBeUndefined();
    });
  });
  
  describe('cancel()', () => {
    it('interrupts active turn gracefully', async () => {
      // Start turn, then cancel mid-execution
      await expect(adapter.cancel()).resolves.toBeUndefined();
    });
    
    it('emits interruption event', async () => {
      // Verify event sink receives interrupt signal
      await adapter.cancel();
      expect(eventSink).toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'turn_interrupted' })
      );
    });
  });
  
  /* ==================== CAPABILITY TESTS ==================== */
  /* Uncomment for capabilities you plan to support               */
  
  /*
  describe('fork()', () => {
    it('returns null if not supported', async () => {
      const result = await adapter.fork?.();
      expect(result).toBeNull();
    });
    
    it('creates forked session if supported', async () => {
      // Skip if fork not supported
      if (!adapter.fork) return;
      
      const result = await adapter.fork();
      expect(result).toBeDefined();
      expect(result.engineSessionId).not.toBe(adapter.sessionId);
    });
  });
  
  describe('compact()', () => {
    it.skip('compresses context window if supported', async () => {
      // Skip until implementation added
    });
  });
  
  describe('setGoal()', () => {
    it.skip('sets goal object if supported', async () => {
      // Skip until implementation added
    });
  });
  */
  
  /* ==================== INSTALLATION VALIDATION ==================== */
  
  describe('validate${capitalize(engineId)}Installation()', () => {
    it('passes when ${engineId} is installed', async () => {
      // This test will fail locally if ${engineId} not installed
      // CI should have ${engineId} pre-installed
      await expect(validate${adapterName}Installation()).resolves.not.toThrow();
    });
    
    it('throws informative error when not installed', async () => {
      // Mock PATH to exclude ${engineId}
      const originalPath = process.env.PATH;
      process.env.PATH = '/empty';
      
      try {
        await validate${adapterName}Installation();
        fail('Should have thrown');
      } catch (err) {
        expect(err.message).toContain('${engineId} CLI not found');
      } finally {
        process.env.PATH = originalPath;
      }
    });
  });
});
`;

  writeFileSync(
    join(BASE_DIR, engineId, `${adapterName}.test.ts`),
    content,
    'utf-8'
  );
}

function generateReadme(engineName, engineId, capabilities) {
  const content = `# ${engineName} Engine Integration Guide

## Overview

This directory contains the ${adapterName} adapter for integrating ${capitalize(engineName)} into CyberSlots.

## Quick Start

### 1. Prerequisites
- ${engineName} CLI installed (>= ${getMinVersion(engineId)})
- Node.js >= 18
- macOS / Linux / Windows (WSL2)

### 2. Installation Verification
```bash
${engineName} --version
```

### 3. Development Setup
```bash
cd src/main/engine/${engineId}
npm install  # Install dependencies
npm test     # Run adapter tests
```

## Architecture

```
┌─────────────────┐         ┌──────────────────┐
│ SessionManager  │ ─────▶  | ${adapterName}      |
│ (main process)  │         │   Adapter        |
└─────────────────┘         └────────┬─────────┘
                                     │
                              Wire Protocol
                                     ▼
                          ┌──────────────────┐
                          │  ${engineName} CLI     │
                          │  / RPC Endpoint  │
                          └──────────────────┘
```

## Supported Capabilities

Based on shared capability matrix:

| Capability | Status | Notes |
|------------|--------|-------|
| Core (start/prompt/cancel) | ✅ Required | Implement in v1 |
| Fork | ⚠️ Optional | Sidechat support |
| Compact | ⚠️ Optional | Context compression |
| Goal Control | ⚠️ Optional | Codex-style goals |
| Steering | ⚠️ Optional | In-flight guidance |
| Native Slash Commands | ⚠️ Optional | /command routing |
| Subagent Management | ⚠️ Optional | Swarm mode |

**Target:** Core capabilities only for v1 MVP

## Protocol Reference

See: [${engineName} Documentation](https://example.com/docs)

### Events
- \`turn/start\`: New turn begins
- \`text/delta\`: Model output fragment
- \`tool_call\`: Tool invocation
- \`turn/end\`: Turn completion

### Errors
- \`provider\`: LLM-side errors (rate limit, model unavailable)
- \`network\`: Connection failures
- \`protocol\`: Wire format errors

## Testing Strategy

### Unit Tests
- Protocol codec layer (isolated)
- Event decoding logic
- Payload serialization

### Integration Tests
- Real ${engineName} process spawning
- Fixture-based turn replay
- Error injection scenarios

### Snapshot Tests
- Record: \`CS_SNAPSHOT=record node scripts/run-tests.ts\`
- Replay: \`CS_SNAPSHOT=replay node scripts/run-tests.ts\`

## Troubleshooting

### Common Issues

**Issue:** "spawn ${engineName} ENOENT"
- **Fix:** Ensure ${engineName} is in PATH: \`export PATH=$PATH:/path/to/${engineName}\`

**Issue:** "Protocol error: Unknown event type X"
- **Fix:** Update \`decodeWireMessage()\` to handle new event types

**Issue:** "Turn never completes (timeout)"
- **Fix:** Check ${engineName} logs for hang points
- Increase timeout in SessionManager config

## Next Steps

1. [ ] Complete core capability implementations (start/prompt/cancel/dispose)
2. [ ] Add protocol codec unit tests
3. [ ] Create integration test fixtures
4. [ ] Document ${engineName} version compatibility
5. [ ] Update AGENTS.md → docs/agents/engine.md capability matrix

## Related Documents

- [AGENTS.md](../../../AGENTS.md) — Overall architecture
- [docs/agents/engine.md](../../../docs/agents/engine.md) — Engine adapter rules
- [docs/workflows/ai-development-guidelines.md](../../../docs/workflows/ai-development-guidelines.md) — AI collaboration rules

---
*Template generated by scripts/gen-engine-template.mjs*
`;

  writeFileSync(
    join(BASE_DIR, engineId, 'README.md'),
    content,
    'utf-8'
  );
}

function getMinVersion(engineId) {
  const versions = {
    codex: '0.1.0',
    omp: '18.0.0',
    claude: '4.0.0',
    kimi: '1.0.0',
    opencode: '2.0.0',
  };
  return versions[engineId] || '1.0.0';
}
