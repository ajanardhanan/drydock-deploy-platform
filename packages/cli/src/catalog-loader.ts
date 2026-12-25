import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { ServiceManifest } from '../../control-plane/src/index.ts';

/**
 * Loads service manifests from a JSON catalog file specified via
 * DRYDOCK_CATALOG_PATH (array of ServiceManifest objects or `{ services: [...] }`).
 */
export function loadCatalogFromFile(filePath?: string): ServiceManifest[] {
  const target = filePath ?? process.env.DRYDOCK_CATALOG_PATH;
  if (!target) return [];

  const resolved = resolve(target);
  if (!existsSync(resolved)) {
    throw new Error(`DryDock catalog file not found: ${resolved}`);
  }

  const parsed = JSON.parse(readFileSync(resolved, 'utf8')) as
    | ServiceManifest[]
    | { services?: ServiceManifest[] };

  const list = Array.isArray(parsed) ? parsed : (parsed.services ?? []);
  return list.filter((s) => Boolean(s && typeof s.name === 'string'));
}
