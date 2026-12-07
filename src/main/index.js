// Electron main process: window, embedded browser (WebContentsView), network
// capture, and the bridge between the renderer UI and the headless core.

import {
  app,
  BrowserWindow,
  WebContentsView,
  clipboard,
  dialog,
  ipcMain,
  session,
  shell,
} from 'electron';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

import { DEFAULT_USER_AGENT, probe } from '../core/probe.js';
import { downloadRanged } from '../core/download/ranged.js';
import { downloadHls } from '../core/download/hls.js';
import { extractMediaUrls } from '../core/scrape.js';
import { listVariants } from '../core/hls/parser.js';
import { createSemaphore } from './limits.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const PARTITION = 'persist:grab';
const SMOKE = process.argv.includes('--smoke');
const SIDEBAR_WIDTH = 420;

// Ad networks inject their own small MP4 creatives; hiding them keeps the real
// stream visible instead of buried under a dozen banners.
const AD_HOST =
  /(?:^|\.)(?:adtng|trafficjunky|exoclick|juicyads|popads|popcash|tsyndicate|adsterra|propellerads|adnium|doubleclick|googlesyndication|googleadservices)\./i;
// HLS init segments (#EXT-X-MAP) are fetched as init-*.mp4 but are not videos.
const INIT_SEGMENT_PATH = /(?:^|\/)init[-_][^/]*\.(?:mp4|m4s)$/i;

// Present a clean Chrome user agent everywhere. The default Electron UA
// advertises "Electron/x.y.z", which some sites refuse to serve.
app.userAgentFallback = DEFAULT_USER_AGENT;

const MEDIA_PATH =
  /\.(m3u8|mpd|mp4|m4v|mov|webm|ts|m2ts|m4s|mp3|m4a|aac|flac|ogg|opus|wav|vtt|ass|srt)$/i;
const SKIP_PATH =
  /\.(js|mjs|css|woff2?|ttf|otf|eot|svg|ico|map|png|jpe?g|gif|webp|avif)$/i;
// Segments are captured via their parent playlist; listing every .ts/.m4s
// would flood the sidebar and bury the actual stream.
const SEGMENT_PATH = /\.(ts|m2ts|m4s)$/i;
const SEGMENT_TYPE = /^(video\/mp2t|video\/iso\.segment)$/i;

let mainWindow = null;
let browserView = null;
let smokeTimer = null;
let currentPageUrl = '';
const seen = new Set();
const referrers = new Map();

// Bounds how many downloads actually run at once; a batch queues the rest.
const MAX_CONCURRENT = 3;
const downloadSemaphore = createSemaphore(MAX_CONCURRENT);

function send(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

// Route network work through the browser session: Chromium's network stack,
// cookies, HTTP/2 and browser-like headers. Some CDNs reject Node's fetch
// outright (signed media URLs returned 410 to undici but 206 to Chromium).
function sessionFetch(url, init) {
  return session.fromPartition(PARTITION).fetch(url, init);
}

function headerValue(headers, name) {
  if (!headers) return '';
  const key = Object.keys(headers).find(
    (candidate) => candidate.toLowerCase() === name,
  );
  if (!key) return '';
  const value = headers[key];
  return Array.isArray(value) ? value.join(', ') : String(value ?? '');
}

// Watch the browser session and forward plausible media requests to the UI.
// Detection happens on response headers, not on completion: streaming bodies
// can take minutes (or never finish for live), so onCompleted would miss the
// "deep" media 1DM finds immediately.
function registerCapture() {
  const grabSession = session.fromPartition(PARTITION);

  // Remember where each request came from so downloads can send a Referer.
  // The callback must always be called: without it Electron holds the request
  // open forever, so no page ever finishes loading.
  grabSession.webRequest.onBeforeRequest(
    { urls: ['*://*/*'] },
    (details, callback) => {
      try {
        if (details.referrer) referrers.set(details.url, details.referrer);
      } finally {
        callback({});
      }
    },
  );

  grabSession.webRequest.onHeadersReceived(
    { urls: ['*://*/*'] },
    (details, callback) => {
      try {
        if (details.statusCode >= 400) return;
        const { url, resourceType } = details;
        if (!/^https?:/i.test(url)) return;
        if (seen.has(url)) return;

        let parsed;
        try {
          parsed = new URL(url);
        } catch {
          return;
        }
        const pathname = parsed.pathname.toLowerCase();
        if (AD_HOST.test(parsed.hostname)) return;
        if (SKIP_PATH.test(pathname)) return;
        if (SEGMENT_PATH.test(pathname)) return;
        if (INIT_SEGMENT_PATH.test(pathname)) return;

        const contentType = headerValue(
          details.responseHeaders,
          'content-type',
        );
        if (SEGMENT_TYPE.test(contentType)) return;

        const looksMedia =
          resourceType === 'media' ||
          MEDIA_PATH.test(pathname) ||
          /^(video|audio)\//i.test(contentType) ||
          /mpegurl|dash\+xml/i.test(contentType);
        if (!looksMedia) return;

        seen.add(url);
        const referrer =
          referrers.get(url) || details.referrer || currentPageUrl || null;
        send('capture:candidate', {
          url,
          resourceType,
          contentType: contentType || null,
          referrer,
        });
      } catch {
        // ignore malformed requests
      } finally {
        // onHeadersReceived must always release the request.
        callback({});
      }
    },
  );
}

// Build request headers that match the embedded browser: its cookies and a
// plausible Referer. Without these, signed/authenticated media URLs return
// 403/410 even though the browser could load them.
async function requestHeaders(url, extra = {}) {
  const headers = { ...extra };
  if (!headers['User-Agent'] && !headers['user-agent']) {
    let userAgent = DEFAULT_USER_AGENT;
    try {
      userAgent =
        session.fromPartition(PARTITION).getUserAgent() || userAgent;
    } catch {
      // ignore
    }
    headers['User-Agent'] = userAgent;
  }

  // Session fetch attaches cookies automatically, but some CDNs also check
  // that a media request came from the page, so mirror Referer and Origin.
  const referer = referrers.get(url) || currentPageUrl;
  if (referer && !headers.Referer && !headers.referer) {
    headers.Referer = referer;
    if (!headers.Origin && !headers.origin) {
      try {
        const origin = new URL(referer).origin;
        if (origin && origin !== 'null') headers.Origin = origin;
      } catch {
        // ignore malformed referrer
      }
    }
  }
  return headers;
}

function layout() {
  if (!mainWindow || mainWindow.isDestroyed() || !browserView) return;
  const [width, height] = mainWindow.getContentSize();
  const x = Math.min(SIDEBAR_WIDTH, width);
  browserView.setBounds({
    x,
    y: 0,
    width: Math.max(0, width - x),
    height,
  });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1320,
    height: 840,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: '#0f1115',
    title: 'PC Grabber',
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
    },
  });

  mainWindow.loadFile(path.join(here, '..', 'renderer', 'index.html'));
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: 'deny' };
  });

  browserView = new WebContentsView({
    webPreferences: {
      partition: PARTITION,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  mainWindow.contentView.addChildView(browserView);
  layout();

  mainWindow.on('resize', layout);
  mainWindow.on('maximize', layout);
  mainWindow.on('unmaximize', layout);

  const contents = browserView.webContents;
  // Block popups. Ad/tracking scripts call window.open with redirect chains;
  // loading those in the view replaces the page the user is watching.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('did-navigate', (_event, url) => {
    currentPageUrl = url;
    send('browse:url', { url });
  });
  contents.on('did-navigate-in-page', (_event, url) => {
    currentPageUrl = url;
    send('browse:url', { url });
  });
  contents.on('did-fail-load', (_event, code, description, validatedURL, isMainFrame) => {
    if (code === -3 || !isMainFrame) return;
    send('browse:error', { code, description, url: validatedURL });
  });
  contents.loadURL('about:blank').catch(() => {});

  mainWindow.on('closed', () => {
    browserView = null;
    mainWindow = null;
  });

  if (SMOKE) {
    smokeTimer = setTimeout(() => {
      console.log('SMOKE_FAIL');
      app.exit(1);
    }, 8000);
  }
}

function navHistory(contents) {
  return contents.navigationHistory ?? contents;
}

// A navigation can be "aborted" for perfectly normal reasons: a redirect, the
// page navigating itself, or a link that turns into a download. Electron
// rejects loadURL() with ERR_ABORTED (-3) in those cases even though the
// browser is fine, so don't surface it as a failure.
function isNavigationAbort(error) {
  const code = error?.code ?? error?.errno;
  const message = String(error?.message || error);
  return code === -3 || /ERR_ABORTED|\(-3\)/i.test(message);
}

ipcMain.handle('probe', async (_event, { url, headers }) => {
  const merged = await requestHeaders(url, headers);
  return probe(url, { headers: merged, fetch: sessionFetch });
});

ipcMain.handle('variants', async (_event, { url, headers }) => {
  try {
    const merged = await requestHeaders(url, headers);
    const response = await sessionFetch(url, {
      headers: merged,
      redirect: 'follow',
    });
    if (!response.ok) {
      return {
        type: 'error',
        variants: [],
        renditions: [],
        error: `HTTP ${response.status}`,
      };
    }
    const text = await response.text();
    return listVariants(text, response.url || url);
  } catch (error) {
    return {
      type: 'error',
      variants: [],
      renditions: [],
      error: String(error?.message || error),
    };
  }
});

ipcMain.handle('browse', async (_event, url) => {
  if (!browserView) throw new Error('browser is not ready');
  try {
    await browserView.webContents.loadURL(String(url));
  } catch (error) {
    if (!isNavigationAbort(error)) throw error;
  }
  return true;
});

ipcMain.handle('back', () => {
  const contents = browserView?.webContents;
  if (!contents) return false;
  const history = navHistory(contents);
  if (!history.canGoBack()) return false;
  history.goBack();
  return true;
});

ipcMain.handle('forward', () => {
  const contents = browserView?.webContents;
  if (!contents) return false;
  const history = navHistory(contents);
  if (!history.canGoForward()) return false;
  history.goForward();
  return true;
});

ipcMain.handle('reload', () => {
  browserView?.webContents.reload();
  return true;
});

ipcMain.handle('current-url', () =>
  browserView?.webContents.getURL() ?? '',
);

ipcMain.handle('scrape', async (_event, { url, headers }) => {
  const target = url || browserView?.webContents.getURL();
  if (!target || target === 'about:blank') {
    throw new Error('no page is open');
  }
  const merged = await requestHeaders(target, headers);
  const response = await sessionFetch(target, {
    headers: merged,
    redirect: 'follow',
  });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const html = await response.text();
  return extractMediaUrls(html, response.url || target);
});

ipcMain.handle('choose-save', async (_event, defaultName) => {
  const safe =
    String(defaultName || 'download')
      .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
      .slice(0, 180) || 'download';
  const result = await dialog.showSaveDialog(mainWindow, {
    defaultPath: path.join(app.getPath('downloads'), safe),
  });
  return result.canceled ? null : result.filePath;
});

ipcMain.handle('choose-folder', async () => {
  const result = await dialog.showOpenDialog(mainWindow, {
    defaultPath: app.getPath('downloads'),
    properties: ['openDirectory', 'createDirectory'],
  });
  return result.canceled ? null : result.filePaths[0] ?? null;
});

ipcMain.handle('copy', (_event, text) => {
  clipboard.writeText(String(text ?? ''));
  return true;
});

ipcMain.handle('download', async (_event, job) => {
  const onProgress = (progress) =>
    send('download:progress', { id: job.id, ...progress });
  const headers = await requestHeaders(job.url, job.headers || {});

  // Queue the job. The renderer already knows it is pending; this bounds how
  // many actually run at once.
  if (
    downloadSemaphore.pending > 0 ||
    downloadSemaphore.active >= MAX_CONCURRENT
  ) {
    send('download:queued', { id: job.id });
  }
  await downloadSemaphore.acquire();

  try {
    if (job.kind === 'hls') {
      return await downloadHls(job.url, job.dest, {
        headers,
        variant: job.variant,
        onProgress,
        fetch: sessionFetch,
      });
    }

    return await downloadRanged(job.url, job.dest, {
      headers,
      expectedSize: job.size ?? null,
      onProgress,
      fetch: sessionFetch,
    });
  } finally {
    downloadSemaphore.release();
  }
});

ipcMain.handle('open-external', (_event, url) => shell.openExternal(url));

ipcMain.on('smoke-ready', (_event, info) => {
  if (!SMOKE) return;
  if (smokeTimer) clearTimeout(smokeTimer);
  console.log(
    'SMOKE_OK',
    JSON.stringify({ ...(info ?? {}), browserView: Boolean(browserView) }),
  );
  setTimeout(() => app.quit(), 200);
});

app.on('web-contents-created', (_event, contents) => {
  // Never hand arbitrary popups to the OS browser; ad scripts open redirect
  // chains that would spam the user's desktop.
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});

app.whenReady().then(() => {
  registerCapture();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
