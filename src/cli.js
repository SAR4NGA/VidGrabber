// Minimal harness for the probe: `npm run probe -- <url>`
import { probe } from './core/probe.js';

const url = process.argv[2];
if (!url) {
  console.error('usage: node src/cli.js <url>');
  process.exit(2);
}

try {
  const result = await probe(url);
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
} catch (error) {
  console.error('probe failed:', error?.message ?? error);
  process.exit(1);
}
