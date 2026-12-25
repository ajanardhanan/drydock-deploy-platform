import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { sanitizeSandboxId } from '../../routing-sdk/src/index.ts';
import {
  buildDataIsolationPlan,
  buildSnsFilterArtifacts,
  generateIstioVirtualServiceYaml,
} from './generators.ts';
import { evaluateBankingGuardrails } from './guardrails.ts';
import type {
  CreateSandboxRequest,
  SandboxRecord,
  ServiceManifest,
} from './types.ts';

interface PersistedState {
  services: ServiceManifest[];
  sandboxes: SandboxRecord[];
}

export class DryDockEngine {
  private readonly statePath: string;
  private readonly catalog = new Map<string, ServiceManifest>();
  private readonly sandboxes = new Map<string, SandboxRecord>();

  constructor(statePath?: string) {
    this.statePath =
      statePath ??
      resolve(process.cwd(), '.drydock-state', 'state.json');
    this.loadState();
  }

  private loadState(): void {
    if (!existsSync(this.statePath)) return;
    try {
      const raw = JSON.parse(readFileSync(this.statePath, 'utf8')) as PersistedState;
      for (const s of raw.services ?? []) {
        this.catalog.set(s.name, s);
      }
      for (const sb of raw.sandboxes ?? []) {
        this.sandboxes.set(sb.sandboxId, sb);
      }
    } catch {
      // Ignore corrupt local dev state and start clean
    }
  }

  private saveState(): void {
    mkdirSync(dirname(this.statePath), { recursive: true });
    const data: PersistedState = {
      services: Array.from(this.catalog.values()),
      sandboxes: Array.from(this.sandboxes.values()),
    };
    writeFileSync(this.statePath, JSON.stringify(data, null, 2), 'utf8');
  }

  registerService(manifest: ServiceManifest): void {
    this.catalog.set(manifest.name, manifest);
    this.saveState();
  }

  registerServicesBulk(manifests: ServiceManifest[]): void {
    for (const m of manifests) {
      this.catalog.set(m.name, m);
    }
    this.saveState();
  }

  listServices(): ServiceManifest[] {
    return Array.from(this.catalog.values());
  }

  getService(name: string): ServiceManifest | undefined {
    return this.catalog.get(name);
  }

  /**
   * Create or converge (multi-repo PR group) an ephemeral sandbox.
   * Runs shift-left banking guardrails first and blocks non-compliant specs.
   */
  createOrUpdateSandbox(req: CreateSandboxRequest): {
    ok: boolean;
    sandbox?: SandboxRecord;
    error?: string;
    guardrails: ReturnType<typeof evaluateBankingGuardrails>;
  } {
    const rawId =
      req.sandboxId ??
      (req.groupTag ? `grp-${req.groupTag}` : `pr-${req.overlays[0]?.prNumber ?? Date.now()}`);
    const sandboxId = sanitizeSandboxId(rawId);

    // If a multi-repo groupTag already has an active sandbox, merge overlays atomically!
    const existing = this.sandboxes.get(sandboxId);
    const mergedOverlays = existing && existing.status === 'ACTIVE'
      ? [
          ...existing.overlays.filter(
            (old) => !req.overlays.some((n) => n.serviceName === old.serviceName)
          ),
          ...req.overlays,
        ]
      : [...req.overlays];

    const effectiveReq: CreateSandboxRequest = {
      ...req,
      sandboxId,
      overlays: mergedOverlays,
    };

    const snsFilters = buildSnsFilterArtifacts(sandboxId, mergedOverlays, this.catalog);
    const dataPlan = buildDataIsolationPlan(sandboxId, mergedOverlays, this.catalog);
    const guardrails = evaluateBankingGuardrails(effectiveReq, this.catalog, dataPlan, snsFilters);

    if (!guardrails.passed) {
      return {
        ok: false,
        error: `Blocked by ${guardrails.violations.filter((v) => v.severity === 'ERROR').length} banking guardrail violation(s).`,
        guardrails,
      };
    }

    const ttlMinutes = req.ttlMinutes ?? 120;
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ttlMinutes * 60_000).toISOString();

    const routingTable: Record<string, string> = {};
    for (const ov of mergedOverlays) {
      const svc = this.catalog.get(ov.serviceName);
      if (svc?.kind === 'http-api') {
        routingTable[ov.serviceName] =
          ov.overlayUrl ?? `http://${ov.serviceName}-${sandboxId}.ephemeral.svc.cluster.local:${svc.port ?? 8080}`;
      }
    }

    const istioYaml = generateIstioVirtualServiceYaml(sandboxId, mergedOverlays, this.catalog);

    const record: SandboxRecord = {
      sandboxId,
      groupTag: req.groupTag,
      team: req.team ?? existing?.team,
      owner: req.owner,
      status: 'ACTIVE',
      createdAt: existing?.createdAt ?? now.toISOString(),
      updatedAt: now.toISOString(),
      expiresAt,
      ttlMinutes,
      overlays: mergedOverlays,
      baselineServicesCount: Math.max(0, this.catalog.size - mergedOverlays.length),
      routingTable,
      snsFilters,
      dataIsolationPlan: dataPlan,
      istioYaml,
      guardrails,
      baggageHeader: `sandbox-id=${sandboxId}`,
      lastVerification: existing?.lastVerification,
    };

    this.sandboxes.set(sandboxId, record);
    this.saveState();
    return { ok: true, sandbox: record, guardrails };
  }

  listSandboxes(includeDestroyed = false): SandboxRecord[] {
    this.sweepExpiredSandboxes();
    return Array.from(this.sandboxes.values()).filter(
      (s) => includeDestroyed || s.status === 'ACTIVE'
    );
  }

  getSandbox(sandboxId: string): SandboxRecord | undefined {
    this.sweepExpiredSandboxes();
    return this.sandboxes.get(sanitizeSandboxId(sandboxId));
  }

  extendSandbox(sandboxId: string, addMinutes: number): SandboxRecord {
    const sb = this.getSandbox(sandboxId);
    if (!sb || sb.status !== 'ACTIVE') {
      throw new Error(`Active sandbox "${sandboxId}" not found.`);
    }
    const nextTtl = Math.min(480, sb.ttlMinutes + addMinutes);
    sb.ttlMinutes = nextTtl;
    sb.expiresAt = new Date(Date.now() + addMinutes * 60_000).toISOString();
    sb.updatedAt = new Date().toISOString();
    this.saveState();
    return sb;
  }

  recordVerification(
    sandboxId: string,
    result: NonNullable<SandboxRecord['lastVerification']>
  ): SandboxRecord {
    const sb = this.getSandbox(sandboxId);
    if (!sb) throw new Error(`Sandbox "${sandboxId}" not found.`);
    sb.lastVerification = result;
    sb.updatedAt = new Date().toISOString();
    this.saveState();
    return sb;
  }

  destroySandbox(sandboxId: string): SandboxRecord {
    const safeId = sanitizeSandboxId(sandboxId);
    const sb = this.sandboxes.get(safeId);
    if (!sb) throw new Error(`Sandbox "${safeId}" not found.`);
    sb.status = 'DESTROYED';
    sb.updatedAt = new Date().toISOString();
    this.saveState();
    return sb;
  }

  /**
   * TTL Auto-Reaper: sweeps sandboxes past expiresAt to guarantee zero orphaned AWS bills.
   */
  sweepExpiredSandboxes(nowMs = Date.now()): string[] {
    const reaped: string[] = [];
    for (const sb of this.sandboxes.values()) {
      if (sb.status === 'ACTIVE' && new Date(sb.expiresAt).getTime() <= nowMs) {
        sb.status = 'EXPIRED';
        sb.updatedAt = new Date(nowMs).toISOString();
        reaped.push(sb.sandboxId);
      }
    }
    if (reaped.length > 0) this.saveState();
    return reaped;
  }

  /**
   * Produces a visual topology graph (nodes & edges) distinguishing
   * ephemeral overlay services from untouched stable baseline services.
   */
  getTopology(sandboxId?: string) {
    const sb = sandboxId ? this.getSandbox(sandboxId) : undefined;
    const overlaidNames = new Set((sb?.overlays ?? []).map((o) => o.serviceName));

    const nodes = this.listServices().map((svc) => ({
      id: svc.name,
      kind: svc.kind,
      domain: svc.domain,
      runtime: svc.runtime,
      mode: overlaidNames.has(svc.name) ? 'ephemeral' : 'baseline',
      branch: sb?.overlays.find((o) => o.serviceName === svc.name)?.branch ?? 'main',
      dataStores: svc.dataStores.map((d) => `${d.engine}:${d.name}`),
      subscribesTopic: svc.subscribesTopic,
      publishesTopics: svc.publishesTopics ?? [],
    }));

    const edges: Array<{ from: string; to: string; protocol: 'http' | 'sns-sqs'; filteredBy?: string }> = [];
    for (const svc of this.listServices()) {
      for (const dep of svc.dependsOn) {
        edges.push({ from: svc.name, to: dep, protocol: 'http' });
      }
      for (const topic of svc.publishesTopics ?? []) {
        for (const consumer of this.listServices()) {
          if (consumer.subscribesTopic === topic) {
            edges.push({
              from: svc.name,
              to: consumer.name,
              protocol: 'sns-sqs',
              filteredBy: overlaidNames.has(consumer.name)
                ? `sandbox_id=${sb?.sandboxId}`
                : 'sandbox_id exists:false (baseline)',
            });
          }
        }
      }
    }

    return {
      sandboxId: sb?.sandboxId ?? 'baseline-only',
      totalServices: nodes.length,
      ephemeralCount: overlaidNames.size,
      baselineCount: nodes.length - overlaidNames.size,
      nodes,
      edges,
    };
  }
}
