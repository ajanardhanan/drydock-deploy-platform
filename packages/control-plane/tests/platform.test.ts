import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  buildSnsMessageAttributes,
  generateSnsFilterPolicy,
  matchesSnsFilterPolicy,
  parseSandboxId,
  resolveDynamoTarget,
  resolveRedisKey,
  resolveRelationalTarget,
} from '../../routing-sdk/src/index.ts';
import { DryDockEngine, type ServiceManifest } from '../src/index.ts';
import { handleMcpRequest } from '../../mcp-server/src/server.ts';

const TEST_FIXTURE_CATALOG: ServiceManifest[] = [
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

describe('DryDock Standalone Platform Suite', () => {
  const dir = mkdtempSync(join(tmpdir(), 'drydock-unit-'));
  after(() => rmSync(dir, { recursive: true, force: true }));

  it('parses W3C baggage headers and enforces SNS filter policy isolation', () => {
    const sb = parseSandboxId({ baggage: 'tenant=enterprise, sandbox-id=pr-42' });
    assert.equal(sb, 'pr-42');

    const ephPolicy = generateSnsFilterPolicy('pr-42');
    const basePolicy = generateSnsFilterPolicy(undefined);
    const ephAttrs = buildSnsMessageAttributes({}, 'pr-42');
    const baseAttrs = buildSnsMessageAttributes({});

    assert.equal(matchesSnsFilterPolicy(ephPolicy, ephAttrs), true);
    assert.equal(matchesSnsFilterPolicy(basePolicy, ephAttrs), false);
    assert.equal(matchesSnsFilterPolicy(basePolicy, baseAttrs), true);
    assert.equal(matchesSnsFilterPolicy(ephPolicy, baseAttrs), false);
  });

  it('resolves Tier 1 & Tier 2 targets across Redis, DynamoDB, Aurora, and CockroachDB', () => {
    assert.equal(resolveRedisKey('account:42', 'pr-42'), 'pr-42:account:42');
    assert.equal(
      resolveDynamoTarget('ledger_entries', 'tx1', { sandboxId: 'pr-42', isolatedTables: ['ledger_entries'] }).tableName,
      'pr_42_ledger_entries'
    );
    assert.equal(
      resolveRelationalTarget('aurora-postgres', 'pg-base', 'accounts', { sandboxId: 'pr-42', isolatedDatabases: ['accounts'] }).clusterIdentifier,
      'pg-base-pr-42'
    );
    assert.equal(
      resolveRelationalTarget('cockroachdb', 'crdb-dev', 'ledger', { sandboxId: 'pr-42', isolatedDatabases: ['ledger'] }).databaseName,
      'ledger_pr_42'
    );
  });

  it('enforces banking guardrails, generates Istio YAML, sweeps expired TTLs, and responds to MCP JSON-RPC', () => {
    const engine = new DryDockEngine(join(dir, 'state.json'));
    engine.registerServicesBulk(TEST_FIXTURE_CATALOG);

    const blocked = engine.createOrUpdateSandbox({
      sandboxId: 'bad-pr',
      team: 'Accounts Squad',
      owner: 'dev@platform.dev',
      overlays: [{ serviceName: 'accounts-core-api', branch: 'feat/x', requestedDbInstanceClass: 'db.r6g.16xlarge' }],
    });
    assert.equal(blocked.ok, false);

    const ok = engine.createOrUpdateSandbox({
      sandboxId: 'pr-101',
      team: 'Core Ledger Squad',
      owner: 'dev@platform.dev',
      ttlMinutes: 60,
      overlays: [
        { serviceName: 'accounts-core-api', branch: 'feat/ok', hasSchemaMigration: true },
        { serviceName: 'ledger-posting-worker', branch: 'feat/ok' },
      ],
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.sandbox!.team, 'Core Ledger Squad');
    assert.match(ok.sandbox!.istioYaml, /sandbox-id=pr-101/);
    assert.deepEqual(engine.sweepExpiredSandboxes(Date.now() + 90 * 60_000), ['pr-101']);

    const mcp = handleMcpRequest({ id: 1, method: 'tools/list' }) as any;
    assert.ok(mcp.result.tools.length >= 5);
  });
});
