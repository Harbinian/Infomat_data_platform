import { isDeepStrictEqual } from 'node:util';
import {
  CatalogError, identifier, indexDatasets, matchVersion, permitted, record, request, validateEdges,
} from '../contracts/catalog.mjs';
import { trace } from '../lineage/trace.mjs';
import { requiredChecks } from '../quality/required.mjs';
import { selectRows } from '../self-service/query.mjs';

export { CatalogError };

const queryKeys = ['id', 'columns', 'q', 'page', 'size', 'version'];

function readGrants(result, datasets) {
  // Reject unknown restrictions rather than silently ignoring them.
  permitted(record(result) && Object.keys(result).length === 1 &&
    Object.hasOwn(result, 'grants') && record(result.grants));
  const grants = new Map();
  for (const [id, names] of Object.entries(result.grants)) {
    permitted(datasets.has(id) && Array.isArray(names) && new Set(names).size === names.length);
    for (const name of names) permitted(datasets.get(id).names.has(name));
    if (names.length) grants.set(id, new Set(names));
  }
  permitted(grants.size > 0);
  return grants;
}

function describe(version, datasets, grants) {
  const items = [];
  for (const { id, label, description, fields } of datasets.values()) {
    if (!grants.has(id)) continue;
    const visible = fields.filter(field => grants.get(id).has(field.name));
    items.push({ id, label, description, fields: visible.map(({ name, label }) => ({ name, label })) });
  }
  return { version, items };
}

export function createCatalog({
  version, expectedVersion, datasets, edges, authorize, audit, allowRow = () => true,
}) {
  matchVersion(version, expectedVersion);
  const index = indexDatasets(version, datasets);
  const graph = validateEdges(index, edges);
  if ([authorize, audit, allowRow].some(fn => typeof fn !== 'function'))
    throw new TypeError('Authorization and audit callbacks are required');

  async function scope(ctx, action, id) {
    try {
      const grants = readGrants(await authorize(ctx, { action, id }), index);
      if (action === 'catalog') return { grants };
      request(identifier(id));
      permitted(grants.has(id));
      if (action === 'lineage') return { grants };
      const dataset = index.get(id);
      const fields = dataset.fields.filter(field => grants.get(id).has(field.name));
      const rows = [];
      for (const row of dataset.rows) {
        const decision = allowRow(ctx, { id, row });
        const allowed = typeof decision === 'boolean' ? decision : await decision;
        permitted(typeof allowed === 'boolean');
        if (allowed) rows.push(row);
      }
      return { fields, rows };
    } catch (error) {
      if (error instanceof CatalogError) throw error;
      throw new CatalogError(503, 'AUTH_UNAVAILABLE', '授权服务不可用，暂停读取。');
    }
  }

  async function log(ctx, event) {
    try {
      if (await audit(ctx, event) === true) return;
    } catch {
      // Do not expose audit provider diagnostics or deliver an unrecorded result.
    }
    throw new CatalogError(503, 'AUDIT_UNAVAILABLE', '审计服务不可用，暂停读取。');
  }

  async function invoke(action, ctx, input) {
    const args = record(input) ? { ...input } : {};
    const id = identifier(args.id) ? args.id : null;
    const event = { action, id, version };
    let access, result;
    try {
      access = await scope(ctx, action, id);
      if (action === 'catalog') {
        result = describe(version, index, access.grants);
      } else if (action === 'query') {
        request(Object.keys(args).every(key => queryKeys.includes(key)));
        matchVersion(version, args.version);
        result = selectRows(access.rows, access.fields, args);
      } else {
        request(Object.keys(args).length === 1);
        result = action === 'lineage' ? trace(graph, id, access.grants) : requiredChecks(access.fields, access.rows);
      }
    } catch (error) {
      await log(ctx, { ...event, allowed: false, status: error.status ?? 503, rows: 0 });
      throw error;
    }

    await log(ctx, { ...event, allowed: true, status: 200, rows: result.rows?.length ?? 0 });
    // A grant can expire while the audit sink is waiting. Recheck the exact
    // visible projection before releasing data, and record any withheld result.
    try {
      permitted(isDeepStrictEqual(access, await scope(ctx, action, id)));
    } catch (error) {
      await log(ctx, { ...event, allowed: false, status: error.status ?? 503, rows: 0, stage: 'withheld' });
      throw error;
    }
    return result;
  }

  return {
    catalog: ctx => invoke('catalog', ctx),
    lineage: (ctx, input) => invoke('lineage', ctx, input),
    quality: (ctx, input) => invoke('quality', ctx, input),
    query: (ctx, input) => invoke('query', ctx, input),
  };
}
