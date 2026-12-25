#!/usr/bin/env node
/**
 * DryDock In-House MCP Server (Model Context Protocol over stdio JSON-RPC 2.0)
 *
 * Lets AI coding agents (Claude Code, Codex, Kiro, Antigravity) autonomously:
 *   1. Spin up minimal-diff ephemeral sandboxes with banking guardrails enforced
 *   2. Inspect baseline vs. ephemeral topology & generated Istio/SNS filter configs
 *   3. Send tagged HTTP requests (`baggage: sandbox-id=<id>`) to verify PR behavior
 *   4. Tear down sandboxes cleanly after verification
 *
 * Runs 100% inside your own perimeter with zero external SaaS data egress.
 */
import { createInterface } from 'node:readline';
import { DryDockEngine } from '../../control-plane/src/index.ts';
import { loadCatalogFromFile } from '../../cli/src/catalog-loader.ts';

const engine = new DryDockEngine();
if (process.env.DRYDOCK_CATALOG_PATH) {
  engine.registerServicesBulk(loadCatalogFromFile(process.env.DRYDOCK_CATALOG_PATH));
}

const TOOLS = [
  {
    name: 'list_services',
    description: 'List all services registered in the DryDock catalog (sync HTTP APIs, SNS/SQS workers, and data stores).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'create_sandbox',
    description: 'Create or update a minimal-diff ephemeral sandbox for 1+ modified services. Automatically runs banking guardrails, Istio VirtualService generation, SNS filter policies, and tiered DB planning.',
    inputSchema: {
      type: 'object',
      required: ['owner', 'overlays'],
      properties: {
        sandboxId: { type: 'string', description: 'Optional sandbox ID (e.g. pr-42)' },
        groupTag: { type: 'string', description: 'Optional multi-repo feature tag to group related PRs into one sandbox' },
        owner: { type: 'string', description: 'Accountable engineer email or GitHub handle' },
        ttlMinutes: { type: 'number', description: 'Time-to-live in minutes (max 480, default 120)' },
        overlays: {
          type: 'array',
          items: {
            type: 'object',
            required: ['serviceName', 'branch'],
            properties: {
              serviceName: { type: 'string' },
              branch: { type: 'string' },
              hasSchemaMigration: { type: 'boolean' },
              requestedDbInstanceClass: { type: 'string' },
              publiclyAccessible: { type: 'boolean' },
            },
          },
        },
      },
    },
  },
  {
    name: 'list_sandboxes',
    description: 'List all active ephemeral sandboxes, their overlaid services, TTL expiration, and estimated hourly AWS cost.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'get_sandbox_topology',
    description: 'Get the routing topology graph showing which services are ephemeral vs. untouched stable baseline, plus SNS Subscription Filter Policies and Istio YAML.',
    inputSchema: {
      type: 'object',
      required: ['sandboxId'],
      properties: {
        sandboxId: { type: 'string' },
      },
    },
  },
  {
    name: 'destroy_sandbox',
    description: 'Destroy an ephemeral sandbox and release its overlay pods, temporary SQS queues, and Tier-2 DB clones.',
    inputSchema: {
      type: 'object',
      required: ['sandboxId'],
      properties: {
        sandboxId: { type: 'string' },
      },
    },
  },
];

export function handleMcpRequest(msg: { id?: unknown; method: string; params?: Record<string, any> }) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return {
      jsonrpc: '2.0',
      id,
      result: {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'drydock-mcp', version: '1.0.0' },
      },
    };
  }

  if (method === 'tools/list') {
    return { jsonrpc: '2.0', id, result: { tools: TOOLS } };
  }

  if (method === 'tools/call') {
    const toolName = params?.name as string;
    const args = (params?.arguments ?? {}) as Record<string, any>;

    try {
      let payload: unknown;
      switch (toolName) {
        case 'list_services':
          payload = engine.listServices();
          break;
        case 'create_sandbox':
          payload = engine.createOrUpdateSandbox(args as any);
          break;
        case 'list_sandboxes':
          payload = engine.listSandboxes();
          break;
        case 'get_sandbox_topology': {
          const sb = engine.getSandbox(args.sandboxId);
          if (!sb) throw new Error(`Sandbox "${args.sandboxId}" not found.`);
          payload = {
            topology: engine.getTopology(args.sandboxId),
            snsFilters: sb.snsFilters,
            dataIsolationPlan: sb.dataIsolationPlan,
            istioYaml: sb.istioYaml,
          };
          break;
        }
        case 'destroy_sandbox':
          payload = engine.destroySandbox(args.sandboxId);
          break;
        default:
          throw new Error(`Unknown tool: ${toolName}`);
      }

      return {
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: JSON.stringify(payload, null, 2) }],
        },
      };
    } catch (err) {
      return {
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: String(err instanceof Error ? err.message : err) }],
        },
      };
    }
  }

  return {
    jsonrpc: '2.0',
    id,
    error: { code: -32601, message: `Method not found: ${method}` },
  };
}

// Run stdio loop only when executed directly as an MCP server
if (import.meta.url === `file:///${process.argv[1]?.replace(/\\/g, '/')}`) {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    try {
      const req = JSON.parse(line);
      if (req.id === undefined) return; // JSON-RPC notification
      const res = handleMcpRequest(req);
      process.stdout.write(JSON.stringify(res) + '\n');
    } catch (e) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${String(e)}` },
        }) + '\n'
      );
    }
  });
}
