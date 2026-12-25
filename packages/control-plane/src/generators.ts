import {
  generateSnsFilterPolicy,
  resolveDynamoTarget,
  resolveRedisKey,
  resolveRelationalTarget,
} from '../../routing-sdk/src/index.ts';
import type {
  DataIsolationAction,
  ServiceManifest,
  ServiceOverlayInput,
  SnsFilterArtifact,
} from './types.ts';

/**
 * Generates AWS-native SNS Subscription Filter Policy configs for every overlaid
 * async worker so baseline and ephemeral workers NEVER drain each other's messages.
 */
export function buildSnsFilterArtifacts(
  sandboxId: string,
  overlays: ServiceOverlayInput[],
  catalog: Map<string, ServiceManifest>
): SnsFilterArtifact[] {
  const artifacts: SnsFilterArtifact[] = [];
  for (const ov of overlays) {
    const svc = catalog.get(ov.serviceName);
    if (!svc || svc.kind !== 'sns-sqs-worker' || !svc.subscribesTopic) continue;

    const baselineQueue = svc.baselineQueueName ?? `${svc.name}-baseline-queue`;
    const ephemeralQueue = `${svc.name}-${sandboxId}-queue`;
    artifacts.push({
      workerService: svc.name,
      topicName: svc.subscribesTopic,
      ephemeralQueueName: ephemeralQueue,
      ephemeralFilterPolicy: generateSnsFilterPolicy(sandboxId),
      baselineQueueName: baselineQueue,
      baselineFilterPolicy: generateSnsFilterPolicy(undefined),
    });
  }
  return artifacts;
}

/**
 * Builds the engine-specific Tier 1 (logical) vs. Tier 2 (isolated clone/prefix)
 * data strategy across Aurora MySQL, Aurora PostgreSQL, CockroachDB, DynamoDB, and Redis.
 */
export function buildDataIsolationPlan(
  sandboxId: string,
  overlays: ServiceOverlayInput[],
  catalog: Map<string, ServiceManifest>
): DataIsolationAction[] {
  const actions: DataIsolationAction[] = [];

  for (const ov of overlays) {
    const svc = catalog.get(ov.serviceName);
    if (!svc) continue;
    const isolated = Boolean(ov.hasSchemaMigration);

    for (const store of svc.dataStores) {
      if (store.engine === 'redis') {
        actions.push({
          serviceName: svc.name,
          engine: 'redis',
          resourceName: store.name,
          tier: isolated ? 'tier2-isolated' : 'tier1-logical',
          strategy: isolated
            ? 'Ephemeral single-pod Redis in PR namespace (cluster/Lua isolation)'
            : 'Key-prefix namespacing on shared baseline Redis',
          targetIdentifier: isolated
            ? `redis-${sandboxId}.ephemeral.svc.cluster.local:6379`
            : resolveRedisKey('*', sandboxId),
          estimatedSpinupSec: isolated ? 3 : 0,
          estimatedHourlyCostUsd: isolated ? 0.01 : 0,
        });
      } else if (store.engine === 'dynamodb') {
        const route = resolveDynamoTarget(store.name, '<pk>', {
          sandboxId,
          isolatedTables: isolated ? [store.name] : [],
        });
        actions.push({
          serviceName: svc.name,
          engine: 'dynamodb',
          resourceName: store.name,
          tier: route.tier,
          strategy: isolated
            ? 'Dedicated On-Demand prefixed DynamoDB table (auto-deleted on PR close)'
            : 'Shared baseline DynamoDB table with TEST#<sandbox-id># key prefix + TTL',
          targetIdentifier: isolated ? route.tableName : `${route.tableName} (${route.partitionKey})`,
          estimatedSpinupSec: isolated ? 12 : 0,
          estimatedHourlyCostUsd: isolated ? 0.005 : 0,
        });
      } else {
        const rel = resolveRelationalTarget(
          store.engine,
          store.clusterId ?? `${store.name}-baseline-cluster`,
          store.name,
          { sandboxId, isolatedDatabases: isolated ? [store.name] : [] }
        );
        const isCrdb = store.engine === 'cockroachdb';
        actions.push({
          serviceName: svc.name,
          engine: store.engine,
          resourceName: store.name,
          tier: rel.tier,
          strategy:
            rel.tier === 'tier1-logical'
              ? `Shared baseline ${store.engine} cluster with logical test tenant (${rel.tenantPrefix})`
              : isCrdb
                ? 'CockroachDB Virtual Cluster / logical per-PR DATABASE (instant SQL parity)'
                : `AWS Aurora Fast Clone (copy-on-write storage clone from ${store.clusterId ?? 'baseline'})`,
          targetIdentifier:
            rel.tier === 'tier2-isolated'
              ? `${rel.clusterIdentifier}/${rel.databaseName}`
              : `${rel.clusterIdentifier}/${rel.databaseName} [tenant=${rel.tenantPrefix}]`,
          estimatedSpinupSec: rel.tier === 'tier1-logical' ? 0 : isCrdb ? 4 : 360,
          estimatedHourlyCostUsd:
            rel.tier === 'tier1-logical' ? 0 : isCrdb ? 0.01 : 0.14,
        });
      }
    }
  }

  return actions;
}

/**
 * Generates production-ready Istio VirtualService + DestinationRule YAML
 * for every overlaid HTTP service in the EKS cluster.
 * Routes requests carrying `baggage: .*sandbox-id=<sandboxId>.*` to the ephemeral
 * subset and falls back seamlessly to `baseline` for all other traffic.
 */
export function generateIstioVirtualServiceYaml(
  sandboxId: string,
  overlays: ServiceOverlayInput[],
  catalog: Map<string, ServiceManifest>
): string {
  const docs: string[] = [];

  for (const ov of overlays) {
    const svc = catalog.get(ov.serviceName);
    if (!svc || svc.kind !== 'http-api') continue;
    const host = svc.k8sServiceHost ?? `${svc.name}.baseline.svc.cluster.local`;
    const port = svc.port ?? 8080;

    docs.push(`apiVersion: networking.istio.io/v1beta1
kind: DestinationRule
metadata:
  name: ${svc.name}-subsets
  namespace: baseline
  labels:
    drydock.platform.dev/sandbox-id: "${sandboxId}"
spec:
  host: ${host}
  subsets:
    - name: baseline
      labels:
        version: baseline
    - name: ${sandboxId}
      labels:
        drydock.platform.dev/sandbox-id: "${sandboxId}"
---
apiVersion: networking.istio.io/v1beta1
kind: VirtualService
metadata:
  name: ${svc.name}-${sandboxId}-route
  namespace: baseline
  labels:
    drydock.platform.dev/sandbox-id: "${sandboxId}"
spec:
  hosts:
    - ${host}
  http:
    - name: ephemeral-${sandboxId}
      match:
        - headers:
            baggage:
              regex: ".*sandbox-id=${sandboxId}([,;].*|$)"
        - headers:
            x-sandbox-id:
              exact: "${sandboxId}"
      route:
        - destination:
            host: ${host}
            subset: ${sandboxId}
            port:
              number: ${port}
    - name: stable-baseline-fallback
      route:
        - destination:
            host: ${host}
            subset: baseline
            port:
              number: ${port}`);
  }

  return docs.join('\n---\n');
}
