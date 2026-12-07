// HLS download harness: `npm run hls-download -- <playlist-url> <dest> [variantIndex]`
import path from 'node:path';
import { downloadHls } from './core/download/hls.js';

const url = process.argv[2];
const dest = process.argv[3];
const variantArg = process.argv[4];

if (!url || !dest) {
  console.error(
    'usage: node src/hls-download-cli.js <playlist-url> <dest> [variantIndex]',
  );
  process.exit(2);
}

const variant = variantArg != null ? Number(variantArg) : undefined;
let last = '';

try {
  const result = await downloadHls(url, path.resolve(dest), {
    connections: 4,
    variant,
    onProgress: (progress) => {
      const percent =
        progress.percent != null
          ? `${(progress.percent * 100).toFixed(1)}%`
          : `${progress.segmentsDone}`;
      const line = `${percent}  segments ${progress.segmentsDone}/${progress.segmentsTotal}  ${progress.downloaded} B`;
      if (line !== last) {
        process.stdout.write(`\r${line.padEnd(64)}`);
        last = line;
      }
    },
  });

  process.stdout.write('\n');
  const resolution = result.variant?.resolution
    ? `${result.variant.resolution.width}x${result.variant.resolution.height}`
    : 'n/a';
  console.log(
    `done: ${result.path} (${result.bytes} B downloaded, ` +
      `${result.segments} segments, encrypted=${result.encrypted}, ` +
      `resolution=${resolution})`,
  );
  if (result.audioUri) console.log(`separate audio track: ${result.audioUri}`);
} catch (error) {
  process.stdout.write('\n');
  console.error('hls download failed:', error?.message ?? error);
  process.exit(1);
}
