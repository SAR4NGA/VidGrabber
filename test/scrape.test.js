import test from 'node:test';
import assert from 'node:assert/strict';

import { extractMediaUrls } from '../src/core/scrape.js';

test('extracts absolute and relative media links', () => {
  const html = `<video><source src="/v/clip.mp4" type="video/mp4"></video>
    <a href="https://cdn.example.com/a/b.m3u8?x=1">hls</a>
    <a href="/page.html">not media</a>
    <script>var u="https:\\/\\/cdn.example.com\\/seg\\/play.m3u8";</script>`;

  const urls = extractMediaUrls(html, 'https://example.com/watch');

  assert.ok(urls.includes('https://example.com/v/clip.mp4'));
  assert.ok(urls.includes('https://cdn.example.com/a/b.m3u8?x=1'));
  assert.ok(urls.includes('https://cdn.example.com/seg/play.m3u8'));
  assert.ok(!urls.some((url) => url.endsWith('page.html')));
});

test('ignores data/blob/javascript links and duplicates', () => {
  const html = `
    <img src="data:image/png;base64,AAAA">
    <a href="blob:https://example.com/123">blob</a>
    <a href="javascript:void(0)">js</a>
    <source src="/same.mp4"><source src="/same.mp4">`;

  const urls = extractMediaUrls(html, 'https://example.com/');
  assert.deepEqual(urls, ['https://example.com/same.mp4']);
});
