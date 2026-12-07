// Fetch a playlist and print the parsed structure:
//   npm run hls -- <playlist-url>
import { parsePlaylist } from './core/hls/parser.js';
import { DEFAULT_USER_AGENT } from './core/probe.js';

const url = process.argv[2];
if (!url) {
  console.error('usage: node src/hls-cli.js <playlist-url>');
  process.exit(2);
}

try {
  const response = await fetch(url, {
    headers: { 'User-Agent': DEFAULT_USER_AGENT, Accept: '*/*' },
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const text = await response.text();
  const parsed = parsePlaylist(text, response.url || url);
  console.log(JSON.stringify(parsed, null, 2));
} catch (error) {
  console.error('hls parse failed:', error?.message ?? error);
  process.exit(1);
}
