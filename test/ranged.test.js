import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { downloadRanged, planSegments } from '../src/core/download/ranged.js';

// Deterministic 1 MiB payload.
const PAYLOAD = Buffer.alloc(1024 * 1024);
for (let i = 0; i < PAYLOAD.length; i += 1) PAYLOAD[i] = i % 251;

async function startServer(handler) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return { server, base: `http://127.0.0.1:${port}` };
}

async function tempFile(t) {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'grabber-test-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));
  return path.join(dir, 'out.bin');
}

function rangeHandler(payload, options = {}) {
  const { ignoreRange = false, wrongRange = false, etag = '"v1"' } = options;

  return (req, res) => {
    if (ignoreRange) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
        ETag: etag,
      });
      res.end(payload);
      return;
    }

    const range = req.headers.range;
    if (!range) {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': payload.length,
        ETag: etag,
      });
      res.end(payload);
      return;
    }

    const match = /bytes=(\d+)-(\d*)/.exec(range);
    if (!match) {
      res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
      res.end();
      return;
    }

    const start = Number(match[1]);
    const finalEnd = Math.min(
      match[2] ? Number(match[2]) : payload.length - 1,
      payload.length - 1,
    );

    if (start >= payload.length) {
      res.writeHead(416, { 'Content-Range': `bytes */${payload.length}` });
      res.end();
      return;
    }

    const slice = payload.subarray(start, finalEnd + 1);
    const reportedStart = wrongRange ? start + 1 : start;

    res.writeHead(206, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': slice.length,
      'Accept-Ranges': 'bytes',
      'Content-Range': `bytes ${reportedStart}-${finalEnd}/${payload.length}`,
      ETag: etag,
    });
    res.end(slice);
  };
}

test('plans contiguous, non-overlapping byte ranges', () => {
  const segments = planSegments(1024 * 1024, 4);
  assert.equal(segments[0].start, 0);
  assert.equal(segments.at(-1).end, 1024 * 1024 - 1);
  for (let i = 1; i < segments.length; i += 1) {
    assert.equal(segments[i].start, segments[i - 1].end + 1);
  }
  for (const segment of segments) {
    assert.equal(segment.length, segment.end - segment.start + 1);
    assert.equal(segment.downloaded, 0);
  }
});

test('does not split tiny files', () => {
  assert.equal(planSegments(1000, 4).length, 1);
});

test('downloads a file in parallel byte ranges', async (t) => {
  const { server, base } = await startServer(rangeHandler(PAYLOAD));
  t.after(() => server.close());

  const dest = await tempFile(t);
  const result = await downloadRanged(`${base}/file.bin`, dest, {
    connections: 4,
  });

  const actual = await fsp.readFile(dest);
  assert.equal(actual.length, PAYLOAD.length);
  assert.ok(actual.equals(PAYLOAD), 'downloaded bytes differ from source');
  assert.equal(result.singleStream, false);
  assert.ok(result.segments >= 2, 'expected multiple segments');
  await assert.rejects(fsp.access(`${dest}.part.json`), 'state file should be removed');
});

test('falls back to a single stream when the server ignores Range', async (t) => {
  const { server, base } = await startServer(
    rangeHandler(PAYLOAD, { ignoreRange: true }),
  );
  t.after(() => server.close());

  const dest = await tempFile(t);
  const result = await downloadRanged(`${base}/file.bin`, dest, {
    connections: 4,
  });

  const actual = await fsp.readFile(dest);
  assert.ok(actual.equals(PAYLOAD));
  assert.equal(result.singleStream, true);
});

test('resumes from persisted progress', async (t) => {
  const { server, base } = await startServer(rangeHandler(PAYLOAD));
  t.after(() => server.close());

  const dest = await tempFile(t);
  const url = `${base}/file.bin`;
  const total = PAYLOAD.length;
  const segments = planSegments(total, 4);

  // Pre-fill the first half of every segment and persist matching state.
  const handle = await fsp.open(dest, 'w+');
  try {
    for (const segment of segments) {
      const half = Math.floor(segment.length / 2);
      segment.downloaded = half;
      if (half > 0) {
        await handle.write(PAYLOAD, segment.start, half, segment.start);
      }
    }
  } finally {
    await handle.close();
  }

  const state = {
    url,
    total,
    etag: '"v1"',
    lastModified: null,
    segments: segments.map((s) => ({
      start: s.start,
      end: s.end,
      downloaded: s.downloaded,
    })),
  };
  await fsp.writeFile(`${dest}.part.json`, JSON.stringify(state));

  const result = await downloadRanged(url, dest, { connections: 4 });

  const actual = await fsp.readFile(dest);
  assert.ok(actual.equals(PAYLOAD), 'resumed file differs from source');
  assert.equal(result.resumed, true);
});

test('rejects a mismatched Content-Range', async (t) => {
  const { server, base } = await startServer(
    rangeHandler(PAYLOAD, { wrongRange: true }),
  );
  t.after(() => server.close());

  const dest = await tempFile(t);
  await assert.rejects(
    downloadRanged(`${base}/file.bin`, dest, { connections: 4, retries: 0 }),
    /Content-Range mismatch/,
  );
});

test('does not time out while streaming a slow body', async (t) => {
  // Headers arrive immediately, but the body takes ~500ms — longer than the
  // configured 200ms. The timeout must only cover connection + headers.
  const slow = Buffer.alloc(64 * 1024, 7);
  const step = 16 * 1024;

  const { server, base } = await startServer((_req, res) => {
    res.on('error', () => {});
    res.writeHead(200, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': slow.length,
    });
    let offset = 0;
    const timer = setInterval(() => {
      if (res.destroyed) {
        clearInterval(timer);
        return;
      }
      res.write(slow.subarray(offset, offset + step));
      offset += step;
      if (offset >= slow.length) {
        clearInterval(timer);
        res.end();
      }
    }, 120);
    res.on('close', () => clearInterval(timer));
  });
  t.after(() => server.close());

  const dest = await tempFile(t);
  const result = await downloadRanged(`${base}/slow.bin`, dest, {
    timeoutMs: 200,
    retries: 0,
  });

  const actual = await fsp.readFile(dest);
  assert.ok(actual.equals(slow), 'slow body was truncated');
  assert.equal(result.singleStream, true);
});

test('uses the injected fetch implementation', async (t) => {
  const { server, base } = await startServer(rangeHandler(PAYLOAD));
  t.after(() => server.close());

  const dest = await tempFile(t);
  const calls = [];
  const injectedFetch = (url, init) => {
    calls.push(url);
    return fetch(url, init);
  };

  await downloadRanged(`${base}/file.bin`, dest, {
    fetch: injectedFetch,
    connections: 2,
  });

  assert.ok(calls.length >= 2, 'expected the injected fetch to be used');
  assert.ok(calls.every((url) => url === `${base}/file.bin`));
});
