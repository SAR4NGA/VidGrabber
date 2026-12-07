# PC Grabber (clean-room)

Windows desktop clone of 1DM's video Grabber, built from a clean-room
analysis of its behaviour. **MP4 + HLS first.**

## Status

Runnable desktop app: **Electron shell** (embedded browser + capture list) on
top of the **probe/classifier**, **ranged multi-part downloader**, and
**HLS downloader** (master → variant → segments, AES-128, init + byte-range).

```
app/
  src/core/model.js              classification + sniffing + filename helpers
  src/core/probe.js              ranged fetch, prefix read, result assembly
  src/core/download/ranged.js    parallel ranges, resume, single-stream fallback
  src/core/hls/                  master + media playlist parsers
  src/core/download/hls.js       variant selection, segments, AES-128, concat
  src/core/scrape.js             page HTML → media URL extraction
  src/main/index.js              Electron main: WebContentsView, capture, IPC
  src/main/limits.js             FIFO semaphore bounding concurrent downloads
  src/main/preload.cjs           `window.grabber` context bridge
  src/renderer/                  sidebar UI (index.html, styles.css, app.js)
  src/cli.js                     `npm run probe -- <url>`
  src/download-cli.js            `npm run download -- <url> <dest>`
  src/hls-cli.js                 `npm run hls -- <playlist-url>`
  src/hls-download-cli.js        `npm run hls-download -- <url> <dest> [variant]`
  test/                          node:test unit tests
```

The download core is zero-dependency ESM with JSDoc types; only the Electron
shell adds a dependency. Keeping the core dependency-free means it runs on the
installed Node with no build step.

## Run the app

```powershell
cd app
npm install        # Electron (dev dependency)
npm start          # launch the desktop app
npm run smoke      # headless boot check: prints SMOKE_OK {...}
npm test           # 34 unit tests
```

## Try the CLIs

```powershell
npm run probe -- https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
npm run probe -- https://samplelib.com/mp4/sample-5s.mp4
npm run download -- https://samplelib.com/mp4/sample-5s.mp4 ..\work\downloads\sample.mp4
npm run hls -- https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8
npm run hls-download -- https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8 ..\work\downloads\out.ts 1
```

The probe prints JSON such as:

```json
{
  "kind": "hls",
  "kindSource": "sniff",
  "isStream": true,
  "contentType": "audio/mpegurl",
  "sizeBytes": 752,
  "acceptRanges": true,
  "filename": "x36xhzz.m3u8"
}
```

## Design notes

- **Bytes beat extensions.** `classify()` gives HLS/DASH/subtitle/HTML signatures
  priority over content type, then content type, then extension. This mirrors
  1DM's probe (`wn0`) and is why `.m3u8` served as `text/html` still resolves.
- **Range probe.** Every probe sends `Range: bytes=0-` and
  `Accept-Encoding: identity`. A `206` counts as range support even when
  `Accept-Ranges` is missing.
- **Headless core.** `src/core/*` has no Electron or DOM imports, so it stays
  unit-testable and could later be reused by a browser extension.
- **Size.** `Content-Range` total wins over `Content-Length` (the latter is the
  returned slice for a `206`).
- **Downloader validation.** Multi-part mode verifies every `206` has a
  `Content-Range` starting at the requested offset and a matching total. A `200`
  reply to a ranged request trips `RangeNotSupportedError`, which aborts the
  workers, truncates the file, and restarts as a single stream.
- **Resume.** Progress is written to `<dest>.part.json` (atomic-enough, best
  effort) with URL, total, ETag/Last-Modified, and per-segment offsets. A
  resumed job only proceeds when those validators still match; otherwise it
  restarts. The state file is deleted on success.
- **No over-splitting.** `planSegments` refuses to split files below 128 KiB per
  worker, so tiny files use one connection.
- **HLS variant choice.** `downloadHls` accepts a variant index, an object, or a
  selector function; the default picks the highest `BANDWIDTH`.
- **AES-128.** Keys are fetched once and cached; the IV comes from the `IV`
  attribute when present, otherwise from the media sequence number as a 128-bit
  big-endian integer. Decryption uses `aes-128-cbc` per segment, then padding is
  removed. Non-`identity` key formats (DRM) are rejected.
- **Init + byte range.** `#EXT-X-MAP` is fetched first and written before the
  media segments. `#EXT-X-BYTERANGE` segments are fetched with `Range` and
  validated; a `200` reply is sliced locally.
- **HLS resume.** Segments are written to `<dest>.parts/NNNNNN.part` via a temp
  file + rename, and a `<dest>.parts.json` manifest records the playlist,
  variant, init segment, and each segment's URI/byte-range/key. A restart reuses
  parts only when the manifest still matches, so a changed playlist starts
  clean. Resume state is deleted only after the final file is written.
- **Concatenation, not muxing.** MPEG-TS and fragmented-MP4 segments are
  byte-concatenable, so single-track output needs no ffmpeg. Split audio/video
  and transcoding are the remaining muxing case.
- **Embedded browser.** Electron 45 no longer upgrades `<webview>`, so the page
  lives in a `WebContentsView` owned by the main process. The renderer is a
  sidebar only; navigation (`browse`/`back`/`forward`/`reload`) and URL updates
  cross the `window.grabber` preload bridge. The view is inset by
  `SIDEBAR_WIDTH` (420 px) to match the sidebar CSS.
- **Capture.** `session.webRequest.onHeadersReceived` watches the `persist:grab`
  partition and forwards requests whose path, resource type, or content type
  looks like media. Detecting on headers (not completion) catches long or live
  streams immediately; `.ts`/`.m4s` segments, HLS init segments (`init-*.mp4`),
  and known ad-network creatives are skipped so the real stream isn't buried.
  Results are de-duplicated and probed before they appear; a candidate whose
  probe comes back non-OK (for example an expired signed URL) is dropped rather
  than offered as a dead link.
- **Session networking.** Probe, variant, scrape, and download requests go
  through `session.fetch`, i.e. Chromium's network stack with the browser's
  cookies, HTTP/2, and TLS behaviour, plus a Referer and Origin from the page.
  This matters: some CDNs reject Node's `fetch` for signed media URLs (410) while
  accepting the identical request from the browser session.
- **Header-only timeouts.** Request timeouts cover connection and response
  headers, then are cleared, so a large or slow body is never aborted just
  because it takes longer than the timeout. A genuinely slow handshake still
  fails and retries.
- **Master vs media.** The probe reports `hlsType` from the playlist prefix, so
  the UI only requests variants for master playlists instead of refetching every
  media playlist (which caused spurious 410s).
- **Context isolation.** The renderer has no Node access; the preload exposes
  only the specific IPC calls. The embedded page runs `sandbox: true` with
  `nodeIntegration: false`.
- **Variant picker.** For master playlists the renderer asks the main process
  for `listVariants`, then shows a quality `<select>` per HLS item (resolution
  and bitrate). The default is the highest bandwidth; the chosen index is passed
  to `downloadHls`. Media playlists show no selector.
- **Batch + queue.** Each result has a checkbox; "Select all" toggles ready
  items and "Download selected" asks for a folder, then auto-names files with
  collision suffixes (`clip (1).mp4`). The main process runs at most three
  downloads at once via a FIFO semaphore (`src/main/limits.js`); the rest wait
  and are marked `queued` in the UI.

## Roadmap

1. ✅ probe + classify
2. ✅ ranged multi-part MP4 downloader (resume, `206` / `Content-Range` validation)
3. ✅ HLS master parse → variant list
4. ✅ HLS media parse → segment download (unencrypted)
5. ✅ AES-128 key fetch / decrypt
6. ✅ `#EXT-X-MAP` + `#EXT-X-BYTERANGE`
7. ⬜ split audio/video + mux (static `ffmpeg.exe`)
8. ✅ Electron shell: `WebContentsView` browser, `session.webRequest` capture, sidebar UI
9. ✅ HLS variant picker
10. ✅ HLS resume-on-restart (parts + manifest)
11. ✅ sidebar filter / search
12. ✅ multi-select + folder batch + concurrency queue

## Non-goals (initial)

DRM, paid-feature bypass, `blob:`/MSE capture, torrents, documents.
DASH is detected but refused with a clear message.
