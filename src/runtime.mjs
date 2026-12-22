// Fail before testing import.meta.main. Older Node versions silently skip that entry point.
const [major, minor] = process.versions.node.split('.').map(Number);
if (!(major > 24 || (major === 24 && minor >= 4)) || typeof import.meta.main !== 'boolean') {
  throw new Error('Node.js >=24.4.0 is required');
}
