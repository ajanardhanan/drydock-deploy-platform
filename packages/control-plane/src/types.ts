import type { DataEngine } from '../../routing-sdk/src/index.ts';

export type ServiceKind = 'http-api' | 'sns-sqs-worker';
export type RuntimeTarget = 'eks' | 'serverless' | 'dual';

export interface DataDependency {
  engine: DataEngine;
  name: string;
  clusterId?: string;
  migrationPath?: string;
}

export interface ServiceManifest {
  name: string;
  repo: string;
  domain: string;
  kind: ServiceKind;
  runtime: RuntimeTarget;
  baselineUrl?: string;
  k8sServiceHost?: string;
  port?: number;
  dependsOn: string[];
  publishesTopics?: string[];
  subscribesTopic?: string;
  baselineQueueName?: string;
  dataStores: DataDependency[];
  defaultInstanceClass?: string;
}

export interface ServiceOverlayInput {
  serviceName: string;
  branch: string;
  prNumber?: number;
  imageTag?: string;
  overlayUrl?: string;
  hasSchemaMigration?: boolean;
  requestedDbInstanceClass?: string;
  publiclyAccessible?: boolean;
}

export interface CreateSandboxRequest {
  sandboxId?: string;
  groupTag?: string; // Enables multi-repo PR convergence (e.g. "feat-disputes-123")
  team?: string; // Owning engineering squad / domain team
  owner: string;
  ttlMinutes?: number;
  maxHourlyBudgetUsd?: number;
  overlays: ServiceOverlayInput[];
}

export interface GuardrailViolation {
  ruleId: string;
  severity: 'ERROR' | 'WARN';
  serviceName?: string;
  message: string;
  remediation: string;
}

export interface GuardrailReport {
  passed: boolean;
  estimatedHourlyCostUsd: number;
  violations: GuardrailViolation[];
  checkedAt: string;
}

export interface DataIsolationAction {
  serviceName: string;
  engine: DataEngine;
  resourceName: string;
  tier: 'tier1-logical' | 'tier2-isolated';
  strategy: string;
  targetIdentifier: string;
  estimatedSpinupSec: number;
  estimatedHourlyCostUsd: number;
}

export interface SnsFilterArtifact {
  workerService: string;
  topicName: string;
  ephemeralQueueName: string;
  ephemeralFilterPolicy: Record<string, unknown>;
  baselineQueueName: string;
  baselineFilterPolicy: Record<string, unknown>;
}

export interface SandboxRecord {
  sandboxId: string;
  groupTag?: string;
  team?: string;
  owner: string;
  status: 'ACTIVE' | 'EXPIRED' | 'DESTROYED';
  createdAt: string;
  updatedAt: string;
  expiresAt: string;
  ttlMinutes: number;
  overlays: ServiceOverlayInput[];
  baselineServicesCount: number;
  routingTable: Record<string, string>;
  snsFilters: SnsFilterArtifact[];
  dataIsolationPlan: DataIsolationAction[];
  istioYaml: string;
  guardrails: GuardrailReport;
  baggageHeader: string;
  lastVerification?: {
    passed: boolean;
    summary: string;
    executedAt: string;
    checks: Array<{ name: string; passed: boolean; detail: string }>;
    testArtifacts?: {
      epicKey?: string;
      e2eTestPath?: string;
      e2eTestUrl?: string;
      e2eResultPath?: string;
      e2eResultUrl?: string;
      e2ePrUrl?: string;
      e2ePassed?: number;
      e2eFailed?: number;
      e2eCases?: Array<{ name: string; status: 'PASS' | 'FAIL'; durationMs?: number }>;
      componentTests?: Array<{
        repo: string;
        testFilePath: string;
        testFileUrl: string;
        resultFilePath: string;
        resultFileUrl: string;
        passed: number;
        failed: number;
        durationMs?: number;
        cases?: Array<{ name: string; suite?: string; status: 'PASS' | 'FAIL'; durationMs?: number }>;
      }>;
    };
  };
}
