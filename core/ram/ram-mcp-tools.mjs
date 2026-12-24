/**
 * @file ram-mcp-tools.mjs
 * @description MCP JSON-RPC 2.0 tool catalog (`MCP_TOOLS`), argument/path validators,
 * semantic search header formatter, and lazy-loading tool dispatcher (`executeMcpToolWithDeps`).
 */

import path from 'node:path';
import { checkFileSecurity } from '../security-guard.mjs';
import { canonicalizeJson as defaultCanonicalizeJson } from '../toon-formatter.mjs';
import { isEphemeralTestWorkspace as defaultIsEphemeralTestWorkspace } from '../session-handoff.mjs';
import { executeRamBatchQuery as defaultExecuteRamBatchQuery } from './ram-batch-query.mjs';
import {
  TELEMETRY_PILLS_RESOURCE_URI,
  collectTelemetryPillsSnapshot,
} from './ram-mcp-apps.mjs';
import {
  getLocalGpuMod,
  getLspBridgeMod,
  getMutationGuardMod,
  getRuntimeWiretapMod,
} from './ram-lazy-deps.mjs';

// --- MCP JSON-RPC 2.0 Tool Definitions ---
export const MCP_TOOLS = [
  {
    name: 'ram_search',
    description: 'Instant in-RAM code, symbol, and text search across the cached workspace. Returns compact file:L#-L# snippets directly from memory without reading whole files.',
    annotations: {
      title: 'RAM Search',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Symbol name, identifier, error text, or keywords to search for in RAM.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxResults: { type: 'integer', description: 'Maximum matching files/snippets to return (default 10).' },
        contextLines: { type: 'integer', description: 'Lines of context around the match (default 2).' },
        includeFederated: { type: 'boolean', description: 'When true, also searches linked federated companion repositories.' },
      },
      required: ['query'],
    },
  },
  {
    name: 'ram_slice',
    description: 'Reads an exact line range OR extracts a variable data-flow slice straight from the RAM file buffer (<1ms, zero disk I/O when warm).',
    annotations: {
      title: 'RAM Slice',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        symbol: { type: 'string', description: 'Optional variable/function name for Program Slicer data-flow distillation or AST Knapsack focus.' },
        section: { type: 'string', description: 'Optional Markdown heading title or slug to slice a single section directly from RAM without reading the whole .md file.' },
        startLine: { type: 'integer', description: 'Start line (1-indexed, default 1).' },
        endLine: { type: 'integer', description: 'End line (inclusive, default 120).' },
        skeleton: { type: 'boolean', description: 'Optional LongCodeZip AST Knapsack mode: folds non-relevant symbols to 1-line skeletons while keeping focus blocks verbatim.' },
        callGraph: { type: 'boolean', description: 'When true with symbol, extracts full AST symbol body (if matched) plus 1-hop callers & callees.' },
        query: { type: 'string', description: 'Optional query focus used when skeleton=true to rank and expand relevant symbol blocks.' },
        maxChars: { type: 'integer', description: 'Optional character budget when skeleton=true (default 3200).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'ram_context_pack',
    description: 'Builds a one-shot Zero-Turn context bundle straight from RAM: relevant slices, Blast Radius dependencies, Pitfall Ledger, Handoff, and RAM RepoMap.',
    annotations: {
      title: 'Zero-Turn Context Pack',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task description or question.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxChars: { type: 'integer', description: 'Maximum output character budget (default 4800).' },
        phase: { type: 'string', enum: ['auto', 'explore', 'edit', 'debug'], description: 'Dynamic SWE-Pruner phase budget mode (default auto).' },
        toon: { type: 'boolean', description: 'Use compact TOON notation for RepoMap (-35% tokens).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'ram_warm_workspace',
    description: 'Preloads and indexes an entire repository into RAM (respecting ramMaxBudgetMb, adaptive 512 MB–32 GB, default 4 GB) and activates live fs.watch synchronization.',
    annotations: {
      title: 'Warm Workspace in RAM',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root directory to warm in RAM.' },
        maxFiles: { type: 'integer', description: 'Maximum files to load (default 30000).' },
      },
      required: ['workspaceRoot'],
    },
  },
  {
    name: 'ram_stats',
    description: 'Reports live RAM cache usage (usedMb vs configured adaptive budget up to 32 GB), hit rate, cached workspaces, or evicts a cached workspace.',
    annotations: {
      title: 'RAM Cache Stats & Evict',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        resourceUri: TELEMETRY_PILLS_RESOURCE_URI,
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        evictTarget: { type: 'string', description: 'Optional workspace path or "all" to evict from RAM.' },
      },
    },
  },
  {
    name: 'ram_app_telemetry_refresh',
    description: 'App-only zero-token telemetry refresh and quick RAM/GPU actions for the inline Context/RAM/GPU/CPU pills widget.',
    annotations: {
      title: 'Telemetry Pills App Actions',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    _meta: {
      ui: {
        visibility: ['app'],
      },
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['refresh', 'evict_ram', 'unload_gpu'],
          description: 'App action to execute (default refresh).',
        },
        evictTarget: { type: 'string', description: 'Optional workspace path or "all" when action="evict_ram".' },
        workspaceRoot: { type: 'string', description: 'Optional workspace root.' },
      },
    },
  },
  {
    name: 'gpu_distill',
    description: 'Offloads raw large logs, stacktraces, raw web/docs dumps, or large local files (via filePath or @file:<path> at zero cloud tokens) to the local RTX GPU (Ollama, adaptive VRAM cap up to 32 GB) and returns a crisp token-saving digest.',
    annotations: {
      title: 'Local GPU Log/Doc Distiller',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Preferred: path to a local log, test output, JSON dump, or doc/source file to read and distill locally (0 cloud input/output tokens).' },
        workspaceRoot: { type: 'string', description: 'Optional workspace root directory for resolving relative filePath (defaults to CWD).' },
        startLine: { type: 'integer', description: 'Optional 1-indexed start line when distilling a file slice.' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line when distilling a file slice.' },
        text: { type: 'string', description: 'Raw text, build log, error trace, documentation dump, or "@file:<path>" to compress/analyze locally.' },
        query: { type: 'string', description: 'Optional specific question or focus to extract.' },
        mode: { type: 'string', enum: ['error_log', 'docs', 'code_digest', 'qa', 'general'], description: 'Distillation focus mode (default general / auto-detected by extension).' },
        maxOutputTokens: { type: 'integer', description: 'Maximum digest tokens to return (default 450).' },
      },
    },
  },
  {
    name: 'gpu_semantic_search',
    description: 'Hybrid GPU semantic embedding search + adaptive (up to 32 GB) In-RAM Buffer slicing. Finds relevant code by meaning (even Russian/conceptual queries) without exact symbol names.',
    annotations: {
      title: 'Hybrid GPU+RAM Semantic Search',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: 'Natural language or conceptual description of what to find in the repository.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxResults: { type: 'integer', description: 'Maximum snippets to return (default 6).' },
        contextLines: { type: 'integer', description: 'Extra context lines around matched chunks (default 2).' },
      },
      required: ['query'],
    },
  },
  {
    name: 'gpu_status',
    description: 'Reports live GPU telemetry (VRAM, tempC, utilPct, thermal guard, Ollama models, saved tokens) OR triggers workspace vector indexing ("warm_index"), VRAM cap enforcement ("enforce_cap"), DDR5 GGUF pre-warming ("warm_host_ram"), or VRAM unload ("unload").',
    annotations: {
      title: 'Local GPU Status & Vector Index',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['status', 'warm_index', 'unload', 'enforce_cap', 'warm_host_ram'], description: 'Action to perform (default status).' },
        workspaceRoot: { type: 'string', description: 'Workspace root for warm_index (defaults to CWD).' },
      },
    },
  },
  {
    name: 'lsp_diagnostics',
    description: 'Runs live Language Server Protocol (LSP) type/semantic diagnostics on a file via the persistent LSP bridge (TS/JS, Python, Go, Rust).',
    annotations: {
      title: 'LSP Live Diagnostics',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 350).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'lsp_references',
    description: 'Queries exact LSP symbol references, definition location, and hover type signature at a given 1-indexed line and 0-indexed character.',
    annotations: {
      title: 'LSP References & Hover',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        line: { type: 'integer', description: '1-indexed line number (or 0-indexed when zeroIndexed=true).' },
        character: { type: 'integer', description: '0-indexed column offset (default 0).' },
        zeroIndexed: { type: 'boolean', description: 'Set true when line is already 0-indexed.' },
        includeDeclaration: { type: 'boolean', description: 'Include symbol declaration in references (default true).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 550).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'lsp_code_actions',
    description: 'Fetches zero-token LSP quick-fixes and organize-imports code actions for a file (and optionally returns edited text when apply=true).',
    annotations: {
      title: 'LSP Quick-Fix Code Actions',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Absolute or workspace-relative file path.' },
        apply: { type: 'boolean', description: 'When true, computes updated file text by applying the first WorkspaceEdit action.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        timeoutMs: { type: 'integer', description: 'Optional timeout in milliseconds (default 550).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'git_bisect_auto',
    description: 'Runs automated binary-search `git bisect` inside an isolated temporary detached worktree to pinpoint the exact commit that broke a test command without modifying the working tree.',
    annotations: {
      title: 'Automated Git Bisect Culprit Finder',
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Repository workspace root directory (defaults to CWD).' },
        goodRef: { type: 'string', description: 'Known passing Git commit SHA, branch, or tag (e.g. HEAD~10).' },
        badRef: { type: 'string', description: 'Known failing Git commit SHA or ref (defaults to HEAD).' },
        testCommand: { type: 'string', description: 'Deterministic verification command returning 0 on pass and non-zero on failure.' },
        timeoutMs: { type: 'integer', description: 'Per-step timeout in ms (default 20000).' },
      },
      required: ['goodRef', 'testCommand'],
    },
  },
  {
    name: 'ram_graph_query',
    description: 'Queries the in-RAM Knowledge Graph: shortest k-hop paths (mode="path"), clusters & God Nodes ("clusters"|"god_nodes"|"summary"), cross-cluster bridges ("surprising_bridges"), architecture audit questions ("questions"), transitive reverse blast radius incl. dynamic_import & re_exports ("affected"), full report ("report"), doc/config links ("doc_refs"), or entity explanations ("explain").',
    annotations: {
      title: 'RAM Knowledge Graph Query',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        mode: {
          type: 'string',
          enum: ['path', 'clusters', 'god_nodes', 'doc_refs', 'explain', 'summary', 'surprising_bridges', 'bridges', 'questions', 'affected', 'report'],
          description: 'Graph query mode (default summary).',
        },
        from: { type: 'string', description: 'Starting symbol or file path for mode="path".' },
        to: { type: 'string', description: 'Destination symbol or file path for mode="path".' },
        target: { type: 'string', description: 'Target symbol name or file path for mode="doc_refs", mode="explain", or mode="affected".' },
        maxDepth: { type: 'integer', description: 'Maximum BFS hops for mode="path" (1..8, default 5).' },
        direction: { type: 'string', enum: ['both', 'directed'], description: 'Traversal direction for mode="path" (default both).' },
        maxClusters: { type: 'integer', description: 'Maximum clusters to return (default 8).' },
        maxGodNodes: { type: 'integer', description: 'Maximum God Nodes to return (default 5).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
      },
    },
  },
  {
    name: 'mutation_guard_check',
    description: 'Evaluates test suite strength on an isolated temporary copy using 1-point boundary operator mutations (>=, <=, ===, +/-1) without modifying the working tree.',
    annotations: {
      title: 'Semantic Mutation Test Guard',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        filePath: { type: 'string', description: 'Source file path under workspaceRoot.' },
        testFilePath: { type: 'string', description: 'Optional test file path (*.test.mjs); auto-resolved if omitted.' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxMutants: { type: 'integer', description: 'Maximum mutants to execute (default 4, max 6).' },
      },
      required: ['filePath'],
    },
  },
  {
    name: 'ram_ccr_retrieve',
    description: 'Headroom CCR (Compress-Cache-Retrieve): retrieves exact line slices or regex/substring matches from locally cached uncompressed command output by its SmartCrumb hash without re-running commands.',
    annotations: {
      title: 'Headroom CCR Original Output Retrieve',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        hash: { type: 'string', description: 'Hex hash from the [📦 CCR #<hash>] SmartCrumb marker.' },
        query: { type: 'string', description: 'Optional case-insensitive substring or regex pattern to filter matching lines (+/- 2 context lines).' },
        startLine: { type: 'integer', description: '1-indexed start line when reading sequentially without query (default 1).' },
        endLine: { type: 'integer', description: 'Optional 1-indexed end line (default startLine + 119).' },
        maxChars: { type: 'integer', description: 'Maximum output characters (default 6000).' },
      },
      required: ['hash'],
    },
  },
  {
    name: 'ram_memory_recall',
    description: '3-layer progressive episodic session memory recall (claude-mem style): search compact index ("index"), inspect chronological neighborhood ("timeline"), or hydrate full episode details/decisions ("details").',
    annotations: {
      title: 'Episodic Session Memory Recall',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['index', 'timeline', 'details'], description: 'Progressive recall layer (default index).' },
        query: { type: 'string', description: 'Search query (RU/EN keywords or filename) for mode="index".' },
        kind: { type: 'string', enum: ['session', 'decision', 'bugfix', 'feature', 'refactor', 'discovery'], description: 'Optional episode kind filter.' },
        anchorId: { type: 'string', description: 'Episode ID or short prefix for mode="timeline".' },
        before: { type: 'integer', description: 'Episodes before anchor in timeline (default 2).' },
        after: { type: 'integer', description: 'Episodes after anchor in timeline (default 2).' },
        ids: { type: 'array', items: { type: 'string' }, description: 'Episode IDs or prefixes to hydrate in mode="details".' },
        limit: { type: 'integer', description: 'Max index rows (default 8).' },
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
      },
    },
  },
  {
    name: 'ram_batch_query',
    description: 'Declarative read-only batch query across In-RAM Project Memory (up to 6 steps: search, slice, graph, symbols) with safe fromStep chaining, .agentignore security, secret redaction, and hard character budget.',
    annotations: {
      title: 'RAM Declarative Batch Query',
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    },
    inputSchema: {
      type: 'object',
      properties: {
        workspaceRoot: { type: 'string', description: 'Workspace root directory (defaults to CWD).' },
        maxTotalChars: { type: 'integer', description: 'Output character budget (default 6000, max 16000).' },
        steps: {
          type: 'array',
          minItems: 1,
          maxItems: 6,
          description: 'Up to 6 declarative read-only steps executed sequentially.',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string', enum: ['search', 'slice', 'graph', 'symbols'], description: 'Operation kind.' },
              query: { type: 'string', description: 'Search query or symbol filter.' },
              filePath: { type: 'string', description: 'Optional target file path for slice/symbols.' },
              fromStep: { type: 'integer', description: '0-indexed earlier step to chain top-N matched files from.' },
              topN: { type: 'integer', description: 'Max files to take from fromStep (default 2, max 5).' },
              startLine: { type: 'integer', description: 'Optional 1-indexed start line for slice.' },
              endLine: { type: 'integer', description: 'Optional 1-indexed end line for slice.' },
              symbol: { type: 'string', description: 'Optional symbol name for slice.' },
              section: { type: 'string', description: 'Optional Markdown heading for slice.' },
              skeleton: { type: 'boolean', description: 'AST Knapsack skeleton mode for slice.' },
              callGraph: { type: 'boolean', description: 'Include 1-hop callers/callees in symbol slice.' },
              maxResults: { type: 'integer', description: 'Max search hits (default 5, max 12).' },
              contextLines: { type: 'integer', description: 'Context lines around search matches (default 2).' },
              maxChars: { type: 'integer', description: 'Per-slice character budget (default 2000).' },
              mode: { type: 'string', description: 'Knowledge graph query mode (summary, explain, path, affected, doc_refs, etc.).' },
              target: { type: 'string', description: 'Target file or symbol for graph.' },
              from: { type: 'string', description: 'Origin symbol/file for graph mode="path".' },
              to: { type: 'string', description: 'Destination symbol/file for graph mode="path".' },
              maxDepth: { type: 'integer', description: 'Max BFS hops for graph (1..8).' },
              direction: { type: 'string', enum: ['both', 'directed'], description: 'Graph traversal direction.' },
              maxClusters: { type: 'integer', description: 'Maximum clusters to return in graph summary/report.' },
              maxGodNodes: { type: 'integer', description: 'Maximum God Nodes to return in graph summary/report.' },
            },
            required: ['op'],
          },
        },
      },
      required: ['steps'],
    },
  },
];

function validateLspTargetPathWithCheck(wsRoot, fileArg, toolName = 'lsp_diagnostics', checkFileSecurityFn = checkFileSecurity) {
  const cleanFile = String(fileArg || '').trim();
  if (!cleanFile) {
    return { allow: false, category: 'invalid_path', reason: 'LSP error: filePath is required.' };
  }
  const sec = checkFileSecurityFn({
    filePath: cleanFile,
    workspaceRoot: wsRoot,
    toolName,
    enforceWorkspaceBoundary: true,
  });
  if (!sec.allow) {
    return {
      allow: false,
      category: sec.category || 'security_blocked',
      reason: sec.reason || `Access to '${cleanFile}' is blocked by security policy.`,
    };
  }
  return { allow: true, category: 'clean', reason: '' };
}

export function validateLspTargetPath(wsRoot, fileArg, toolName = 'lsp_diagnostics') {
  return validateLspTargetPathWithCheck(wsRoot, fileArg, toolName, checkFileSecurity);
}

export function formatSemanticSearchHeader(res = {}) {
  if (res?.mode === 'hybrid_gpu_cpu_rerank') {
    return `[🎮 Hybrid GPU+CPU+RAM Search | ${res.model} | ${res.elapsedMs}ms + ${res.rerankElapsedMs ?? 0}ms CPU | ${res.totalChunksSearched} chunks]\n`;
  }
  if (res?.mode === 'hybrid_gpu_ram') {
    return `[🎮 Hybrid GPU+RAM Search | ${res.model} | ${res.elapsedMs}ms | ${res.totalChunksSearched} chunks]\n`;
  }
  return `[⚡ RAM Lexical Fallback${res?.gpuError ? ` (${res.gpuError})` : ''}]\n`;
}

export function validateMcpToolArgs(toolName, safeArgs = {}) {
  const argsObj = safeArgs && typeof safeArgs === 'object' && !Array.isArray(safeArgs) ? safeArgs : {};
  const toolDef = MCP_TOOLS.find((t) => t.name === toolName);
  const schema = toolDef?.inputSchema;
  if (!schema || typeof schema !== 'object') return null;

  const props = schema.properties && typeof schema.properties === 'object' ? schema.properties : {};
  const required = Array.isArray(schema.required) ? schema.required : [];
  for (const reqKey of required) {
    const val = argsObj[reqKey];
    const propType = props[reqKey]?.type;
    const missing =
      val === undefined ||
      val === null ||
      (propType === 'string' && (typeof val !== 'string' || !val.trim())) ||
      (propType === 'array' && (!Array.isArray(val) || val.length === 0));
    if (missing) {
      return { text: `Validation error for ${toolName}: missing required argument "${reqKey}".`, isError: true };
    }
  }

  for (const [propName, propDef] of Object.entries(props)) {
    if (!Array.isArray(propDef?.enum) || !Object.hasOwn(argsObj, propName)) continue;
    const rawVal = argsObj[propName];
    if (rawVal === undefined || rawVal === null || rawVal === '') continue;
    if (!propDef.enum.includes(rawVal)) {
      return {
        text: `Validation error for ${toolName}: invalid "${propName}" (${String(rawVal)}). Allowed: ${propDef.enum.join(', ')}.`,
        isError: true,
      };
    }
  }
  return null;
}

export async function executeMcpToolWithDeps(name, args = {}, opts = {}, deps = {}) {
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  args = safeArgs;
  const validationError = validateMcpToolArgs(name, safeArgs);
  if (validationError) {
    return validationError;
  }

  const safeOpts = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const safeDeps = deps && typeof deps === 'object' && !Array.isArray(deps) ? deps : {};

  const activeEngine = safeOpts.engine || safeDeps.engine;
  const registerWs = safeOpts.engine
    ? () => {}
    : (typeof safeDeps.registerDaemonWorkspace === 'function' ? safeDeps.registerDaemonWorkspace : () => {});
  const loadSettingsFn = typeof safeDeps.loadRamSettings === 'function'
    ? safeDeps.loadRamSettings
    : () => ({ enabled: true, lspBridgeEnabled: true, federatedWorkspaces: [] });
  const refreshBudgetFn = typeof safeDeps.refreshBudgetFromState === 'function'
    ? safeDeps.refreshBudgetFromState
    : loadSettingsFn;
  const st = safeOpts.settings || refreshBudgetFn();
  const canonicalize = typeof safeDeps.canonicalizeJson === 'function'
    ? safeDeps.canonicalizeJson
    : defaultCanonicalizeJson;
  const checkSec = typeof safeDeps.checkFileSecurity === 'function'
    ? safeDeps.checkFileSecurity
    : checkFileSecurity;
  const runBatchQuery = typeof safeDeps.executeRamBatchQuery === 'function'
    ? safeDeps.executeRamBatchQuery
    : defaultExecuteRamBatchQuery;
  const isEphemeralScratch = typeof safeDeps.isEphemeralOrScratchWorkspace === 'function'
    ? safeDeps.isEphemeralOrScratchWorkspace
    : () => false;
  const isEphemeralTest = typeof safeDeps.isEphemeralTestWorkspace === 'function'
    ? safeDeps.isEphemeralTestWorkspace
    : defaultIsEphemeralTestWorkspace;

  const ramDisabledRes = (toolName) => ({
    text: `RAM cache is disabled (ramCacheEnabled: false). Tool "${toolName}" skipped without warming workspace.`,
    isError: false,
  });
  const ramDisabledJsonRes = () => ({
    text: JSON.stringify({ ok: false, disabled: true, error: 'RAM cache is disabled (ramCacheEnabled: false).' }, null, 2),
    isError: false,
  });
  const lspDisabledRes = () => ({
    text: 'LSP bridge is disabled (lspBridgeEnabled: false).',
    isError: false,
  });

  const wsRoot = typeof safeDeps.resolveDefaultWorkspace === 'function'
    ? safeDeps.resolveDefaultWorkspace(safeArgs.workspaceRoot, safeArgs.filePath || '')
    : (typeof safeArgs.workspaceRoot === 'string' && safeArgs.workspaceRoot.trim()
        ? path.resolve(safeArgs.workspaceRoot.trim())
        : process.cwd());

  if (name === 'gpu_distill' || name === 'gpu_semantic_search' || name === 'ram_context_pack') {
    const sentinel =
      safeOpts.sentinel !== undefined
        ? safeOpts.sentinel
        : (
            (typeof safeDeps.getLoadedSentinel === 'function' ? safeDeps.getLoadedSentinel() : safeDeps.loadedSentinel) ||
            (typeof safeDeps.ensureSentinelLoaded === 'function' ? await safeDeps.ensureSentinelLoaded() : null)
          );
    try {
      sentinel?.preempt?.('mcp_tool');
    } catch {}
  }

  const getLocalGpu = async () => safeOpts.localGpuMod || safeDeps.localGpuMod || await getLocalGpuMod();
  const getActiveLspBridge = async () => safeOpts.lspBridge || safeDeps.lspBridge || (await getLspBridgeMod()).lspBridge;

  switch (name) {
    case 'ram_search': {
      if (!st.enabled) return ramDisabledRes('ram_search');
      registerWs(wsRoot);
      const queryText = String(args.query || '');
      const maxResults = args.maxResults || 10;
      const contextLines = args.contextLines ?? 2;
      const appendFederated = (textOut) => {
        if (!args.includeFederated) return textOut;
        try {
          const activeHub = safeOpts.knowledgeHub || safeDeps.knowledgeHub;
          const stCfg = loadSettingsFn();
          const fedRes = activeHub.searchFederatedPeers(wsRoot, queryText, activeEngine, {
            maxResults: 4,
            contextLines,
            extraPeers: safeOpts.federatedWorkspaces || stCfg.federatedWorkspaces || [],
          });
          if (fedRes?.formatted) {
            return `${textOut}\n\n${fedRes.formatted}`;
          }
        } catch {}
        return textOut;
      };
      if (queryText.trim().length >= 5) {
        const localGpu = await getLocalGpu();
        const gpuCfg = safeOpts.gpuCfgOverride
          ? localGpu.loadGpuConfig(safeOpts.gpuCfgOverride)
          : localGpu.loadGpuConfig();
        if (gpuCfg.gpuEnabled && gpuCfg.gpuSemanticSearch) {
          const semHits = await localGpu.peekWarmSemanticTargets(wsRoot, queryText, {
            topK: Math.min(8, maxResults),
            minSim: 0.39,
            timeoutMs: 140,
            recordTelemetry: true,
          });
          if (semHits.length > 0) {
            const hyb = activeEngine.buildHybridGoldContext(wsRoot, queryText, semHits, {
              maxResults,
              contextLines,
            });
            if (hyb.ok && hyb.results.length > 0) {
              return {
                text: appendFederated(`[🎮 Hybrid GPU+RAM Search | ${gpuCfg.gpuEmbedModel} | ${semHits.length} semantic hits + BM25F]\n${hyb.formatted}`),
                isError: false,
              };
            }
          }
        }
      }
      const res = activeEngine.search(wsRoot, queryText, {
        maxResults,
        contextLines,
      });
      return { text: appendFederated(res.formatted), isError: !res.ok };
    }
    case 'ram_slice': {
      if (!st.enabled) return ramDisabledRes('ram_slice');
      registerWs(wsRoot);
      const res = activeEngine.slice(wsRoot, args.filePath || '', {
        symbol: args.symbol || '',
        section: args.section || '',
        startLine: args.startLine || 1,
        endLine: args.endLine,
        skeleton: Boolean(args.skeleton),
        callGraph: Boolean(args.callGraph),
        query: args.query || '',
        maxChars: args.maxChars || 3200,
      });
      if (res?.ok && res?.file && typeof activeEngine.scheduleTrajectoryPrefetch === 'function') {
        try {
          activeEngine.scheduleTrajectoryPrefetch(wsRoot, [res.file], {
            source: 'ram_slice',
            maxNeighbors: 6,
            debounceMs: 50,
          });
        } catch {}
      }
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_context_pack': {
      if (!st.enabled) return ramDisabledRes('ram_context_pack');
      registerWs(wsRoot);
      const promptText = String(args.prompt || '');
      const localGpu = await getLocalGpu();
      const warmSemanticHits = await localGpu.peekWarmSemanticTargets(wsRoot, promptText, {
        topK: 6,
        minSim: 0.38,
        timeoutMs: 150,
        recordTelemetry: true,
      });
      const res = activeEngine.getContextPack(wsRoot, promptText, {
        maxChars: args.maxChars || 4800,
        warmSemanticHits,
        phase: args.phase || 'auto',
        toon: Boolean(args.toon),
      });
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_warm_workspace': {
      if (!st.enabled) return ramDisabledJsonRes();
      registerWs(wsRoot);
      const res = await activeEngine.warmWorkspaceAsync(wsRoot, { maxFiles: args.maxFiles || 30000 });
      return { text: JSON.stringify(res, null, 2), isError: !res.ok };
    }
    case 'ram_stats': {
      let statsText;
      let latestStats;
      if (args.evictTarget) {
        const ev = activeEngine.evict(args.evictTarget);
        if (typeof safeDeps.pruneEvictedWorkspacesState === 'function') {
          safeDeps.pruneEvictedWorkspacesState(args.evictTarget);
        }
        latestStats = activeEngine.getStats();
        statsText = canonicalize({ evicted: ev, stats: latestStats }, 2);
      } else {
        latestStats = activeEngine.getStats();
        statsText = canonicalize(latestStats, 2);
      }
      const structuredContent = await collectTelemetryPillsSnapshot({
        engine: activeEngine,
        ramStats: latestStats,
        wsRoot,
        cacheDir: typeof safeDeps.getCacheDir === 'function' ? safeDeps.getCacheDir() : '',
        loadRawState: safeOpts.loadRawState || safeDeps.loadRawState,
        getLocalGpu,
        getGpuStatusSnapshot: safeOpts.getGpuStatusSnapshot,
        getCpuStatusSnapshot: safeOpts.getCpuStatusSnapshot || safeDeps.getCpuStatusSnapshot,
        checkHistoryCompaction: safeOpts.checkHistoryCompaction,
        computeCacheWarmthStatus: safeOpts.computeCacheWarmthStatus,
      });
      return { text: statsText, structuredContent, isError: false };
    }
    case 'ram_app_telemetry_refresh': {
      const action = String(args.action || 'refresh').trim().toLowerCase();
      let actionSummary = 'Refreshed live Context/RAM/GPU/CPU telemetry.';
      if (action === 'evict_ram') {
        const target = String(args.evictTarget || 'all').trim() || 'all';
        activeEngine.evict(target);
        if (typeof safeDeps.pruneEvictedWorkspacesState === 'function') {
          safeDeps.pruneEvictedWorkspacesState(target);
        }
        actionSummary = `Evicted RAM cache (${target}).`;
      } else if (action === 'unload_gpu') {
        try {
          if (typeof safeOpts.unloadAllModels === 'function') {
            await safeOpts.unloadAllModels();
          } else {
            const localGpu = await getLocalGpu();
            if (typeof localGpu?.unloadAllModels === 'function') {
              await localGpu.unloadAllModels();
            }
          }
          actionSummary = 'Unloaded Ollama models from GPU VRAM.';
        } catch (err) {
          actionSummary = `GPU unload failed: ${err?.message || 'unknown error'}`;
        }
      }
      const latestStats = activeEngine.getStats();
      const structuredContent = await collectTelemetryPillsSnapshot({
        engine: activeEngine,
        ramStats: latestStats,
        wsRoot,
        cacheDir: typeof safeDeps.getCacheDir === 'function' ? safeDeps.getCacheDir() : '',
        loadRawState: safeOpts.loadRawState || safeDeps.loadRawState,
        getLocalGpu,
        getGpuStatusSnapshot: safeOpts.getGpuStatusSnapshot,
        getCpuStatusSnapshot: safeOpts.getCpuStatusSnapshot || safeDeps.getCpuStatusSnapshot,
        checkHistoryCompaction: safeOpts.checkHistoryCompaction,
        computeCacheWarmthStatus: safeOpts.computeCacheWarmthStatus,
      });
      structuredContent.lastAction = action;
      structuredContent.lastActionMessage = actionSummary;
      return { text: actionSummary, structuredContent, isError: false };
    }
    case 'gpu_distill': {
      let res;
      if (args.filePath) {
        const localGpu = await getLocalGpu();
        res = await localGpu.distillLocalFile({
          filePath: args.filePath,
          workspaceRoot: wsRoot,
          startLine: args.startLine,
          endLine: args.endLine,
          query: args.query || '',
          mode: args.mode || 'general',
          maxOutputTokens: args.maxOutputTokens || 450,
        });
      } else if (args.text) {
        const localGpu = await getLocalGpu();
        res = await localGpu.distillText({
          text: args.text,
          workspaceRoot: wsRoot,
          query: args.query || '',
          mode: args.mode || 'general',
          maxOutputTokens: args.maxOutputTokens || 450,
        });
      } else {
        return { text: 'GPU Distill error: provide filePath or text.', isError: true };
      }
      if (!res.ok) {
        return { text: `GPU Distill unavailable: ${res.error}`, isError: true };
      }
      const fileTag = res.sourceFile ? ` | file: ${path.basename(res.sourceFile)}` : '';
      const header = `[🎮 Local GPU Digest | ${res.model} | ${res.latencyMs}ms | saved ~${res.savedTokensEstimate} tok (${res.originalChars}->${res.distilledChars} chars)${fileTag}]`;
      return { text: `${header}\n${res.summary}`, isError: false };
    }
    case 'gpu_semantic_search': {
      if (!st.enabled) return ramDisabledRes('gpu_semantic_search');
      registerWs(wsRoot);
      const res = await activeEngine.searchSemantic(wsRoot, args.query || '', {
        maxResults: args.maxResults || 6,
        contextLines: args.contextLines ?? 2,
      });
      const prefix = formatSemanticSearchHeader(res);
      return { text: prefix + res.formatted, isError: !res.ok };
    }
    case 'gpu_status': {
      const action = args.action || 'status';
      if (action === 'unload') {
        const localGpu = await getLocalGpu();
        const u = await localGpu.unloadAllModels();
        return { text: JSON.stringify(u, null, 2), isError: !u.ok };
      }
      if (action === 'enforce_cap') {
        const localGpu = await getLocalGpu();
        const capRes = await localGpu.enforceVramCapInOllama();
        return { text: canonicalize(capRes, 2), isError: !capRes.ok };
      }
      if (action === 'warm_host_ram') {
        const localGpu = await getLocalGpu();
        const warmRes = await localGpu.warmGgufModelsInHostRam({ force: true });
        return { text: canonicalize(warmRes, 2), isError: !warmRes.ok };
      }
      if (action === 'warm_index') {
        if (!st.enabled) return ramDisabledJsonRes();
        registerWs(wsRoot);
        const warmRes = await activeEngine.warmWorkspaceAsync(wsRoot);
        const ws = warmRes?.files
          ? warmRes
          : (warmRes?.ok && typeof activeEngine.getOrCreateWorkspace === 'function'
              ? activeEngine.getOrCreateWorkspace(wsRoot)
              : null);
        if (!ws || !ws.files) return { text: 'Invalid workspaceRoot', isError: true };
        const wRes = typeof safeDeps.warmWorkspaceVectorsOnce === 'function'
          ? await safeDeps.warmWorkspaceVectorsOnce(ws.absRoot, ws.files, {
              maxNewFiles: 300,
              ensureEmbed: true,
            })
          : await (async () => {
              const localGpu = await getLocalGpu();
              const resWarm = await localGpu.indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles: 300 });
              if (resWarm?.ok && resWarm.cached && typeof localGpu.ensureEmbedModelWarm === 'function') {
                await localGpu.ensureEmbedModelWarm({ minFreeVramMb: 1500, isBackground: false });
              }
              return resWarm;
            })();
        return { text: JSON.stringify(wRes, null, 2), isError: !wRes.ok };
      }
      const localGpu = await getLocalGpu();
      const snap = await localGpu.getGpuStatusSnapshot();
      return { text: canonicalize(snap, 2), isError: false };
    }
    case 'lsp_diagnostics': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      const sec = validateLspTargetPathWithCheck(wsRoot, fileArg, 'lsp_diagnostics', checkSec);
      if (!sec.allow) return { text: sec.reason, isError: true };
      const ws = st.enabled ? activeEngine.getOrCreateWorkspace(wsRoot) : null;
      const relCand = path.isAbsolute(fileArg) ? path.relative(wsRoot, fileArg).replace(/\\/g, '/') : fileArg.replace(/\\/g, '/');
      const entry = ws
        ? (typeof activeEngine.resolveWorkspaceEntry === 'function'
            ? activeEngine.resolveWorkspaceEntry(ws, fileArg)
            : ws?.files?.get?.(relCand))
        : null;
      const ramBuf = entry?.buf;
      const activeLspBridge = await getActiveLspBridge();
      const res = await activeLspBridge.checkFileDiagnostics(
        wsRoot,
        fileArg,
        ramBuf ? ramBuf.toString('utf8') : undefined,
        {
          timeoutMs: safeArgs.timeoutMs || 350,
          waitFresh: true,
          serverCmdOverride: safeOpts.lspServerCmdOverride,
        }
      );
      if (!res.available) {
        return { text: `LSP unavailable for ${relCand} (language server not installed).`, isError: false };
      }
      return { text: canonicalize(res, 2), isError: false };
    }
    case 'lsp_references': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      if (!fileArg) return { text: 'LSP error: filePath is required.', isError: true };
      const sec = validateLspTargetPathWithCheck(wsRoot, fileArg, 'lsp_references', checkSec);
      if (!sec.allow) return { text: sec.reason, isError: true };
      const activeLspBridge = await getActiveLspBridge();
      const res = await activeLspBridge.queryReferencesAndHover(
        wsRoot,
        fileArg,
        safeArgs.line ?? (safeArgs.zeroIndexed ? 0 : 1),
        safeArgs.character ?? 0,
        {
          oneBased: safeArgs.zeroIndexed !== true,
          includeDeclaration: safeArgs.includeDeclaration !== false,
          timeoutMs: safeArgs.timeoutMs || 550,
          serverCmdOverride: safeOpts.lspServerCmdOverride,
        }
      );
      if (!res.available) {
        return { text: `LSP references unavailable for ${fileArg} (language server not installed).`, isError: false };
      }
      return { text: canonicalize(res, 2), isError: false };
    }
    case 'lsp_code_actions': {
      if (st.lspBridgeEnabled === false) return lspDisabledRes();
      const fileArg = String(safeArgs.filePath || '').trim();
      if (!fileArg) return { text: 'LSP error: filePath is required.', isError: true };
      const sec = validateLspTargetPathWithCheck(wsRoot, fileArg, 'lsp_code_actions', checkSec);
      if (!sec.allow) return { text: sec.reason, isError: true };
      const activeLspBridge = await getActiveLspBridge();
      const res = await activeLspBridge.requestFastCodeActions(wsRoot, fileArg, {
        apply: Boolean(safeArgs.apply),
        timeoutMs: safeArgs.timeoutMs || 550,
        serverCmdOverride: safeOpts.lspServerCmdOverride,
      });
      if (!res.available) {
        return { text: `LSP code actions unavailable for ${fileArg} (language server not installed).`, isError: false };
      }
      return { text: canonicalize(res, 2), isError: false };
    }
    case 'git_bisect_auto': {
      const stepTimeoutMs = safeArgs.timeoutMs || 20000;
      const overallTimeoutMs = safeArgs.overallTimeoutMs || Math.min(120_000, Math.max(15_000, stepTimeoutMs * 4));
      const payload = {
        workspaceRoot: wsRoot,
        goodRef: safeArgs.goodRef || '',
        badRef: safeArgs.badRef || 'HEAD',
        testCommand: safeArgs.testCommand || '',
        timeoutMs: stepTimeoutMs,
      };
      const runAsyncJob = typeof safeOpts.runAsyncJobFn === 'function'
        ? safeOpts.runAsyncJobFn
        : safeDeps.runMcpAsyncJobSubprocess;
      const res = typeof runAsyncJob === 'function'
        ? await runAsyncJob('git_bisect_auto', payload, overallTimeoutMs)
        : (await getRuntimeWiretapMod()).runAutomatedGitBisect(payload);
      return { text: canonicalize(res, 2), isError: !res.ok };
    }
    case 'mutation_guard_check': {
      const maxMutants = Math.max(1, Math.min(20, Math.floor(Number(safeArgs.maxMutants) || 4)));
      const stepTimeoutMs = Math.max(1000, Math.min(30_000, Number(safeArgs.timeoutMs) || 15_000));
      const explicitOverall = Number(safeArgs.overallTimeoutMs);
      const overallTimeoutMs = (Number.isFinite(explicitOverall) && explicitOverall > 0)
        ? Math.max(2000, Math.min(180_000, Math.round(explicitOverall)))
        : Math.min(120_000, Math.max(20_000, (maxMutants + 1) * stepTimeoutMs + 4000));
      const totalBudgetMs = Math.max(1500, overallTimeoutMs - 2500);
      const payload = {
        workspaceRoot: wsRoot,
        filePath: safeArgs.filePath || '',
        testFilePath: safeArgs.testFilePath || '',
        maxMutants,
        timeoutMs: stepTimeoutMs,
        totalBudgetMs,
      };
      const runAsyncJob = typeof safeOpts.runAsyncJobFn === 'function'
        ? safeOpts.runAsyncJobFn
        : safeDeps.runMcpAsyncJobSubprocess;
      const res = typeof runAsyncJob === 'function'
        ? await runAsyncJob('mutation_guard_check', payload, overallTimeoutMs)
        : (await getMutationGuardMod()).runSemanticMutationGuard(payload);
      return { text: canonicalize(res, 2), isError: !res.ok };
    }
    case 'ram_graph_query': {
      if (!st.enabled) return ramDisabledRes('ram_graph_query');
      registerWs(wsRoot);
      const isEphemeral = isEphemeralScratch(wsRoot) || isEphemeralTest(wsRoot);
      const res = activeEngine.queryKnowledgeGraph(wsRoot, {
        mode: safeArgs.mode || 'summary',
        from: safeArgs.from || '',
        to: safeArgs.to || '',
        target: safeArgs.target || '',
        maxDepth: safeArgs.maxDepth,
        direction: safeArgs.direction || 'both',
        maxClusters: safeArgs.maxClusters,
        maxGodNodes: safeArgs.maxGodNodes,
        startWatcher: !isEphemeral,
      });
      return { text: res.formatted, isError: !res.ok };
    }
    case 'ram_ccr_retrieve': {
      const hub = safeOpts.knowledgeHub || safeDeps.knowledgeHub;
      const res = hub.retrieveCcrBlob({
        hash: safeArgs.hash || '',
        query: safeArgs.query || '',
        startLine: safeArgs.startLine ?? 1,
        endLine: safeArgs.endLine ?? 0,
        maxChars: safeArgs.maxChars ?? 6000,
      });
      if (!res.ok) {
        return { text: `CCR retrieve failed (${res.error || 'unknown'}) for hash "${String(safeArgs.hash || '')}".`, isError: true };
      }
      const header = `[📦 CCR #${res.hash} | ${res.source}${res.commandHint ? ` | ${res.commandHint.slice(0, 60)}` : ''} | L${res.returnedStartLine}-${res.returnedEndLine}/${res.totalLines}${res.matchCount ? ` | matches:${res.matchCount}` : ''}${res.truncated ? ' | truncated' : ''}]`;
      return { text: res.text ? `${header}\n${res.text}` : `${header}\n(no matching lines)`, isError: false };
    }
    case 'ram_memory_recall': {
      const hub = safeOpts.knowledgeHub || safeDeps.knowledgeHub;
      const mode = String(safeArgs.mode || 'index').toLowerCase();
      if (mode === 'timeline') {
        const res = hub.getSessionEpisodeTimeline({
          workspaceRoot: wsRoot,
          anchorId: safeArgs.anchorId || (Array.isArray(safeArgs.ids) ? safeArgs.ids[0] : ''),
          before: safeArgs.before ?? 2,
          after: safeArgs.after ?? 2,
        });
        return { text: canonicalize(res, 2), isError: !res.ok };
      }
      if (mode === 'details') {
        const ids = Array.isArray(safeArgs.ids)
          ? safeArgs.ids
          : (safeArgs.anchorId ? [safeArgs.anchorId] : []);
        const res = hub.getSessionEpisodesByIds({ workspaceRoot: wsRoot, ids });
        return { text: canonicalize(res, 2), isError: !res.ok };
      }
      const res = hub.searchSessionEpisodes({
        workspaceRoot: wsRoot,
        query: safeArgs.query || '',
        kind: safeArgs.kind || '',
        limit: safeArgs.limit ?? 8,
      });
      return { text: canonicalize(res, 2), isError: !res.ok };
    }
    case 'ram_batch_query': {
      if (!st.enabled) return ramDisabledRes('ram_batch_query');
      registerWs(wsRoot);
      const res = runBatchQuery(activeEngine, wsRoot, safeArgs, {
        startWatcher: !safeOpts.engine,
      });
      return { text: res.text, isError: Boolean(res.isError || res.hasValidationError) };
    }
    default:
      return { text: `Unknown tool: ${name}`, isError: true };
  }
}
