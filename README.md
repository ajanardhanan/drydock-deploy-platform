# DryDock — Request-Level Virtual Ephemeral Environment Platform

An in-house ephemeral environment control plane, routing SDK, and IaC blueprint suite architected for **500-component AWS banking platforms** (Kubernetes/EKS + AWS Lambda + SNS/SQS async workers + Aurora MySQL/PostgreSQL + CockroachDB + DynamoDB + Redis).

## Architecture Highlights
- **Minimal-Diff Overlays (30–90s):** Keep ~99% of baseline services untouched; deploy only the 1–5 changed components per PR (or multi-repo `groupTag` feature group).
- **Zero SQS Queue Draining:** Propagate `sandbox_id` via W3C `baggage` → AWS SNS `MessageAttributes` and attach AWS-native **SNS Subscription Filter Policies** (`{"sandbox_id":["pr-42"]}` vs. baseline `{"sandbox_id":[{"exists":false}]}`).
- **5-Engine Tiered Data Isolation:** Tier 1 logical tenant/key-prefix isolation for non-schema PRs (~85%), Tier 2 fast isolation for schema PRs (Aurora Fast Clone, CockroachDB logical DB/Virtual Cluster, prefixed On-Demand DynamoDB, ephemeral Redis).
- **Shift-Left Banking Guardrails:** Hard HTTP `422` blocks on oversized Aurora instance classes, `PubliclyAccessible=true`, missing/excessive TTLs, un-filtered SQS workers, and hourly budget breaches.
- **Zero-Egress MCP Server:** Autonomous AI-agent verification running 100% inside your AWS security perimeter.

## Packages & Modules
- `packages/routing-sdk/` — `@drydock/routing-sdk` (W3C `baggage`, `sandboxFetch`, SNS filter policies, Redis/DynamoDB/Aurora/CockroachDB routers)
- `packages/control-plane/` — Core lifecycle engine, Shift-Left Banking Guardrails, Istio/SNS/DB planners, TTL Auto-Reaper, REST API (`POST /api/v1/services`, `/api/v1/sandboxes`, `/api/v1/guardrails/blocks`)
- `packages/dashboard/` — 500-Component Banking Console UI (`http://localhost:7070`) with Sparse Diff Table, Ego-Centric Blast Radius, Service Hotspots, Domain Heatmap, Multi-Hop Route Tracer & FinOps Inbox
- `packages/cli/` — `drydock` Developer CLI (`register`, `catalog`, `up`, `status`, `istio`, `sns-filters`, `down`, `sweep`) + JSON catalog loader (`catalog-loader.ts`)
- `packages/mcp-server/` — Zero-egress stdio JSON-RPC 2.0 MCP server
- `infra/terraform/` — Reusable AWS Terraform modules (`sns-sqs-ephemeral-filter`, `aurora-fast-clone`, `dynamodb-ephemeral`)
- `infra/k8s/` — Parameterized Argo CD `ApplicationSet` (GitHub PR generator) + Kyverno banking guardrail policies
- `e2e-harness/` — Self-contained platform end-to-end verification suite

## Onboarding Real Platform Components

### Option 1 — Load a Catalog File on Startup
```bash
DRYDOCK_CATALOG_PATH=./services.json npm start
```

### Option 2 — Register Services via REST API or CLI
```bash
# Via CLI
node ./packages/cli/src/drydock.ts register ./services.json

# Or via REST API (single ServiceManifest or { "services": [...] })
curl -X POST http://localhost:7070/api/v1/services \
  -H "Content-Type: application/json" \
  -d @./services.json
```

### Option 3 — Launch 500-Component Banking Scale Simulation
```bash
DRYDOCK_CATALOG=enterprise500 npm start
```

## Quick Start (Node.js 22.6+ / 24+)
```bash
# 1. Run unit + self-contained E2E platform tests
npm test

# 2. Launch Control Plane & Web Console at http://localhost:7070
npm start

# 3. Use the CLI
node ./packages/cli/src/drydock.ts catalog
node ./packages/cli/src/drydock.ts up --id pr-42 --team "Core Ledger" --owner dev@platform.dev --services accounts-core-api,ledger-posting-worker --schema
node ./packages/cli/src/drydock.ts istio pr-42
node ./packages/cli/src/drydock.ts sns-filters pr-42
node ./packages/cli/src/drydock.ts down pr-42
```
