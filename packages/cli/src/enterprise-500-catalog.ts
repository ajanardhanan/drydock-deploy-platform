import type { ServiceManifest } from '../../control-plane/src/index.ts';
import type { DataEngine } from '../../routing-sdk/src/index.ts';

interface DomainBlueprint {
  domain: string;
  count: number;
  prefixes: string[];
  engines: DataEngine[];
  topic: string;
  clusterId: string;
  coreDeps: string[];
}

const GITHUB_ORG = process.env.DRYDOCK_GITHUB_ORG ?? 'platform-org';

const BANKING_DOMAINS: DomainBlueprint[] = [
  {
    domain: 'Card Issuing',
    count: 65,
    prefixes: ['card-auth', 'card-lifecycle', 'pin-vault', 'tokenization', 'embossing', 'card-controls', 'virtual-card', 'bin-routing'],
    engines: ['aurora-postgres', 'redis', 'dynamodb'],
    topic: 'platform-cards-domain-events',
    clusterId: 'platform-cards-aurora-pg',
    coreDeps: ['accounts-core-api', 'ledger-posting-worker'],
  },
  {
    domain: 'Core Ledger',
    count: 60,
    prefixes: ['ledger-posting', 'journal-entry', 'balance-engine', 'accrual', 'statement-gen', 'gl-export', 'reconciliation', 'hold-manager'],
    engines: ['cockroachdb', 'aurora-postgres', 'dynamodb'],
    topic: 'platform-ledger-domain-events',
    clusterId: 'platform-ledger-crdb-prod',
    coreDeps: ['accounts-core-api', 'alerts-dispatcher-worker'],
  },
  {
    domain: 'Payments & PIX',
    count: 68,
    prefixes: ['pix-gateway', 'pix-dict', 'ach-clearing', 'wire-transfer', 'fednow-router', 'p2p-transfer', 'iso20022-adapter', 'payment-orchestrator'],
    engines: ['aurora-mysql', 'cockroachdb', 'redis'],
    topic: 'platform-payments-domain-events',
    clusterId: 'platform-payments-aurora-mysql',
    coreDeps: ['ledger-posting-worker', 'fraud-scoring-api'],
  },
  {
    domain: 'Accounts & KYC',
    count: 52,
    prefixes: ['account-core', 'kyc-verifier', 'aml-screening', 'customer-profile', 'limits-engine', 'onboarding-flow', 'document-vault'],
    engines: ['aurora-postgres', 'redis', 'dynamodb'],
    topic: 'platform-accounts-domain-events',
    clusterId: 'platform-accounts-aurora-pg',
    coreDeps: ['alerts-dispatcher-worker'],
  },
  {
    domain: 'Fraud & Risk',
    count: 48,
    prefixes: ['fraud-scoring', 'velocity-rules', 'device-fingerprint', 'sanctions-watch', 'case-manager', 'ml-feature-store', 'anomaly-detector'],
    engines: ['dynamodb', 'redis', 'aurora-postgres'],
    topic: 'platform-risk-domain-events',
    clusterId: 'platform-risk-aurora-pg',
    coreDeps: ['accounts-core-api', 'alerts-dispatcher-worker'],
  },
  {
    domain: 'Lending & Credit',
    count: 46,
    prefixes: ['credit-underwriting', 'credit-origination', 'installment-calc', 'delinquency', 'collections-engine', 'interest-accrual', 'bureau-connector'],
    engines: ['aurora-postgres', 'dynamodb', 'cockroachdb'],
    topic: 'platform-lending-domain-events',
    clusterId: 'platform-lending-aurora-pg',
    coreDeps: ['accounts-core-api', 'ledger-posting-worker'],
  },
  {
    domain: 'Disputes & Chargebacks',
    count: 42,
    prefixes: ['dispute-intake', 'visa-resolve', 'mc-mastercom', 'evidence-pack', 'provisional-credit', 'arbitration-worker'],
    engines: ['aurora-mysql', 'dynamodb'],
    topic: 'platform-disputes-domain-events',
    clusterId: 'platform-disputes-aurora-mysql',
    coreDeps: ['ledger-posting-worker', 'alerts-dispatcher-worker'],
  },
  {
    domain: 'Treasury & Settlement',
    count: 44,
    prefixes: ['settlement-batch', 'clearing-house', 'fx-quoting', 'nostro-reconcile', 'interchange-calc', 'liquidity-monitor'],
    engines: ['cockroachdb', 'aurora-mysql', 'redis'],
    topic: 'platform-treasury-domain-events',
    clusterId: 'platform-treasury-crdb',
    coreDeps: ['ledger-posting-worker'],
  },
  {
    domain: 'Comms & Notifications',
    count: 37,
    prefixes: ['push-dispatcher', 'sms-gateway', 'email-renderer', 'webhook-delivery', 'preference-center', 'audit-notifier'],
    engines: ['dynamodb', 'redis'],
    topic: 'platform-comms-domain-events',
    clusterId: 'platform-comms-ddb',
    coreDeps: ['alerts-dispatcher-worker'],
  },
  {
    domain: 'Partner & Catalog',
    count: 38,
    prefixes: ['partner-gateway', 'product-catalog', 'fee-schedule', 'pricing-matrix', 'marketplace-sync', 'oauth-broker'],
    engines: ['aurora-postgres', 'redis', 'dynamodb'],
    topic: 'platform-partner-domain-events',
    clusterId: 'platform-partner-aurora-pg',
    coreDeps: ['accounts-core-api'],
  },
];

const CORE_BANKING_ANCHORS: ServiceManifest[] = [
  {
    name: 'accounts-core-api',
    repo: `https://github.com/${GITHUB_ORG}/platform-accounts-core-api`,
    domain: 'Accounts & KYC',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'accounts-core-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: [],
    publishesTopics: ['platform-accounts-domain-events'],
    dataStores: [
      { engine: 'aurora-postgres', name: 'accounts_db', clusterId: 'platform-accounts-aurora-pg', migrationPath: 'migrations/' },
      { engine: 'redis', name: 'accounts-hot-cache' },
    ],
    defaultInstanceClass: 'db.serverless',
  },
  {
    name: 'card-auth-api',
    repo: `https://github.com/${GITHUB_ORG}/platform-card-auth-api`,
    domain: 'Card Issuing',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'card-auth-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: ['fraud-scoring-api', 'accounts-core-api'],
    publishesTopics: ['platform-cards-domain-events'],
    dataStores: [
      { engine: 'aurora-postgres', name: 'card_authorizations', clusterId: 'platform-cards-aurora-pg', migrationPath: 'migrations/' },
      { engine: 'redis', name: 'card-auth-hot-cache' },
    ],
    defaultInstanceClass: 'db.serverless',
  },
  {
    name: 'ledger-posting-worker',
    repo: `https://github.com/${GITHUB_ORG}/platform-ledger-posting-worker`,
    domain: 'Core Ledger',
    kind: 'sns-sqs-worker',
    runtime: 'eks',
    dependsOn: ['accounts-core-api'],
    subscribesTopic: 'platform-ledger-domain-events',
    baselineQueueName: 'ledger-posting-baseline-queue',
    publishesTopics: ['platform-comms-domain-events'],
    dataStores: [
      { engine: 'cockroachdb', name: 'double_entry_ledger', clusterId: 'platform-ledger-crdb-prod' },
      { engine: 'dynamodb', name: 'ledger_idempotency_keys' },
    ],
  },
  {
    name: 'pix-gateway-api',
    repo: `https://github.com/${GITHUB_ORG}/platform-pix-gateway-api`,
    domain: 'Payments & PIX',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'pix-gateway-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: ['fraud-scoring-api', 'ledger-posting-worker'],
    publishesTopics: ['platform-payments-domain-events'],
    dataStores: [
      { engine: 'aurora-mysql', name: 'pix_transactions', clusterId: 'platform-payments-aurora-mysql', migrationPath: 'migrations/' },
      { engine: 'redis', name: 'pix-dict-cache' },
    ],
    defaultInstanceClass: 'db.serverless',
  },
  {
    name: 'fraud-scoring-api',
    repo: `https://github.com/${GITHUB_ORG}/platform-fraud-scoring-api`,
    domain: 'Fraud & Risk',
    kind: 'http-api',
    runtime: 'eks',
    k8sServiceHost: 'fraud-scoring-api.baseline.svc.cluster.local',
    port: 8080,
    dependsOn: ['accounts-core-api'],
    publishesTopics: ['platform-risk-domain-events'],
    dataStores: [
      { engine: 'dynamodb', name: 'risk_signals' },
      { engine: 'redis', name: 'velocity-counters' },
    ],
  },
  {
    name: 'dispute-intake-worker',
    repo: `https://github.com/${GITHUB_ORG}/platform-dispute-intake-worker`,
    domain: 'Disputes & Chargebacks',
    kind: 'sns-sqs-worker',
    runtime: 'dual',
    dependsOn: ['card-auth-api', 'ledger-posting-worker'],
    subscribesTopic: 'platform-disputes-domain-events',
    baselineQueueName: 'dispute-intake-baseline-queue',
    publishesTopics: ['platform-comms-domain-events'],
    dataStores: [
      { engine: 'aurora-mysql', name: 'dispute_cases', clusterId: 'platform-disputes-aurora-mysql', migrationPath: 'migrations/' },
      { engine: 'dynamodb', name: 'evidence_blobs' },
    ],
    defaultInstanceClass: 'db.t4g.medium',
  },
  {
    name: 'alerts-dispatcher-worker',
    repo: `https://github.com/${GITHUB_ORG}/platform-alerts-dispatcher-worker`,
    domain: 'Comms & Notifications',
    kind: 'sns-sqs-worker',
    runtime: 'dual',
    dependsOn: [],
    subscribesTopic: 'platform-comms-domain-events',
    baselineQueueName: 'alerts-dispatcher-baseline-queue',
    dataStores: [{ engine: 'dynamodb', name: 'alert_delivery_receipts' }],
  },
];

/**
 * Generates an optional 500-component synthetic enterprise banking topology for
 * scale testing, load benchmarking, and UI walkthroughs (DRYDOCK_CATALOG=enterprise500).
 * For production use, supply your real service catalog via DRYDOCK_CATALOG_PATH or POST /api/v1/services.
 */
export function buildEnterprise500Catalog(): ServiceManifest[] {
  const services: ServiceManifest[] = [...CORE_BANKING_ANCHORS];
  const usedNames = new Set(services.map((s) => s.name));
  const countsByDomain = new Map<string, number>();
  for (const s of services) {
    countsByDomain.set(s.domain, (countsByDomain.get(s.domain) ?? 0) + 1);
  }

  let portCursor = 4200;
  for (const bp of BANKING_DOMAINS) {
    const existing = countsByDomain.get(bp.domain) ?? 0;
    const toGenerate = Math.max(0, bp.count - existing);
    for (let i = 0; i < toGenerate; i++) {
      const prefix = bp.prefixes[i % bp.prefixes.length];
      const tierNum = Math.floor(i / bp.prefixes.length) + 1;
      const isWorker = i % 3 === 1;
      const suffix = isWorker ? 'worker' : 'api';
      let name = tierNum === 1 ? `${prefix}-${suffix}` : `${prefix}-v${tierNum}-${suffix}`;
      while (usedNames.has(name)) {
        name = `${name}-s${i}`;
      }
      usedNames.add(name);

      const primaryEngine = bp.engines[i % bp.engines.length];
      const secondaryEngine = bp.engines[(i + 1) % bp.engines.length];
      const dataStores = [
        {
          engine: primaryEngine,
          name: `${name.replace(/-/g, '_')}_db`,
          clusterId: primaryEngine.startsWith('aurora') || primaryEngine === 'cockroachdb' ? bp.clusterId : undefined,
          migrationPath: primaryEngine.startsWith('aurora') ? 'migrations/' : undefined,
        },
      ];
      if (secondaryEngine !== primaryEngine && i % 2 === 0) {
        dataStores.push({
          engine: secondaryEngine,
          name: `${name.replace(/-/g, '_')}_${secondaryEngine === 'redis' ? 'cache' : 'store'}`,
          clusterId: secondaryEngine.startsWith('aurora') || secondaryEngine === 'cockroachdb' ? bp.clusterId : undefined,
        });
      }

      const dep = bp.coreDeps[i % bp.coreDeps.length];
      services.push({
        name,
        repo: `https://github.com/${GITHUB_ORG}/platform-${name}`,
        domain: bp.domain,
        kind: isWorker ? 'sns-sqs-worker' : 'http-api',
        runtime: i % 5 === 0 ? 'serverless' : 'eks',
        k8sServiceHost: isWorker ? undefined : `${name}.baseline.svc.cluster.local`,
        port: isWorker ? undefined : portCursor++,
        dependsOn: dep && dep !== name ? [dep] : [],
        subscribesTopic: isWorker ? bp.topic : undefined,
        baselineQueueName: isWorker ? `${name}-baseline-queue` : undefined,
        publishesTopics: i % 4 === 0 ? [bp.topic] : undefined,
        dataStores,
        defaultInstanceClass: primaryEngine.startsWith('aurora') ? 'db.serverless' : undefined,
      });
    }
  }

  while (services.length < 500) {
    const idx = services.length + 1;
    services.push({
      name: `platform-utility-${idx}-api`,
      repo: `https://github.com/${GITHUB_ORG}/platform-platform-utility-${idx}`,
      domain: 'Partner & Catalog',
      kind: 'http-api',
      runtime: 'eks',
      k8sServiceHost: `platform-utility-${idx}-api.baseline.svc.cluster.local`,
      port: portCursor++,
      dependsOn: ['accounts-core-api'],
      dataStores: [{ engine: 'dynamodb', name: `utility_${idx}_store` }],
    });
  }

  return services.slice(0, 500);
}
