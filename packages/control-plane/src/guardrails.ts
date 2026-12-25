import type {
  CreateSandboxRequest,
  DataIsolationAction,
  GuardrailReport,
  GuardrailViolation,
  ServiceManifest,
  SnsFilterArtifact,
} from './types.ts';

const ALLOWED_EPHEMERAL_DB_CLASSES = new Set([
  'db.t4g.micro',
  'db.t4g.small',
  'db.t4g.medium',
  'db.r6g.large',
  'db.serverless',
]);

const MAX_TTL_MINUTES = 480; // 8 hours hard banking cap
const DEFAULT_MAX_HOURLY_BUDGET_USD = 2.5;
const MAX_RECOMMENDED_OVERLAY_SERVICES = 25;

/**
 * Banking-grade Shift-Left Guardrails Engine.
 * Prevents runaway AWS costs, public exposure, missing TTLs, and SQS queue draining
 * BEFORE any Kubernetes pod, Aurora clone, or AWS resource is provisioned.
 */
export function evaluateBankingGuardrails(
  req: CreateSandboxRequest,
  catalog: Map<string, ServiceManifest>,
  dataPlan: DataIsolationAction[],
  snsFilters: SnsFilterArtifact[]
): GuardrailReport {
  const violations: GuardrailViolation[] = [];
  const ttl = req.ttlMinutes ?? 120;
  const maxBudget = req.maxHourlyBudgetUsd ?? DEFAULT_MAX_HOURLY_BUDGET_USD;

  // 1. Mandatory Owner & Bounded TTL
  if (!req.owner || req.owner.trim().length < 2) {
    violations.push({
      ruleId: 'LIFECYCLE_MANDATORY_OWNER',
      severity: 'ERROR',
      message: 'Every ephemeral sandbox must declare an accountable owner for AWS cost allocation and auditability.',
      remediation: 'Provide a valid owner email or GitHub handle in the sandbox request.',
    });
  }

  if (ttl <= 0 || ttl > MAX_TTL_MINUTES) {
    violations.push({
      ruleId: 'LIFECYCLE_TTL_CAP',
      severity: 'ERROR',
      message: `Requested TTL (${ttl} min) exceeds banking ephemeral maximum of ${MAX_TTL_MINUTES} minutes.`,
      remediation: `Set ttlMinutes between 15 and ${MAX_TTL_MINUTES}. Use 'drydock extend' if active testing continues.`,
    });
  }

  // 2. Minimal-Diff Principle (avoid full-copy anti-pattern for 500-component platforms)
  if (req.overlays.length === 0) {
    violations.push({
      ruleId: 'OVERLAY_EMPTY',
      severity: 'ERROR',
      message: 'Sandbox must overlay at least 1 changed service.',
      remediation: 'Specify at least one service in overlays[].',
    });
  } else if (req.overlays.length > MAX_RECOMMENDED_OVERLAY_SERVICES) {
    violations.push({
      ruleId: 'COST_MAX_OVERLAY_RATIO',
      severity: 'ERROR',
      message: `Overlaying ${req.overlays.length} services violates minimal-diff policy (cap: ${MAX_RECOMMENDED_OVERLAY_SERVICES}).`,
      remediation: 'Deploy only PR-modified components; rely on the stable baseline environment for unchanged dependencies.',
    });
  }

  // 3. Per-service checks (instance sizes, public access, catalog validity)
  let computeHourlyCost = 0;
  for (const ov of req.overlays) {
    const manifest = catalog.get(ov.serviceName);
    if (!manifest) {
      violations.push({
        ruleId: 'CATALOG_UNKNOWN_SERVICE',
        severity: 'ERROR',
        serviceName: ov.serviceName,
        message: `Service "${ov.serviceName}" is not registered in the DryDock service catalog.`,
        remediation: 'Add a drydock.yaml manifest to the repository and register it with the control plane.',
      });
      continue;
    }

    // Approximate pod/Lambda overlay cost (~$0.03/hr per lightweight service slice)
    computeHourlyCost += manifest.runtime === 'serverless' ? 0.005 : 0.035;

    if (ov.publiclyAccessible) {
      violations.push({
        ruleId: 'SECURITY_NO_PUBLIC_ACCESS',
        severity: 'ERROR',
        serviceName: ov.serviceName,
        message: `Service "${ov.serviceName}" requested PubliclyAccessible=true, violating zero-trust banking VPC policy.`,
        remediation: 'Remove PubliclyAccessible=true; access ephemeral sandboxes exclusively via authenticated Istio Ingress / API Gateway.',
      });
    }

    const dbClass = ov.requestedDbInstanceClass ?? manifest.defaultInstanceClass;
    if (dbClass && !ALLOWED_EPHEMERAL_DB_CLASSES.has(dbClass)) {
      violations.push({
        ruleId: 'COST_MAX_RDS_INSTANCE',
        severity: 'ERROR',
        serviceName: ov.serviceName,
        message: `Requested DB instance class "${dbClass}" is forbidden in ephemeral sandboxes (prevents production-sized AWS spend).`,
        remediation: `Use an approved ephemeral class: ${Array.from(ALLOWED_EPHEMERAL_DB_CLASSES).join(', ')}.`,
      });
    }
  }

  // 4. Async SNS/SQS Worker Queue-Draining Prevention Check
  for (const ov of req.overlays) {
    const manifest = catalog.get(ov.serviceName);
    if (manifest?.kind === 'sns-sqs-worker' && manifest.subscribesTopic) {
      const filter = snsFilters.find((f) => f.workerService === ov.serviceName);
      if (!filter || !filter.ephemeralFilterPolicy['sandbox_id']) {
        violations.push({
          ruleId: 'MESSAGING_FILTER_REQUIRED',
          severity: 'ERROR',
          serviceName: ov.serviceName,
          message: `Worker "${ov.serviceName}" subscribes to topic "${manifest.subscribesTopic}" without a sandbox_id SNS Filter Policy.`,
          remediation: 'Attach an ephemeral SQS queue with FilterPolicy {"sandbox_id": ["<sandboxId>"]} so baseline and ephemeral workers never drain each other.',
        });
      }
    }
  }

  // 5. Estimated Hourly Budget Cap
  const dataHourlyCost = dataPlan.reduce((sum, d) => sum + d.estimatedHourlyCostUsd, 0);
  const totalHourlyCost = Number((computeHourlyCost + dataHourlyCost).toFixed(4));

  if (totalHourlyCost > maxBudget) {
    violations.push({
      ruleId: 'BUDGET_HOURLY_CAP',
      severity: 'ERROR',
      message: `Estimated hourly sandbox cost ($${totalHourlyCost.toFixed(2)}/hr) exceeds cap ($${maxBudget.toFixed(2)}/hr).`,
      remediation: 'Use Tier 1 logical isolation where schema migrations are not needed, or split heavy DB clones across smaller PRs.',
    });
  }

  const hasError = violations.some((v) => v.severity === 'ERROR');
  return {
    passed: !hasError,
    estimatedHourlyCostUsd: totalHourlyCost,
    violations,
    checkedAt: new Date().toISOString(),
  };
}
