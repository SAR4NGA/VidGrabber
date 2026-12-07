import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MediaKind,
  classify,
  filenameFromDisposition,
  guessNameFromUrl,
  kindFromContentType,
  sniffHead,
} from '../src/core/model.js';

const buf = (text) => Buffer.from(text, 'latin1');

test('sniffs an HLS playlist', () => {
  assert.equal(sniffHead(buf('#EXTM3U\n#EXT-X-VERSION:3\n')), MediaKind.HLS);
});

test('sniffs a DASH manifest', () => {
  const head = buf('<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011"/>');
  assert.equal(sniffHead(head), MediaKind.DASH);
});

test('sniffs WebVTT and ASS subtitles', () => {
  assert.equal(sniffHead(buf('WEBVTT\n\n00:00.000 --> 00:01.000\nhi\n')), MediaKind.SUBTITLE);
  assert.equal(sniffHead(buf('[Script Info]\nScriptType: v4.00+\n')), MediaKind.SUBTITLE);
});

test('sniffs ISO BMFF (MP4) by ftyp box', () => {
  const head = Buffer.alloc(16);
  head.writeUInt32BE(24, 0);
  head.write('ftypisom', 4, 'latin1');
  assert.equal(sniffHead(head), MediaKind.MP4);
});

test('sniffs MPEG-TS sync byte', () => {
  const head = Buffer.alloc(200);
  head[0] = 0x47;
  head[188] = 0x47;
  assert.equal(sniffHead(head), MediaKind.TS);
});

test('identifies HTML pages', () => {
  assert.equal(sniffHead(buf('<!doctype html><html><body>x</body></html>')), MediaKind.PAGE);
});

test('stream signature beats a generic content type', () => {
  const result = classify({
    contentType: 'text/html',
    head: buf('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1\n'),
    url: 'https://example.com/secret',
  });
  assert.deepEqual(result, { kind: MediaKind.HLS, source: 'sniff' });
});

test('falls back to content type, then extension', () => {
  assert.deepEqual(
    classify({ contentType: 'video/mp4', head: Buffer.alloc(0), url: 'https://x/y' }),
    { kind: MediaKind.MP4, source: 'content-type' },
  );
  assert.deepEqual(
    classify({ contentType: '', head: Buffer.alloc(0), url: 'https://x/a.m3u8?t=1' }),
    { kind: MediaKind.HLS, source: 'extension' },
  );
});

test('maps content types', () => {
  assert.equal(kindFromContentType('video/mp4; codecs="avc1"'), MediaKind.MP4);
  assert.equal(kindFromContentType('application/vnd.apple.mpegurl'), MediaKind.HLS);
  assert.equal(kindFromContentType('application/dash+xml'), MediaKind.DASH);
  assert.equal(kindFromContentType('application/octet-stream'), null);
});

test('parses Content-Disposition filenames', () => {
  assert.equal(
    filenameFromDisposition('attachment; filename="movie.mp4"'),
    'movie.mp4',
  );
  assert.equal(
    filenameFromDisposition("inline; filename*=UTF-8''na%C3%AFve%20clip.mp4"),
    'na\u00efve clip.mp4',
  );
});

test('derives a name from the URL path', () => {
  assert.equal(guessNameFromUrl('https://x/a/b/clip.mp4?sig=1#t=2'), 'clip.mp4');
  assert.equal(guessNameFromUrl('https://x/'), 'download');
});
