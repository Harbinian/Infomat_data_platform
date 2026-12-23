// Walk upstream and downstream separately. Changing direction at a shared input
// would return unrelated consumers. A hidden node must never bridge two paths.
export function trace(edges, root, grants) {
  const visible = edges.filter(({ from, to }) => grants.has(from) && grants.has(to));
  const found = new Set();
  for (const [start, end] of [['from', 'to'], ['to', 'from']]) {
    const adjacency = new Map();
    for (const edge of visible) {
      if (!adjacency.has(edge[start])) adjacency.set(edge[start], []);
      adjacency.get(edge[start]).push(edge);
    }
    const visited = new Set([root]);
    for (const id of visited) {
      for (const edge of adjacency.get(id) ?? []) {
        found.add(edge);
        visited.add(edge[end]);
      }
    }
  }
  return { edges: visible.filter(edge => found.has(edge)).map(edge => ({ ...edge })) };
}
