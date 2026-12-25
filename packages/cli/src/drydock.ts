#!/usr/bin/env node
/**
 * DryDock CLI
 * Usage:
 *   node drydock.ts register <catalog.json>
 *   node drydock.ts catalog
 *   node drydock.ts up --id pr-42 --owner dev@platform.dev --services accounts-core-api,ledger-posting-worker [--schema] [--db-class db.r6g.large]
 *   node drydock.ts status [sandbox-id]
 *   node drydock.ts istio <sandbox-id>
 *   node drydock.ts sns-filters <sandbox-id>
 *   node drydock.ts down <sandbox-id>
 *   node drydock.ts sweep
 */
import { DryDockEngine } from '../../control-plane/src/index.ts';
import { loadCatalogFromFile } from './catalog-loader.ts';
import { buildEnterprise500Catalog } from './enterprise-500-catalog.ts';

function parseArgs(argv: string[]) {
  const cmd = argv[0] ?? 'help';
  const positional: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 1; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(token);
    }
  }
  return { cmd, positional, flags };
}

const engine = new DryDockEngine();
if (process.env.DRYDOCK_CATALOG_PATH) {
  engine.registerServicesBulk(loadCatalogFromFile(process.env.DRYDOCK_CATALOG_PATH));
} else if (process.env.DRYDOCK_CATALOG === 'enterprise500' && engine.listServices().length < 500) {
  engine.registerServicesBulk(buildEnterprise500Catalog());
}

const { cmd, positional, flags } = parseArgs(process.argv.slice(2));

switch (cmd) {
  case 'register': {
    const file = positional[0];
    if (!file) {
      console.error('Usage: drydock register <catalog.json>');
      process.exit(1);
    }
    const manifests = loadCatalogFromFile(file);
    engine.registerServicesBulk(manifests);
    console.log(`Registered ${manifests.length} service(s). Total in catalog: ${engine.listServices().length}.`);
    break;
  }

  case 'catalog': {
    const services = engine.listServices();
    console.log(`\nDryDock Service Catalog (${services.length} services registered):`);
    for (const s of services) {
      const stores = s.dataStores.map((d) => `${d.engine}:${d.name}`).join(', ') || 'none';
      console.log(`  - ${s.name.padEnd(22)} [${s.kind.padEnd(14)}] runtime=${s.runtime.padEnd(10)} stores=${stores}`);
    }
    break;
  }

  case 'up': {
    const rawServices = String(flags['services'] ?? '');
    if (!rawServices) {
      console.error('Error: --services <svc1,svc2> is required');
      process.exit(1);
    }
    const serviceNames = rawServices.split(',').map((s) => s.trim()).filter(Boolean);
    const branch = String(flags['branch'] ?? 'feat/ephemeral-test');
    const schema = Boolean(flags['schema']);
    const dbClass = typeof flags['db-class'] === 'string' ? flags['db-class'] : undefined;
    const ttl = flags['ttl'] ? Number(flags['ttl']) : 120;

    const result = engine.createOrUpdateSandbox({
      sandboxId: typeof flags['id'] === 'string' ? flags['id'] : undefined,
      groupTag: typeof flags['group'] === 'string' ? flags['group'] : undefined,
      team: typeof flags['team'] === 'string' ? flags['team'] : undefined,
      owner: String(flags['owner'] ?? process.env.DRYDOCK_DEFAULT_OWNER ?? ''),
      ttlMinutes: ttl,
      overlays: serviceNames.map((name) => ({
        serviceName: name,
        branch,
        hasSchemaMigration: schema,
        requestedDbInstanceClass: dbClass,
        publiclyAccessible: Boolean(flags['public']),
      })),
    });

    if (!result.ok || !result.sandbox) {
      console.error(`\n[BLOCKED] ${result.error}`);
      for (const v of result.guardrails.violations) {
        console.error(`  x [${v.ruleId}] ${v.message}`);
        console.error(`    Fix: ${v.remediation}`);
      }
      process.exit(2);
    }

    const sb = result.sandbox;
    console.log(`\n[ACTIVE] Sandbox "${sb.sandboxId}" created!`);
    console.log(`  Header:         baggage: ${sb.baggageHeader}`);
    console.log(`  Overlaid:       ${sb.overlays.map((o) => `${o.serviceName}@${o.branch}`).join(', ')}`);
    console.log(`  Baseline Kept:  ${sb.baselineServicesCount} untouched service(s)`);
    console.log(`  Est. AWS Cost:  $${sb.guardrails.estimatedHourlyCostUsd.toFixed(4)}/hr`);
    console.log(`  Expires At:     ${sb.expiresAt}`);
    if (sb.snsFilters.length > 0) {
      console.log(`  SNS Filters:    ${sb.snsFilters.map((f) => `${f.ephemeralQueueName} (${JSON.stringify(f.ephemeralFilterPolicy)})`).join('; ')}`);
    }
    break;
  }

  case 'status': {
    const id = positional[0];
    if (id) {
      const sb = engine.getSandbox(id);
      if (!sb) {
        console.error(`Sandbox "${id}" not found.`);
        process.exit(1);
      }
      console.log(JSON.stringify(sb, null, 2));
    } else {
      const list = engine.listSandboxes();
      console.log(`\nActive Sandboxes (${list.length}):`);
      for (const sb of list) {
        console.log(
          `  - ${sb.sandboxId.padEnd(18)} owner=${sb.owner} overlays=[${sb.overlays.map((o) => o.serviceName).join(',')}] cost=$${sb.guardrails.estimatedHourlyCostUsd.toFixed(3)}/hr expires=${sb.expiresAt}`
        );
      }
    }
    break;
  }

  case 'istio': {
    const sb = engine.getSandbox(positional[0] ?? '');
    if (!sb) {
      console.error('Sandbox not found.');
      process.exit(1);
    }
    console.log(sb.istioYaml || '# No HTTP services overlaid in this sandbox.');
    break;
  }

  case 'sns-filters': {
    const sb = engine.getSandbox(positional[0] ?? '');
    if (!sb) {
      console.error('Sandbox not found.');
      process.exit(1);
    }
    console.log(JSON.stringify(sb.snsFilters, null, 2));
    break;
  }

  case 'down': {
    const id = positional[0];
    if (!id) {
      console.error('Usage: drydock down <sandbox-id>');
      process.exit(1);
    }
    const sb = engine.destroySandbox(id);
    console.log(`[DESTROYED] Sandbox "${sb.sandboxId}" torn down cleanly.`);
    break;
  }

  case 'sweep': {
    const reaped = engine.sweepExpiredSandboxes();
    console.log(`TTL Reaper swept ${reaped.length} expired sandbox(es): ${reaped.join(', ') || 'none'}`);
    break;
  }

  default: {
    console.log(`DryDock CLI — Request-Level Virtual Ephemeral Environments
Commands:
  register <catalog.json>                         Register service manifests from JSON
  catalog                                         List registered services
  up --id <id> --owner <email> --services <a,b>   Spin up minimal-diff overlay sandbox
  status [id]                                     List active sandboxes or inspect one
  istio <id>                                      Print generated Istio VirtualService YAML
  sns-filters <id>                                Print AWS SNS Subscription Filter Policies
  down <id>                                       Destroy sandbox and clean up overlays
  sweep                                           Run TTL reaper for expired sandboxes`);
  }
}
