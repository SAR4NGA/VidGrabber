// Ranged download harness: `npm run download -- <url> <dest>`
import path from 'node:path';
import { downloadRanged } from './core/download/ranged.js';

const url = process.argv[2];
const dest = process.argv[3];
if (!url || !dest) {
  console.error('usage: node src/download-cli.js <url> <dest>');
  process.exit(2);
}

let lastLine = '';

try {
  const result = await downloadRanged(url, path.resolve(dest), {
    connections: 4,
    onProgress: (progress) => {
      const percent =
        progress.percent != null
          ? `${(progress.percent * 100).toFixed(1)}%`
          : `${progress.downloaded} B`;
      const speed = `${(progress.bytesPerSecond / 1048576).toFixed(2)} MB/s`;
      const total = progress.total ?? '?';
      const line = `${percent}  ${speed}  ${progress.downloaded}/${total}`;
      if (line !== lastLine) {
        process.stdout.write(`\r${line.padEnd(64)}`);
        lastLine = line;
      }
    },
  });

  process.stdout.write('\n');
  console.log(
    `done: ${result.path} (${result.bytes} bytes, ` +
      `${result.segments} segment(s), singleStream=${result.singleStream}, ` +
      `resumed=${result.resumed})`,
  );
} catch (error) {
  process.stdout.write('\n');
  console.error('download failed:', error?.message ?? error);
  process.exit(1);
}
