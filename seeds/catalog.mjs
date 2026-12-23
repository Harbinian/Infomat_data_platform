// Deterministic examples. No access to environment variables or external systems.
const areas = ['东区', '南区', '西区', '北区'];
const readings = Array.from({ length: 36 }, (_, index) => ({
  sample: 'S' + String(index + 1).padStart(3, '0'),
  area: areas[index % areas.length],
  value: index % 13 ? 10 + (index * 7) % 31 : null,
}));
const valid = readings.filter(row => row.value !== null);
const aggregates = areas.map(area => {
  const rows = valid.filter(row => row.area === area);
  return { area, count: rows.length, sum: rows.reduce((n, row) => n + row.value, 0) };
});
const fields = [
  { name: 'sample', label: '样本编号', required: true },
  { name: 'area', label: '分区', required: true },
  { name: 'value', label: '测量值', required: true },
];
export const datasets = [
  { id: 'samples', label: '原始样本', description: '合成测量记录，保留缺失值用于检查。', fields, rows: readings },
  { id: 'valid', label: '有效样本', description: '按编号保留测量值完整的样本。', fields, rows: valid },
  { id: 'summary', label: '分区汇总', description: '按分区统计有效样本数量及测量值合计。', fields: [
    fields[1], { name: 'count', label: '样本数', required: true }, { name: 'sum', label: '合计', required: true },
  ], rows: aggregates },
];
export const edges = [{ from: 'samples', to: 'valid' }, { from: 'valid', to: 'summary' }];
