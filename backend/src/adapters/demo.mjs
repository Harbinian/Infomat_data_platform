import { datasets, edges } from '../../../seeds/catalog.mjs';
import { createCatalog } from '../catalog/index.mjs';
import { createPipeline } from '../jobs/pipeline.mjs';
import { createJournal, hash } from '../processing/journal.mjs';

export function demoCatalog() {
  const pipeline = createPipeline();
  pipeline.commit({ batch: 'sample', events: datasets.map((data, i) => ({
    seq: i + 1, id: data.id, at: '2000-01-01T00:00:00.000Z', data,
  })) });
  const rows = pipeline.rows();
  const version = hash({ revision: pipeline.state().revision, edges });
  const grants = Object.fromEntries(rows.map(d => [d.id, d.fields.map(f => f.name)]));
  const journal = createJournal({ scope: 'preview' });
  return createCatalog({
    version, datasets: rows, edges,
    authorize: () => ({ grants }),
    allowRow: () => true,
    audit: (_ctx, event) => journal.append(event),
  });
}
