export function requiredChecks(fields, rows) {
  const checks = fields.filter(field => field.required).map(({ name }) => {
    let failed = 0;
    for (const row of rows) {
      const value = row[name];
      if (value == null || (typeof value === 'string' && !value.trim())) failed++;
    }
    return { name, failed, total: rows.length };
  });
  return { checks };
}
