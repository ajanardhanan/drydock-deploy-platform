import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildSnsMessageAttributes,
  generateSnsFilterPolicy,
  injectSandboxHeaders,
  matchesSnsFilterPolicy,
  parseSandboxId,
  resolveDynamoTarget,
  resolveRedisKey,
  resolveRelationalTarget,
  runWithSandboxContext,
  sandboxFetch,
  type SnsMessageAttributeValue,
} from '../packages/routing-sdk/src/index.ts';
import { DryDockEngine, type ServiceManifest } from '../packages/control-plane/src/index.ts';
import { createControlPlaneServer } from '../packages/control-plane/src/server.ts';
import { handleMcpRequest } from '../packages/mcp-server/src/server.ts';

const BANKING_FIXTURE_CATALOG: ServiceManifest[] = [
  {
    name: 'card-auth-api',
    repo: 'https://github.com/platform-org/card-auth-api',
    domain: 'Card Issuing',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'card-auth-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: ['accounts-core-api'],
    publishesTopics: ['platform-ledger-domain-events'],
    dataStores: [{ engine: 'redis', name: 'card-auth-cache' }],
  },
  {
    name: 'accounts-core-api',
    repo: 'https://github.com/platform-org/accounts-core-api',
    domain: 'Accounts & KYC',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'accounts-core-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: [],
    dataStores: [
      { engine: 'aurora-postgres', name: 'accounts_db', clusterId: 'platform-accounts-pg', migrationPath: 'migrations/' },
      { engine: 'redis', name: 'accounts-cache' },
    ],
    defaultInstanceClass: 'db.serverless',
  },
  {
    name: 'ledger-posting-worker',
    repo: 'https://github.com/platform-org/ledger-posting-worker',
    domain: 'Core Ledger',
    kind: 'sns-sqs-worker',
    runtime: 'eks',
    dependsOn: ['accounts-core-api'],
    subscribesTopic: 'platform-ledger-domain-events',
    baselineQueueName: 'ledger-posting-baseline-queue',
    publishesTopics: ['platform-comms-domain-events'],
    dataStores: [
      { engine: 'dynamodb', name: 'ledger_idempotency' },
      { engine: 'cockroachdb', name: 'double_entry_ledger', clusterId: 'platform-crdb-dev' },
    ],
  },
  {
    name: 'alerts-dispatcher-worker',
    repo: 'https://github.com/platform-org/alerts-dispatcher-worker',
    domain: 'Comms & Notifications',
    kind: 'sns-sqs-worker',
    runtime: 'dual',
    dependsOn: [],
    subscribesTopic: 'platform-comms-domain-events',
    baselineQueueName: 'alerts-dispatcher-baseline-queue',
    dataStores: [{ engine: 'dynamodb', name: 'alert_receipts' }],
  },
];

class LocalSnsTopicBus {
  private readonly subscriptions: Array<{
    name: string;
    filterPolicy: Record<string, unknown>;
    handler: (env: { body: any; messageAttributes: Record<string, SnsMessageAttributeValue> }) => Promise<void>;
  }> = [];

  public readonly deliveryLog: Array<{ subscription: string; eventType: string; sandboxId: string }> = [];

  subscribe(
    name: string,
    filterPolicy: Record<string, unknown>,
    handler: (env: { body: any; messageAttributes: Record<string, SnsMessageAttributeValue> }) => Promise<void>
  ) {
    this.subscriptions.push({ name, filterPolicy, handler });
  }

  async publish(body: Record<string, any>, messageAttributes: Record<string, SnsMessageAttributeValue>) {
    for (const sub of this.subscriptions) {
      if (matchesSnsFilterPolicy(sub.filterPolicy, messageAttributes)) {
        this.deliveryLog.push({
          subscription: sub.name,
          eventType: String(body.eventType),
          sandboxId: messageAttributes['sandbox_id']?.StringValue ?? 'baseline',
        });
        await sub.handler({ body, messageAttributes });
      }
    }
  }
}

async function startHttpService(
  handler: (req: { method: string; path: string; headers: Record<string, string | undefined>; body?: any }) => Promise<{
    statusCode: number;
    body: any;
  }>
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const headers: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(req.headers)) {
        headers[k] = Array.isArray(v) ? v.join(',') : v;
      }
      const result = await handler({
        method: req.method ?? 'GET',
        path: new URL(req.url ?? '/', 'http://127.0.0.1').pathname,
        headers,
        body: raw ? JSON.parse(raw) : undefined,
      });
      res.writeHead(result.statusCode, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(result.body));
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  return { server, url: `http://127.0.0.1:${addr.port}` };
}

describe('DryDock Self-Contained Platform E2E Suite', () => {
  const tempDir = mkdtempSync(join(tmpdir(), 'drydock-e2e-'));
  const servers: Server[] = [];

  after(() => {
    for (const s of servers) s.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it('1. Blocks unsafe banking PRs via shift-left guardrails (oversized RDS, PubliclyAccessible, excessive TTL)', () => {
    const engine = new DryDockEngine(join(tempDir, 'guardrails-state.json'));
    engine.registerServicesBulk(BANKING_FIXTURE_CATALOG);

    const blocked = engine.createOrUpdateSandbox({
      sandboxId: 'pr-unsafe',
      owner: 'dev@platform.dev',
      ttlMinutes: 999,
      overlays: [
        {
          serviceName: 'accounts-core-api',
          branch: 'feat/bad-tf',
          hasSchemaMigration: true,
          requestedDbInstanceClass: 'db.r6g.16xlarge',
          publiclyAccessible: true,
        },
      ],
    });

    assert.equal(blocked.ok, false);
    const ruleIds = blocked.guardrails.violations.map((v) => v.ruleId);
    assert.ok(ruleIds.includes('COST_MAX_RDS_INSTANCE'));
    assert.ok(ruleIds.includes('SECURITY_NO_PUBLIC_ACCESS'));
    assert.ok(ruleIds.includes('LIFECYCLE_TTL_CAP'));
  });

  it('2. Converges multi-repo PRs atomically with Istio YAML, SNS Filter Policies & 5-engine data plans', () => {
    const engine = new DryDockEngine(join(tempDir, 'multirepo-state.json'));
    engine.registerServicesBulk(BANKING_FIXTURE_CATALOG);

    const step1 = engine.createOrUpdateSandbox({
      groupTag: 'ledger-v2',
      team: 'Core Ledger Squad',
      owner: 'dev@platform.dev',
      overlays: [{ serviceName: 'accounts-core-api', branch: 'feat/accounts-v2', hasSchemaMigration: true }],
    });
    assert.equal(step1.ok, true);
    assert.equal(step1.sandbox!.sandboxId, 'grp-ledger-v2');

    const step2 = engine.createOrUpdateSandbox({
      groupTag: 'ledger-v2',
      team: 'Core Ledger Squad',
      owner: 'dev@platform.dev',
      overlays: [{ serviceName: 'ledger-posting-worker', branch: 'feat/posting-v2', hasSchemaMigration: true }],
    });
    assert.equal(step2.ok, true);
    assert.equal(step2.sandbox!.overlays.length, 2);
    assert.equal(step2.sandbox!.baselineServicesCount, 2);
    assert.match(step2.sandbox!.istioYaml, /sandbox-id=grp-ledger-v2/);
    assert.deepEqual(step2.sandbox!.snsFilters[0].ephemeralFilterPolicy, { sandbox_id: ['grp-ledger-v2'] });
    assert.deepEqual(step2.sandbox!.snsFilters[0].baselineFilterPolicy, { sandbox_id: [{ exists: false }] });
  });

  it('3. Proves sync W3C baggage + async SNS Filter Policy isolation with zero queue draining', async () => {
    const snsBus = new LocalSnsTopicBus();
    const accountHits: Array<{ version: string; sandboxId: string; redisKey: string; dbCluster: string }> = [];
    const alertsReceived: Array<{ sandboxId: string; amount: number }> = [];

    const baselineAccounts = await startHttpService(async (req) => {
      const sb = parseSandboxId(req.headers) ?? 'baseline';
      const rel = resolveRelationalTarget('aurora-postgres', 'platform-accounts-pg', 'accounts_db', { sandboxId: sb === 'baseline' ? undefined : sb });
      accountHits.push({ version: 'baseline', sandboxId: sb, redisKey: resolveRedisKey('acct:1', sb === 'baseline' ? undefined : sb), dbCluster: rel.clusterIdentifier });
      return { statusCode: 200, body: { version: 'baseline', approved: true } };
    });
    servers.push(baselineAccounts.server);

    const pr42Accounts = await startHttpService(async (req) => {
      const sb = parseSandboxId(req.headers) ?? 'baseline';
      const rel = resolveRelationalTarget('aurora-postgres', 'platform-accounts-pg', 'accounts_db', { sandboxId: sb, isolatedDatabases: ['accounts_db'] });
      accountHits.push({ version: 'ephemeral:pr-42', sandboxId: sb, redisKey: resolveRedisKey('acct:1', sb), dbCluster: rel.clusterIdentifier });
      return { statusCode: 200, body: { version: 'ephemeral:pr-42', approved: false } };
    });
    servers.push(pr42Accounts.server);

    const overlayMaps: Record<string, Record<string, string>> = {
      'pr-42': { 'accounts-core-api': pr42Accounts.url },
    };

    const baselineCardAuth = await startHttpService(async (req) => {
      const sandboxId = parseSandboxId(req.headers);
      const routingOverrides = sandboxId ? (overlayMaps[sandboxId] ?? {}) : {};
      return runWithSandboxContext({ sandboxId, routingOverrides }, async () => {
        const res = await sandboxFetch('accounts-core-api', '/accounts/1/hold', baselineAccounts.url, { method: 'POST' });
        const acctJson = await res.json();
        await snsBus.publish(
          { eventType: 'LedgerEntryRequested', amount: req.body.amount },
          buildSnsMessageAttributes({ event_type: { DataType: 'String', StringValue: 'LedgerEntryRequested' } })
        );
        return { statusCode: 200, body: { acctJson, sandboxId: sandboxId ?? 'baseline' } };
      });
    });
    servers.push(baselineCardAuth.server);

    snsBus.subscribe(
      'ledger-posting-baseline-queue',
      { ...generateSnsFilterPolicy(undefined), event_type: ['LedgerEntryRequested'] },
      async ({ body }) => {
        await snsBus.publish(
          { eventType: 'AlertDispatched', amount: body.amount },
          buildSnsMessageAttributes({ event_type: { DataType: 'String', StringValue: 'AlertDispatched' } })
        );
      }
    );

    snsBus.subscribe(
      'ledger-posting-pr-42-queue',
      { ...generateSnsFilterPolicy('pr-42'), event_type: ['LedgerEntryRequested'] },
      async ({ body, messageAttributes }) => {
        const sb = messageAttributes['sandbox_id']?.StringValue;
        const ddb = resolveDynamoTarget('ledger_idempotency', 'k1', { sandboxId: sb, isolatedTables: ['ledger_idempotency'] });
        assert.equal(ddb.tableName, 'pr_42_ledger_idempotency');
        await snsBus.publish(
          { eventType: 'AlertDispatched', amount: body.amount * 2 },
          buildSnsMessageAttributes({ event_type: { DataType: 'String', StringValue: 'AlertDispatched' } }, sb)
        );
      }
    );

    snsBus.subscribe('alerts-dispatcher-baseline-queue', { event_type: ['AlertDispatched'] }, async ({ body, messageAttributes }) => {
      alertsReceived.push({ sandboxId: messageAttributes['sandbox_id']?.StringValue ?? 'baseline', amount: body.amount });
    });

    // Untagged baseline traffic
    await fetch(`${baselineCardAuth.url}/authorize`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ amount: 100 }),
    });

    // Tagged PR-42 traffic
    await fetch(`${baselineCardAuth.url}/authorize`, {
      method: 'POST',
      headers: injectSandboxHeaders({ 'Content-Type': 'application/json' }, { sandboxId: 'pr-42' }),
      body: JSON.stringify({ amount: 100 }),
    });

    assert.equal(snsBus.deliveryLog.filter((d) => d.subscription === 'ledger-posting-baseline-queue').length, 1);
    assert.equal(snsBus.deliveryLog.filter((d) => d.subscription === 'ledger-posting-pr-42-queue').length, 1);
    assert.equal(accountHits.find((h) => h.version === 'baseline')?.dbCluster, 'platform-accounts-pg');
    assert.equal(accountHits.find((h) => h.version === 'ephemeral:pr-42')?.dbCluster, 'platform-accounts-pg-pr-42');
    assert.equal(alertsReceived.length, 2);
    assert.equal(alertsReceived.find((a) => a.sandboxId === 'baseline')?.amount, 100);
    assert.equal(alertsReceived.find((a) => a.sandboxId === 'pr-42')?.amount, 200);
  });

  it('4. Serves Control Plane REST API (dynamic service registration + guardrails feed), Dashboard HTML, TTL Reaper & MCP', async () => {
    const engine = new DryDockEngine(join(tempDir, 'api-state.json'));
    const cpServer = createControlPlaneServer(engine);
    await new Promise<void>((resolve) => cpServer.listen(0, '127.0.0.1', resolve));
    servers.push(cpServer);
    const port = (cpServer.address() as { port: number }).port;
    const baseUrl = `http://127.0.0.1:${port}`;

    // Register services dynamically via POST /api/v1/services
    const regRes = await fetch(`${baseUrl}/api/v1/services`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ services: BANKING_FIXTURE_CATALOG }),
    });
    assert.equal(regRes.status, 201);

    const dashRes = await fetch(`${baseUrl}/`);
    assert.equal(dashRes.status, 200);
    assert.match(await dashRes.text(), /DryDock/);

    // Trigger guardrail block and verify /api/v1/guardrails/blocks records it
    const badRes = await fetch(`${baseUrl}/api/v1/sandboxes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sandboxId: 'pr-blocked',
        owner: 'dev@platform.dev',
        overlays: [{ serviceName: 'accounts-core-api', branch: 'feat/bad', requestedDbInstanceClass: 'db.r6g.16xlarge' }],
      }),
    });
    assert.equal(badRes.status, 422);
    const blocksJson = await (await fetch(`${baseUrl}/api/v1/guardrails/blocks`)).json();
    assert.equal(blocksJson.blocks.length, 1);

    // Valid sandbox + TTL sweep
    const okRes = await fetch(`${baseUrl}/api/v1/sandboxes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        sandboxId: 'pr-77',
        team: 'Core Ledger Squad',
        owner: 'dev@platform.dev',
        ttlMinutes: 60,
        overlays: [{ serviceName: 'ledger-posting-worker', branch: 'feat/pr-77' }],
      }),
    });
    assert.equal(okRes.status, 201);
    assert.deepEqual(engine.sweepExpiredSandboxes(Date.now() + 120 * 60_000), ['pr-77']);

    // MCP JSON-RPC 2.0
    const initRes = handleMcpRequest({ id: 1, method: 'initialize' }) as any;
    assert.equal(initRes.result.serverInfo.name, 'drydock-mcp');
    const toolsRes = handleMcpRequest({ id: 2, method: 'tools/list' }) as any;
    assert.ok(toolsRes.result.tools.some((t: any) => t.name === 'create_sandbox'));
  });
});
