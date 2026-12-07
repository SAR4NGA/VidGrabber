import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { downloadHls } from '../src/core/download/hls.js';

async function startServer(routes) {
  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    const entry = routes[pathname];
    if (entry == null) {
      res.writeHead(404);
      res.end('not found');
      return;
    }

    const body = Buffer.isBuffer(entry) ? entry : Buffer.from(entry);

    if (pathname.endsWith('.m3u8')) {
      res.writeHead(200, {
        'Content-Type': 'application/vnd.apple.mpegurl',
        'Content-Length': body.length,
      });
      res.end(body);
      return;
    }

    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, { 'Content-Length': body.length });
      res.end(body);
      return;
    }

    const match = /bytes=(\d+)-(\d*)/.exec(range);
    const start = Number(match[1]);
    const end = match[2]
      ? Math.min(Number(match[2]), body.length - 1)
      : body.length - 1;
    const slice = body.subarray(start, end + 1);

    res.writeHead(206, {
      'Content-Length': slice.length,
      'Content-Range': `bytes ${start}-${end}/${body.length}`,
      'Accept-Ranges': 'bytes',
    });
    res.end(slice);
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

async function tempFile(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'grabber-hls-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'out.bin');
}

test('downloads master -> media with an init segment', async (t) => {
  const INIT = Buffer.from('INIT-HEADER');
  const SEG0 = Buffer.from('SEGMENT-0-DATA');
  const SEG1 = Buffer.from('SEGMENT-1-DATA-LONGER');
  const SEG2 = Buffer.from('SEG-2');

  const master =
    '#EXTM3U\n' +
    '#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=640x360\n' +
    'media.m3u8\n';
  const media =
    '#EXTM3U\n' +
    '#EXT-X-TARGETDURATION:4\n' +
    '#EXT-X-MEDIA-SEQUENCE:0\n' +
    '#EXT-X-MAP:URI="init.mp4"\n' +
    '#EXTINF:4,\nseg0.m4s\n' +
    '#EXTINF:4,\nseg1.m4s\n' +
    '#EXTINF:4,\nseg2.m4s\n' +
    '#EXT-X-ENDLIST\n';

  const { server, base } = await startServer({
    '/master.m3u8': master,
    '/media.m3u8': media,
    '/init.mp4': INIT,
    '/seg0.m4s': SEG0,
    '/seg1.m4s': SEG1,
    '/seg2.m4s': SEG2,
  });
  t.after(() => server.close());

  const dest = await tempFile(t);
  const result = await downloadHls(`${base}/master.m3u8`, dest, {
    connections: 3,
  });

  const expected = Buffer.concat([INIT, SEG0, SEG1, SEG2]);
  assert.ok((await fsp.readFile(dest)).equals(expected));
  assert.equal(result.segments, 3);
  assert.equal(result.encrypted, false);
  assert.deepEqual(result.variant.resolution, { width: 640, height: 360 });
});

test('decrypts AES-128 segments using the media sequence IV', async (t) => {
  const key = Buffer.from('000102030405060708090a0b0c0d0e0f', 'hex');
  const PLAIN0 = Buffer.from('hello encrypted segment zero');
  const PLAIN1 = Buffer.from('and the second one, a bit longer');

  const ivFor = (sequence) => {
    const iv = Buffer.alloc(16);
    iv.writeBigUInt64BE(BigInt(sequence), 8);
    return iv;
  };
  const encrypt = (plain, iv) => {
    const cipher = crypto.createCipheriv('aes-128-cbc', key, iv);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
  };

  const media =
    '#EXTM3U\n' +
    '#EXT-X-TARGETDURATION:4\n' +
    '#EXT-X-MEDIA-SEQUENCE:7\n' +
    '#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n' +
    '#EXTINF:4,\neseg0.bin\n' +
    '#EXTINF:4,\neseg1.bin\n' +
    '#EXT-X-ENDLIST\n';

  const { server, base } = await startServer({
    '/media.m3u8': media,
    '/key.bin': key,
    '/eseg0.bin': encrypt(PLAIN0, ivFor(7)),
    '/eseg1.bin': encrypt(PLAIN1, ivFor(8)),
  });
  t.after(() => server.close());

  const dest = await tempFile(t);
  const result = await downloadHls(`${base}/media.m3u8`, dest, {
    connections: 2,
  });

  assert.ok((await fsp.readFile(dest)).equals(Buffer.concat([PLAIN0, PLAIN1])));
  assert.equal(result.encrypted, true);
});

test('honours #EXT-X-BYTERANGE segments sharing one resource', async (t) => {
  const INIT = Buffer.from('INIT2');
  const COMBINED = Buffer.from('0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ');
  const LEN0 = 10;
  const LEN1 = 15;

  const media =
    '#EXTM3U\n' +
    '#EXT-X-MAP:URI="init2.mp4"\n' +
    `#EXTINF:4,\n#EXT-X-BYTERANGE:${LEN0}@0\ncombined.bin\n` +
    `#EXTINF:4,\n#EXT-X-BYTERANGE:${LEN1}@${LEN0}\ncombined.bin\n` +
    '#EXT-X-ENDLIST\n';

  const { server, base } = await startServer({
    '/media.m3u8': media,
    '/init2.mp4': INIT,
    '/combined.bin': COMBINED,
  });
  t.after(() => server.close());

  const dest = await tempFile(t);
  await downloadHls(`${base}/media.m3u8`, dest, { connections: 2 });

  const expected = Buffer.concat([
    INIT,
    COMBINED.subarray(0, LEN0),
    COMBINED.subarray(LEN0, LEN0 + LEN1),
  ]);
  assert.ok((await fsp.readFile(dest)).equals(expected));
});

test('resumes an interrupted download without refetching done segments', async (t) => {
  const SEGMENTS = [
    Buffer.from('segment-zero'),
    Buffer.from('segment-one-is-longer'),
    Buffer.from('seg2'),
  ];
  const media =
    '#EXTM3U\n' +
    '#EXT-X-TARGETDURATION:4\n' +
    SEGMENTS.map((_, i) => `#EXTINF:4,\nseg${i}.bin\n`).join('') +
    '#EXT-X-ENDLIST\n';

  const counts = { '/seg0.bin': 0, '/seg1.bin': 0, '/seg2.bin': 0 };
  const failing = new Set(['/seg1.bin']);

  const server = http.createServer((req, res) => {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname === '/media.m3u8') {
      res.writeHead(200, { 'Content-Type': 'application/vnd.apple.mpegurl' });
      res.end(media);
      return;
    }
    const index = ['/seg0.bin', '/seg1.bin', '/seg2.bin'].indexOf(pathname);
    if (index < 0) {
      res.writeHead(404);
      res.end();
      return;
    }
    counts[pathname] += 1;
    if (failing.has(pathname)) {
      res.writeHead(500);
      res.end('boom');
      return;
    }
    res.writeHead(200, { 'Content-Length': SEGMENTS[index].length });
    res.end(SEGMENTS[index]);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => server.close());
  const base = `http://127.0.0.1:${server.address().port}`;

  const dest = await tempFile(t);
  const url = `${base}/media.m3u8`;

  // First attempt: seg0 succeeds, seg1 fails, the run aborts.
  await assert.rejects(
    downloadHls(url, dest, { connections: 1, retries: 0 }),
    /HTTP 500/,
  );
  assert.equal(counts['/seg0.bin'], 1);
  assert.ok(
    await fsp
      .stat(`${dest}.parts/000000.part`)
      .then(() => true)
      .catch(() => false),
    'completed segment part should be kept for resume',
  );

  // Second attempt: seg1 recovers; seg0 must not be fetched again.
  failing.clear();
  const result = await downloadHls(url, dest, {
    connections: 2,
    retries: 0,
  });

  assert.equal(result.resumed, true);
  assert.equal(counts['/seg0.bin'], 1, 'seg0 should be reused, not refetched');
  assert.ok((await fsp.readFile(dest)).equals(Buffer.concat(SEGMENTS)));
  await assert.rejects(fsp.access(`${dest}.parts`), 'parts dir should be gone');
  await assert.rejects(
    fsp.access(`${dest}.parts.json`),
    'manifest should be gone',
  );
});
