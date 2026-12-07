/* Renderer UI: browser capture list + download controls. Classic script (no
   modules) so it loads cleanly from file://.

   The page itself is rendered by a WebContentsView owned by the main process
   (Electron 45 no longer upgrades <webview>), so all navigation goes through
   the `window.grabber` IPC bridge. */
(() => {
  'use strict';

  const api = window.grabber;
  if (!api) {
    document.body.textContent = 'Preload bridge unavailable.';
    return;
  }

  const $ = (selector) => document.querySelector(selector);

  const resultsEl = $('#results');
  const statusEl = $('#status');
  const searchEl = $('#search');
  const addressEl = $('#address');

  const items = new Map();
  const MEDIA_RE =
    /\.(m3u8|mpd|mp4|m4v|mov|webm|ts|m2ts|m4s|mp3|m4a|aac|flac|ogg|opus|wav|vtt|ass|srt)(?:[?#]|$)/i;

  const KIND_LABEL = {
    hls: 'HLS',
    mp4: 'MP4',
    ts: 'TS',
    dash: 'DASH',
    subtitle: 'SUB',
    image: 'IMG',
    audio: 'AUDIO',
    page: 'PAGE',
    unknown: '?',
  };

  function setStatus(text, kind = 'info') {
    statusEl.textContent = text;
    statusEl.dataset.kind = kind;
  }

  function formatBytes(value) {
    if (value == null) return 'size unknown';
    const units = ['B', 'KB', 'MB', 'GB', 'TB'];
    let amount = value;
    let index = 0;
    while (amount >= 1024 && index < units.length - 1) {
      amount /= 1024;
      index += 1;
    }
    return `${amount.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
  }

  function kindLabel(kind) {
    return KIND_LABEL[kind] || String(kind || '?').toUpperCase();
  }

  function describeVariant(variant) {
    const parts = [];
    if (variant.resolution) {
      parts.push(`${variant.resolution.width}x${variant.resolution.height}`);
    }
    if (variant.bandwidth) {
      parts.push(`${(variant.bandwidth / 1e6).toFixed(2)} Mbps`);
    }
    return parts.join(' · ') || variant.uri;
  }

  function addCandidate(url) {
    if (!url || items.has(url)) return;
    items.set(url, {
      url,
      state: 'probing',
      probe: null,
      progress: null,
      el: null,
      selected: false,
    });
    render();

    api
      .probe(url, {})
      .then((probe) => {
        const item = items.get(url);
        if (!item) return;
        item.probe = probe;
        // A capture can go stale between the browser request and our probe
        // (signed URLs expire). Never offer a link the server rejects.
        const unusable =
          !probe.ok ||
          probe.kind === 'page' ||
          probe.kind === 'unknown' ||
          probe.sniffedBytes === 0;
        item.state = unusable ? 'ignored' : 'ready';
        render();
        // Media playlists have no variants; only ask for a master.
        if (item.state === 'ready' && probe.kind === 'hls' && probe.hlsType !== 'media') {
          loadVariants(item);
        }
      })
      .catch((error) => {
        const item = items.get(url);
        if (!item) return;
        item.state = 'error';
        item.error = String(error?.message || error);
        render();
      });
  }

  function loadVariants(item) {
    api
      .variants(item.url, {})
      .then((result) => {
        if (!result || result.type !== 'master' || !result.variants.length) {
          return;
        }
        item.variants = result.variants;
        // Default to the highest bandwidth, matching the core's behaviour.
        let best = 0;
        for (let i = 1; i < result.variants.length; i += 1) {
          if (
            (result.variants[i].bandwidth ?? 0) >
            (result.variants[best].bandwidth ?? 0)
          ) {
            best = i;
          }
        }
        item.variantIndex = best;
        render();
      })
      .catch(() => {
        // Variant listing is best-effort; download falls back to the core default.
      });
  }

  function render() {
    const filter = searchEl.value.trim().toLowerCase();
    resultsEl.textContent = '';
    let shown = 0;

    for (const item of items.values()) {
      if (item.state === 'ignored') continue;
      const haystack = `${item.url} ${item.probe?.filename || ''}`.toLowerCase();
      if (filter && !haystack.includes(filter)) continue;
      shown += 1;

      const li = document.createElement('li');
      li.className = 'item';

      const probe = item.probe;
      const row = document.createElement('div');
      row.className = 'row';

      const badge = document.createElement('span');
      badge.className = `badge ${probe?.kind || 'unknown'}`;
      badge.textContent = kindLabel(probe?.kind || 'unknown');

      const check = document.createElement('input');
      check.type = 'checkbox';
      check.className = 'select';
      check.title = 'Select for batch download';
      check.checked = Boolean(item.selected);
      check.addEventListener('change', () => {
        item.selected = check.checked;
        updateBatchButton();
      });

      const info = document.createElement('div');
      info.className = 'info';
      const name = document.createElement('div');
      name.className = 'name';
      name.textContent = probe?.filename || 'Probing…';
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = probe
        ? `${formatBytes(probe.sizeBytes)}${
            probe.isStream ? ' · stream' : ''
          }${
            probe.contentType
              ? ' · ' + probe.contentType.split(';')[0]
              : ''
          }`
        : 'fetching headers…';
      info.append(name, meta);

      const actions = document.createElement('div');
      actions.className = 'actions';
      const downloadButton = document.createElement('button');
      downloadButton.textContent = 'Download';
      const copyButton = document.createElement('button');
      copyButton.textContent = 'Copy';
      actions.append(downloadButton, copyButton);

      row.append(check, badge, info, actions);

      let variantRow = null;
      if (item.variants && item.variants.length > 1) {
        variantRow = document.createElement('div');
        variantRow.className = 'variant-row';
        const label = document.createElement('span');
        label.className = 'variant-label';
        label.textContent = 'Quality';
        const select = document.createElement('select');
        select.className = 'variant';
        item.variants.forEach((variant, index) => {
          const option = document.createElement('option');
          option.value = String(index);
          option.textContent = describeVariant(variant);
          if (index === item.variantIndex) option.selected = true;
          select.append(option);
        });
        select.addEventListener('change', () => {
          item.variantIndex = Number(select.value);
        });
        variantRow.append(label, select);
      }

      const progress = document.createElement('div');
      progress.className = 'progress';
      const bar = document.createElement('div');
      bar.className = 'bar';
      progress.append(bar);

      const urlLine = document.createElement('div');
      urlLine.className = 'url';
      urlLine.textContent = item.url;

      li.append(row);
      if (variantRow) li.append(variantRow);
      li.append(progress, urlLine);

      if (item.progress?.percent != null) {
        bar.style.width = `${Math.min(100, item.progress.percent * 100)}%`;
      }

      downloadButton.addEventListener('click', () => downloadItem(item));
      copyButton.addEventListener('click', () => api.copy(item.url));

      item.el = li;
      resultsEl.append(li);
    }

    if (shown === 0) {
      const empty = document.createElement('li');
      empty.className = 'empty';
      empty.textContent =
        'No media detected yet. Browse a page or paste a link.';
      resultsEl.append(empty);
    }

    updateBatchButton();
  }

  function sanitizeName(name) {
    return (
      String(name || 'download')
        .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
        .slice(0, 180) || 'download'
    );
  }

  function buildDest(dir, name, used) {
    const base = sanitizeName(name);
    const dot = base.lastIndexOf('.');
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const ext = dot > 0 ? base.slice(dot) : '';
    let candidate = base;
    let counter = 1;
    while (used && used.has(candidate.toLowerCase())) {
      candidate = `${stem} (${counter})${ext}`;
      counter += 1;
    }
    if (used) used.add(candidate.toLowerCase());
    const separator = /[\\/]$/.test(dir) ? '' : '\\';
    return `${dir}${separator}${candidate}`;
  }

  async function downloadItem(item, options = {}) {
    if (item.state === 'downloading' || item.state === 'queued' || !item.probe) {
      return;
    }
    const probe = item.probe;
    const kind = probe.kind === 'hls' ? 'hls' : 'file';

    let dest;
    if (options.destDir) {
      dest = buildDest(
        options.destDir,
        probe.filename || 'download',
        options.used,
      );
    } else {
      try {
        dest = await api.chooseSave(probe.filename || 'download');
      } catch (error) {
        setStatus(`Cannot open save dialog: ${error?.message || error}`, 'error');
        return;
      }
      if (!dest) return;
    }

    item.state = 'queued';
    item.progress = { percent: 0 };
    if (item.el) {
      const meta = item.el.querySelector('.meta');
      if (meta) meta.textContent = 'queued…';
    }

    try {
      const result = await api.download({
        id: item.url,
        kind,
        url: item.url,
        dest,
        size: probe.sizeBytes,
        variant: kind === 'hls' ? item.variantIndex : undefined,
        headers: {},
      });

      item.state = 'done';
      if (item.el) {
        const bar = item.el.querySelector('.bar');
        if (bar) bar.style.width = '100%';
        const meta = item.el.querySelector('.meta');
        if (meta) meta.textContent = `done · ${formatBytes(result.bytes)}`;
      }
      setStatus(`Saved: ${result.path}`, 'ok');
    } catch (error) {
      item.state = 'error';
      if (item.el) {
        const meta = item.el.querySelector('.meta');
        if (meta) meta.textContent = `failed · ${error?.message || error}`;
      }
      setStatus(`Download failed: ${error?.message || error}`, 'error');
    }

    updateBatchButton();
  }

  function selectedItems() {
    return [...items.values()].filter(
      (item) => item.selected && item.state === 'ready' && item.probe,
    );
  }

  function updateBatchButton() {
    const button = $('#download-selected');
    if (!button) return;
    const count = selectedItems().length;
    button.textContent = count
      ? `Download selected (${count})`
      : 'Download selected';
    button.disabled = count === 0;
  }

  async function downloadSelected() {
    const chosen = selectedItems();
    if (!chosen.length) {
      setStatus('Select one or more ready items first.', 'error');
      return;
    }

    let dir;
    try {
      dir = await api.chooseFolder();
    } catch (error) {
      setStatus(`Cannot open folder dialog: ${error?.message || error}`, 'error');
      return;
    }
    if (!dir) return;

    const used = new Set();
    setStatus(`Starting ${chosen.length} download(s)…`);
    await Promise.all(
      chosen.map((item) => downloadItem(item, { destDir: dir, used })),
    );

    const saved = chosen.filter((item) => item.state === 'done').length;
    const failed = chosen.filter((item) => item.state === 'error').length;
    setStatus(
      `Batch complete: ${saved} saved, ${failed} failed.`,
      failed ? 'error' : 'ok',
    );
  }

  function toggleSelectAll() {
    const ready = [...items.values()].filter(
      (item) => item.state === 'ready' && item.probe,
    );
    const allSelected =
      ready.length > 0 && ready.every((item) => item.selected);
    for (const item of ready) item.selected = !allSelected;
    render();
    updateBatchButton();
  }

  api.onCandidate(({ url }) => addCandidate(url));

  api.onProgress((progress) => {
    const item = items.get(progress.id);
    if (!item) return;
    if (item.state === 'queued') item.state = 'downloading';
    item.progress = progress;
    if (!item.el) return;

    const bar = item.el.querySelector('.bar');
    if (bar && progress.percent != null) {
      bar.style.width = `${Math.min(100, progress.percent * 100)}%`;
    }
    const meta = item.el.querySelector('.meta');
    if (meta && item.state === 'downloading') {
      meta.textContent =
        progress.percent != null
          ? `downloading · ${(progress.percent * 100).toFixed(0)}%`
          : `downloading · ${formatBytes(progress.downloaded)}`;
    }
  });

  api.onQueued(({ id }) => {
    const item = items.get(id);
    if (!item || !item.el) return;
    item.state = 'queued';
    const meta = item.el.querySelector('.meta');
    if (meta) meta.textContent = 'queued…';
  });

  function normalizeUrl(input) {
    let value = String(input || '').trim();
    if (!value) return null;
    if (!/^[a-z][a-z0-9+.-]*:/i.test(value)) value = `https://${value}`;
    try {
      return new URL(value).href;
    } catch {
      return null;
    }
  }

  async function go(input) {
    const url = normalizeUrl(input);
    if (!url) {
      setStatus('Enter a valid URL.', 'error');
      return;
    }
    if (MEDIA_RE.test(url)) {
      addCandidate(url);
      setStatus('Added link to results.');
      return;
    }
    addressEl.value = url;
    setStatus('Loading…');
    try {
      await api.browse(url);
    } catch (error) {
      const message = String(error?.message || error);
      // A superseded/redirected navigation is not a real failure.
      if (!/ERR_ABORTED|\(-3\)/i.test(message)) {
        setStatus(`Cannot open page: ${message}`, 'error');
      }
    }
  }

  $('#go').addEventListener('click', () => go(addressEl.value));
  addressEl.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') go(addressEl.value);
  });

  $('#back').addEventListener('click', () => {
    api.back().catch(() => {});
  });
  $('#forward').addEventListener('click', () => {
    api.forward().catch(() => {});
  });
  $('#reload').addEventListener('click', () => {
    api.reload().catch(() => {});
  });

  searchEl.addEventListener('input', render);

  $('#select-all').addEventListener('click', toggleSelectAll);
  $('#download-selected').addEventListener('click', downloadSelected);

  $('#grab-page').addEventListener('click', async () => {
    let pageUrl = '';
    try {
      pageUrl = await api.currentUrl();
    } catch {
      // ignore
    }
    if (!pageUrl || pageUrl === 'about:blank') {
      setStatus('Open a page first.', 'error');
      return;
    }

    setStatus('Scanning page HTML…');
    try {
      const urls = await api.scrape(pageUrl, {});
      if (!urls.length) {
        setStatus('No media links found in the page HTML.');
        return;
      }
      for (const url of urls) addCandidate(url);
      setStatus(`Found ${urls.length} candidate link(s).`, 'ok');
    } catch (error) {
      setStatus(`Scan failed: ${error?.message || error}`, 'error');
    }
  });

  // Navigation is driven by the main process now that the page lives in a
  // WebContentsView.
  api.onNavigate(({ url }) => {
    if (typeof url === 'string') addressEl.value = url;
    if (statusEl.textContent.trim() === 'Loading…') {
      setStatus('Page loaded.', 'ok');
    }
  });
  api.onNavigateError(({ code, description, url }) => {
    if (code === -3) return;
    const detail = description || `network error ${code}`;
    setStatus(
      `Load failed: ${detail}${url ? ` — ${url}` : ''}`,
      'error',
    );
  });

  render();
  api.ready({ bridge: true });
})();
