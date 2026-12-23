import assert from 'node:assert/strict';
import test from 'node:test';
import { isJobValue, runJob } from '../backend/src/jobs/transform.mjs';

function makeJob() {
  const field = (table, as, type = 'string') => ({ id: table + '-' + as, as, type, required: true });
  const inputs = [
    { id: 'links', key: ['id'], fields: [field('links', 'id'), field('links', 'color')] },
    { id: 'colors', key: ['color'], fields: [field('colors', 'color'), field('colors', 'label')] },
  ];
  const nodes = inputs.flatMap(({ id, fields }) => fields.map((f) => ({
    layer: 'physical', system: 'sample', sourceId: 'example', table: id, id: f.id,
    name: f.as, excluded: false, usage: 'sample',
  })));
  const catalog = { version: 'a'.repeat(64), nodes };
  const contract = {
    id: 'combine', version: catalog.version, inputs,
    joins: [{ input: 'colors', on: [{ left: 'links.color', right: 'colors.color' }] }],
    columns: [{ name: 'id', from: 'links.id' }, { name: 'label', from: 'colors.label' }],
  };
  return {
    catalog, contract,
    inputs: {
      links: [
        { id: 'one', color: 'a' },
        { id: 'two', color: 'b' },
        { id: 'three', color: 'c' },
        { id: 'four', color: 'd' },
      ],
      colors: [
        { color: 'a', label: 'green' }, { color: 'b', label: 'blue' },
        { color: 'b', label: '' }, { color: 'd', label: 3 },
      ],
    },
  };
}

test('a broken duplicate cannot turn another row into an apparent unique match', () => {
  const result = runJob(makeJob());
  assert.deepEqual(result.rows, [{ id: 'one', label: 'green' }]);
  assert.deepEqual(result.summary, { inputRows: 8, outputRows: 1, rejectedRows: 6 });
  assert.deepEqual(result.rejected.map(({ code }) => code), [
    'DUPLICATE_KEY', 'DUPLICATE_KEY', 'INVALID_TYPE', 'AMBIGUOUS_MATCH', 'NO_MATCH', 'INVALID_MATCH',
  ]);
  assert.deepEqual(result.lineage.rows, [{ row: 1, sources: { links: 1, colors: 1 } }]);
  assert.deepEqual(result.lineage.joins[0].on, [{ leftFieldId: 'links-color', rightFieldId: 'colors-color' }]);
  assert.equal(result.lineage.columns[1].fieldId, 'colors-label');
});

test('catalog drift, incomplete keys and ambiguous field identities fail before processing', () => {
  const job = makeJob();
  const fail = (code) => assert.throws(() => runJob(job), { code });
  job.catalog.version = 'b'.repeat(64);
  fail('JOB_VERSION');
  job.catalog.version = job.contract.version;
  job.catalog.nodes[0].excluded = true;
  fail('JOB_FIELD');
  job.catalog.nodes[0].excluded = false;
  job.catalog.nodes.push(job.catalog.nodes[0]);
  fail('JOB_FIELD');
  job.catalog.nodes.pop();
  job.contract.inputs[1].key.push('label');
  fail('JOB_JOIN');
  job.contract.inputs[1].key.pop();
  job.contract.inputs[1].fields[0].type = 'number';
  fail('JOB_JOIN');
  job.contract.inputs[1].fields[0].type = 'string';
  job.contract.columns[0].name = 'constructor';
  fail('JOB_CONTRACT');
});

test('date and number validation rejects normalization and unsafe integers', () => {
  assert.equal(isJobValue('2024-02-29', 'date'), true);
  assert.equal(isJobValue('2025-02-29', 'date'), false);
  assert.equal(isJobValue(Number.MAX_SAFE_INTEGER + 1, 'number'), false);
});
