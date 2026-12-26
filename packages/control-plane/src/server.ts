import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DryDockEngine } from './engine.ts';
import { loadCatalogFromFile } from '../../cli/src/catalog-loader.ts';
import { buildEnterprise500Catalog } from '../../cli/src/enterprise-500-catalog.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DASHBOARD_PATH = resolve(__dirname, '../../dashboard/index.html');

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((res, rej) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => res(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rej);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.writeHead(status, {
    'Content-Type': 'application/json',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type',
  });
  res.end(JSON.stringify(body, null, 2));
}

export function createControlPlaneServer(engine?: DryDockEngine) {
  const ctrl = engine ?? new DryDockEngine();
  if (process.env.DRYDOCK_CATALOG_PATH) {
    ctrl.registerServicesBulk(loadCatalogFromFile(process.env.DRYDOCK_CATALOG_PATH));
  } else if (process.env.DRYDOCK_CATALOG === 'enterprise500') {
    if (ctrl.listServices().length < 500) {
      ctrl.registerServicesBulk(buildEnterprise500Catalog());
    }
  }

  const guardrailBlocks: Array<{
    sandboxId: string;
    team: string;
    owner: string;
    blockedAt: string;
    overlays: string[];
    violations: Array<{ ruleId: string; severity: string; serviceName?: string; message: string; remediation: string }>;
  }> = [];

  return createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type',
      });
      res.end();
      return;
    }

    try {
      // Serve Interactive Web Dashboard UI
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        const html = readFileSync(DASHBOARD_PATH, 'utf8');
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
        return;
      }

      if (req.method === 'GET' && path === '/api/v1/health') {
        return sendJson(res, 200, { status: 'ok', product: 'DryDock Control Plane' });
      }

      if (req.method === 'GET' && path === '/api/v1/services') {
        return sendJson(res, 200, { services: ctrl.listServices() });
      }

      if (req.method === 'POST' && path === '/api/v1/services') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const list = Array.isArray(body) ? body : Array.isArray(body.services) ? body.services : [body];
        ctrl.registerServicesBulk(list);
        return sendJson(res, 201, { registered: list.length, totalServices: ctrl.listServices().length });
      }

      if (req.method === 'GET' && path === '/api/v1/sandboxes') {
        const includeDestroyed = url.searchParams.get('includeDestroyed') === 'true';
        const list = ctrl.listSandboxes(includeDestroyed);
        return sendJson(res, 200, {
          sandboxes: list,
          activeCount: list.filter((s) => s.status === 'ACTIVE').length,
          destroyedCount: list.filter((s) => s.status !== 'ACTIVE').length,
        });
      }

      if (req.method === 'GET' && path === '/api/v1/guardrails/blocks') {
        return sendJson(res, 200, { blocks: guardrailBlocks });
      }

      if (req.method === 'POST' && path === '/api/v1/sandboxes') {
        const body = JSON.parse((await readBody(req)) || '{}');
        const result = ctrl.createOrUpdateSandbox(body);
        if (!result.ok) {
          guardrailBlocks.unshift({
            sandboxId: String(body.sandboxId ?? body.groupTag ?? 'unnamed-pr'),
            team: String(body.team ?? 'Platform'),
            owner: String(body.owner ?? 'unknown'),
            blockedAt: new Date().toISOString(),
            overlays: Array.isArray(body.overlays) ? body.overlays.map((o: any) => String(o.serviceName)) : [],
            violations: result.guardrails.violations,
          });
          if (guardrailBlocks.length > 50) guardrailBlocks.length = 50;
        }
        return sendJson(res, result.ok ? 201 : 422, result);
      }

      const sbMatch = path.match(/^\/api\/v1\/sandboxes\/([^/]+)$/);
      if (sbMatch) {
        const id = decodeURIComponent(sbMatch[1]);
        if (req.method === 'GET') {
          const sb = ctrl.getSandbox(id);
          if (!sb) return sendJson(res, 404, { error: 'Sandbox not found' });
          return sendJson(res, 200, { sandbox: sb, topology: ctrl.getTopology(id) });
        }
        if (req.method === 'DELETE') {
          const destroyed = ctrl.destroySandbox(id);
          return sendJson(res, 200, { sandbox: destroyed });
        }
      }

      const verifyMatch = path.match(/^\/api\/v1\/sandboxes\/([^/]+)\/verify$/);
      if (verifyMatch && req.method === 'POST') {
        const id = decodeURIComponent(verifyMatch[1]);
        const sb = ctrl.getSandbox(id);
        if (!sb) return sendJson(res, 404, { error: `Sandbox "${id}" not found` });
        const body = JSON.parse((await readBody(req)) || '{}');

        const httpOverlays = sb.overlays.filter((o) => ctrl.getService(o.serviceName)?.kind === 'http-api');
        const workerOverlays = sb.overlays.filter((o) => ctrl.getService(o.serviceName)?.kind === 'sns-sqs-worker');

        const checks: Array<{ name: string; passed: boolean; detail: string }> = [
          {
            name: 'Sandbox Active & Guardrails Compliant',
            passed: sb.status === 'ACTIVE' && sb.guardrails.passed,
            detail: `status=${sb.status}, cost=$${sb.guardrails.estimatedHourlyCostUsd.toFixed(3)}/hr, violations=${sb.guardrails.violations.filter((v) => v.severity === 'ERROR').length}`,
          },
          {
            name: 'Sync HTTP W3C Baggage Isolation',
            passed: httpOverlays.every((o) => Boolean(sb.routingTable[o.serviceName])) && (httpOverlays.length === 0 || sb.istioYaml.includes(`sandbox-id=${sb.sandboxId}`)),
            detail: httpOverlays.length
              ? `Verified baggage: ${sb.baggageHeader} -> Istio VirtualService routes for ${httpOverlays.map((o) => o.serviceName).join(', ')}`
              : 'No HTTP API overlays in this sandbox (worker-only)',
          },
          {
            name: 'Async SNS -> SQS Zero-Draining Filter Policies',
            passed: workerOverlays.every((w) =>
              sb.snsFilters.some(
                (f) =>
                  f.workerService === w.serviceName &&
                  JSON.stringify(f.ephemeralFilterPolicy).includes(sb.sandboxId) &&
                  JSON.stringify(f.baselineFilterPolicy).includes('"exists":false')
              )
            ),
            detail: workerOverlays.length
              ? `Verified ${sb.snsFilters.length} SNS Subscription Filter Policy pair(s): ephemeral=["${sb.sandboxId}"] vs baseline={"exists":false}`
              : 'No async SQS worker overlays in this sandbox',
          },
          {
            name: 'Tiered Data Store Isolation Plan',
            passed: sb.dataIsolationPlan.length > 0,
            detail: `Verified ${sb.dataIsolationPlan.length} isolated data target(s): ${sb.dataIsolationPlan.map((d) => `${d.engine}:${d.targetIdentifier}`).slice(0, 4).join(', ')}`,
          },
        ];

        const passed = checks.every((c) => c.passed);
        const verification = {
          passed,
          summary: `${checks.filter((c) => c.passed).length}/${checks.length} DryDock isolation checks PASSED for ${sb.sandboxId}`,
          executedAt: new Date().toISOString(),
          checks,
          testArtifacts: body.testArtifacts ?? sb.lastVerification?.testArtifacts,
        };
        const updated = ctrl.recordVerification(id, verification);
        return sendJson(res, 200, { ok: passed, sandbox: updated, verification });
      }

      const extendMatch = path.match(/^\/api\/v1\/sandboxes\/([^/]+)\/extend$/);
      if (extendMatch && req.method === 'POST') {
        const id = decodeURIComponent(extendMatch[1]);
        const body = JSON.parse((await readBody(req)) || '{}');
        const updated = ctrl.extendSandbox(id, Number(body.addMinutes ?? 60));
        return sendJson(res, 200, { sandbox: updated });
      }

      if (req.method === 'POST' && path === '/api/v1/sweep') {
        return sendJson(res, 200, { reaped: ctrl.sweepExpiredSandboxes() });
      }

      return sendJson(res, 404, { error: `Route not found: ${req.method} ${path}` });
    } catch (err) {
      return sendJson(res, 500, { error: String(err instanceof Error ? err.message : err) });
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const port = Number(process.env.PORT ?? process.env.DRYDOCK_PORT ?? 7070);
  const server = createControlPlaneServer();
  server.listen(port, '0.0.0.0', () => {
    console.log(`DryDock Control Plane & Dashboard running at http://0.0.0.0:${port}`);
  });
}
