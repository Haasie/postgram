// Use a single cross-browser namespace. Firefox MV3 exposes both `browser`
// and `chrome`; Chrome only exposes `chrome`.
const ext = typeof browser !== 'undefined' ? browser : chrome;

const STORAGE_KEYS = {
  endpoint: 'pgm_endpoint',
  apiKey: 'pgm_api_key',
  visibility: 'pgm_visibility',
  owner: 'pgm_owner',
  extraTags: 'pgm_extra_tags',
  // URL -> entity id of pages clipped from this browser, so a second click updates.
  clippedPages: 'pgm_clipped_pages'
};

const DEFAULT_TAGS = ['web-clip'];
const DEFAULT_VISIBILITY = 'personal';
const MAX_CONTENT_BYTES = 500_000;
const MAX_REMEMBERED_PAGES = 1000;

// One Markdown document holds all shortcuts: `## Category` headings with
// `- [Name](url) note` items. Taskgram's "Snelkoppelingen" module reads the same one.
const SHORTCUTS_TAG = 'snelkoppelingen';
const SHORTCUTS_TITLE = 'Snelkoppelingen';
const SHORTCUTS_INBOX = 'Nieuw';
const SHORTCUT_LINE = /^\s*[-*+]\s+\[([^\]]+)\]\((\S+)\)/;

async function getConfig() {
  const stored = await ext.storage.local.get([
    STORAGE_KEYS.endpoint,
    STORAGE_KEYS.apiKey,
    STORAGE_KEYS.visibility,
    STORAGE_KEYS.owner,
    STORAGE_KEYS.extraTags
  ]);
  return {
    endpoint: normalizeEndpoint(stored[STORAGE_KEYS.endpoint]),
    apiKey: (stored[STORAGE_KEYS.apiKey] || '').trim(),
    visibility: stored[STORAGE_KEYS.visibility] || DEFAULT_VISIBILITY,
    owner: (stored[STORAGE_KEYS.owner] || '').trim(),
    extraTags: parseTagList(stored[STORAGE_KEYS.extraTags])
  };
}

function normalizeEndpoint(value) {
  if (!value) return '';
  const trimmed = String(value).trim().replace(/\/+$/, '');
  return trimmed;
}

function parseTagList(value) {
  if (!value) return [];
  return String(value)
    .split(',')
    .map((tag) => tag.trim())
    .filter(Boolean);
}

function notify(title, message, isError) {
  try {
    ext.notifications.create({
      type: 'basic',
      iconUrl: ext.runtime.getURL('src/icons/icon-128.png'),
      title: title,
      message: message,
      priority: isError ? 2 : 0
    });
  } catch (err) {
    // notifications permission may be unavailable — fall back silently.
    console.warn('Postgram: notification failed', err);
  }
}

async function setBadge(tabId, text, color) {
  try {
    await ext.action.setBadgeText({ tabId: tabId, text: text });
    if (color) {
      await ext.action.setBadgeBackgroundColor({ tabId: tabId, color: color });
    }
  } catch {
    // Some pages (e.g. chrome://) disallow per-tab badges.
  }
}

function clearBadgeAfter(tabId, ms) {
  setTimeout(() => {
    setBadge(tabId, '', null);
  }, ms);
}

async function openOptions() {
  if (ext.runtime.openOptionsPage) {
    await ext.runtime.openOptionsPage();
  } else {
    await ext.tabs.create({ url: ext.runtime.getURL('src/options.html') });
  }
}

function isRestrictedUrl(url) {
  if (!url) return true;
  return /^(chrome|edge|about|moz-extension|chrome-extension|view-source|file):/i.test(
    url
  );
}

async function ensureHostPermission(endpoint) {
  // Match patterns disallow literal ports, so build from protocol + hostname.
  let pattern;
  try {
    const url = new URL(endpoint);
    if (!url.protocol || !url.hostname) return false;
    pattern = `${url.protocol}//${url.hostname}/*`;
  } catch {
    return false;
  }
  const has = await ext.permissions.contains({ origins: [pattern] });
  return has;
}

// Returns the config, or null after telling the user what is missing.
async function getReadyConfig() {
  const config = await getConfig();

  if (!config.endpoint || !config.apiKey) {
    notify(
      'Postgram not configured',
      'Set your endpoint and API key in the extension options, then try again.',
      true
    );
    await openOptions();
    return null;
  }

  if (!(await ensureHostPermission(config.endpoint))) {
    notify(
      'Postgram permission missing',
      'Open the options page and grant access to your Postgram server.',
      true
    );
    await openOptions();
    return null;
  }

  return config;
}

async function captureActiveTab(tab) {
  const config = await getReadyConfig();
  if (!config) return;

  if (isRestrictedUrl(tab.url)) {
    notify(
      'Cannot capture this page',
      'Browser-internal pages (chrome://, about:, extension pages) cannot be captured.',
      true
    );
    return;
  }

  await setBadge(tab.id, '…', '#2563eb');

  let captured;
  try {
    const [result] = await ext.scripting.executeScript({
      target: { tabId: tab.id },
      func: capturePageContent
    });
    captured = result && result.result;
  } catch (err) {
    console.error('Postgram capture injection failed', err);
    await setBadge(tab.id, '!', '#b91c1c');
    clearBadgeAfter(tab.id, 4000);
    notify('Capture failed', describeError(err), true);
    return;
  }

  if (!captured || !captured.content) {
    await setBadge(tab.id, '!', '#b91c1c');
    clearBadgeAfter(tab.id, 4000);
    notify('Nothing to capture', 'The page returned no readable content.', true);
    return;
  }

  try {
    const { entity, updated } = await saveCapture(config, captured, tab);
    await setBadge(tab.id, '✓', '#16a34a');
    clearBadgeAfter(tab.id, 3000);
    const summary = captured.isSelection
      ? 'Selection saved to Postgram'
      : updated
        ? 'Page updated in Postgram'
        : 'Page saved to Postgram';
    notify(summary, `${captured.title} (${formatBytes(captured.content.length)})`);
    return entity;
  } catch (err) {
    console.error('Postgram API call failed', err);
    await setBadge(tab.id, '!', '#b91c1c');
    clearBadgeAfter(tab.id, 5000);
    notify('Save failed', describeError(err), true);
  }
}

function describeError(err) {
  if (!err) return 'Unknown error';
  if (err.message) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}

function formatBytes(n) {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(2)} MB`;
}

async function apiRequest(config, method, path, body) {
  const headers = { Authorization: `Bearer ${config.apiKey}` };
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const response = await fetch(`${config.endpoint}${path}`, {
    method: method,
    headers: headers,
    body: body === undefined ? undefined : JSON.stringify(body)
  });

  const text = await response.text();
  let parsed = null;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    // non-JSON body; leave as null
  }

  if (!response.ok) {
    const error = new Error(
      (parsed && parsed.error && parsed.error.message) ||
        `Postgram returned HTTP ${response.status}`
    );
    error.status = response.status;
    throw error;
  }

  return parsed;
}

// Selections are always stored separately. A page clipped before from this
// browser is updated in place, unless it was deleted in the meantime.
async function saveCapture(config, captured, tab) {
  const body = buildEntityBody(config, captured, tab);
  if (captured.isSelection) {
    const created = await apiRequest(config, 'POST', '/api/entities', body);
    return { entity: created.entity, updated: false };
  }

  const pageKey = `${config.endpoint} ${body.source}`;
  const stored = await ext.storage.local.get([STORAGE_KEYS.clippedPages]);
  const pages = stored[STORAGE_KEYS.clippedPages] || {};
  const knownId = pages[pageKey];

  if (knownId) {
    const path = `/api/entities/${encodeURIComponent(knownId)}`;
    try {
      const current = await apiRequest(config, 'GET', path);
      // Only content and metadata: tags or visibility may have been edited since.
      const saved = await apiRequest(config, 'PATCH', path, {
        version: current.entity.version,
        content: body.content,
        metadata: body.metadata
      });
      return { entity: saved.entity, updated: true };
    } catch (err) {
      if (err.status !== 404) throw err;
    }
  }

  const created = await apiRequest(config, 'POST', '/api/entities', body);
  delete pages[pageKey];
  pages[pageKey] = created.entity.id;
  const recent = Object.entries(pages).slice(-MAX_REMEMBERED_PAGES);
  await ext.storage.local.set({
    [STORAGE_KEYS.clippedPages]: Object.fromEntries(recent)
  });
  return { entity: created.entity, updated: false };
}

function normalizeUrl(value) {
  try {
    return new URL(value).href;
  } catch {
    return value;
  }
}

// Pure: returns the new document, or null when the URL is already listed.
function insertShortcut(content, title, url) {
  const href = normalizeUrl(url);
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  const exists = lines.some((line) => {
    const match = line.match(SHORTCUT_LINE);
    return match !== null && normalizeUrl(match[2]) === href;
  });
  if (exists) return null;

  // Square brackets would end the Markdown link text early.
  const name =
    String(title || '')
      .replace(/\[/g, '(')
      .replace(/\]/g, ')')
      .replace(/\s+/g, ' ')
      .trim() || new URL(href).hostname;
  const item = `- [${name}](${href})`;

  const isHeading = (line) => /^##\s/.test(line);
  const inbox = lines.findIndex(
    (line) => isHeading(line) && line.replace(/^##\s+/, '').trim() === SHORTCUTS_INBOX
  );
  if (inbox === -1) {
    const first = lines.findIndex(isHeading);
    const at = first === -1 ? lines.length : first;
    const before = lines.slice(0, at).join('\n').trimEnd();
    const after = lines.slice(at).join('\n');
    return `${before ? `${before}\n\n` : ''}## ${SHORTCUTS_INBOX}\n${item}\n${after ? `\n${after}` : ''}`;
  }

  let end = inbox + 1;
  while (end < lines.length && !isHeading(lines[end])) end += 1;
  while (end > inbox + 1 && !lines[end - 1].trim()) end -= 1;
  lines.splice(end, 0, item);
  return lines.join('\n');
}

// Returns false when the URL was already in the list.
async function saveShortcut(config, title, url) {
  for (let attempt = 0; ; attempt += 1) {
    const list = await apiRequest(
      config,
      'GET',
      `/api/entities?type=document&tags=${SHORTCUTS_TAG}&limit=100`
    );
    // Same choice as Taskgram: the oldest document wins.
    const doc = [...list.items].sort(
      (a, b) =>
        a.created_at.localeCompare(b.created_at) || a.id.localeCompare(b.id)
    )[0];
    const content = insertShortcut(
      (doc && doc.content) || `# ${SHORTCUTS_TITLE}\n`,
      title,
      url
    );
    if (content === null) return false;

    if (!doc) {
      await apiRequest(config, 'POST', '/api/entities', {
        type: 'document',
        content: content,
        visibility: 'personal',
        tags: [SHORTCUTS_TAG],
        metadata: { title: SHORTCUTS_TITLE }
      });
      return true;
    }

    try {
      await apiRequest(
        config,
        'PATCH',
        `/api/entities/${encodeURIComponent(doc.id)}`,
        { version: doc.version, content: content }
      );
      return true;
    } catch (err) {
      // Edited elsewhere between read and write: read again, never overwrite.
      if (err.status !== 409 || attempt >= 2) throw err;
    }
  }
}

async function addShortcut(tab) {
  const config = await getReadyConfig();
  if (!config) return;

  if (!/^https?:/i.test(tab.url || '')) {
    notify('Cannot add this page', 'Only http(s) pages can be a shortcut.', true);
    return;
  }

  await setBadge(tab.id, '…', '#2563eb');
  try {
    const added = await saveShortcut(config, tab.title, tab.url);
    await setBadge(tab.id, added ? '✓' : '=', '#16a34a');
    clearBadgeAfter(tab.id, 3000);
    notify(added ? 'Shortcut added' : 'Already in your shortcuts', tab.title || tab.url);
  } catch (err) {
    console.error('Postgram: adding shortcut failed', err);
    await setBadge(tab.id, '!', '#b91c1c');
    clearBadgeAfter(tab.id, 5000);
    notify('Adding shortcut failed', describeError(err), true);
  }
}

function buildEntityBody(config, captured, tab) {
  const contentHeader = [
    `# ${captured.title || tab.title || 'Untitled'}`,
    '',
    `Source: ${captured.url || tab.url || ''}`,
    captured.description ? `\n> ${captured.description}` : null,
    captured.isSelection ? '\n_(captured selection)_' : null,
    '',
    '---',
    ''
  ]
    .filter((line) => line !== null)
    .join('\n');

  const body = `${contentHeader}${captured.content}`;
  const truncated =
    body.length > MAX_CONTENT_BYTES
      ? `${body.slice(0, MAX_CONTENT_BYTES)}\n\n…[truncated]`
      : body;

  const tags = Array.from(
    new Set([
      ...DEFAULT_TAGS,
      captured.isSelection ? 'web-selection' : 'web-page',
      ...config.extraTags
    ])
  );

  const payload = {
    type: 'document',
    content: truncated,
    visibility: config.visibility || DEFAULT_VISIBILITY,
    source: captured.url || tab.url,
    tags: tags,
    metadata: {
      url: captured.url || tab.url || null,
      title: captured.title || tab.title || null,
      description: captured.description || null,
      captured_at: new Date().toISOString(),
      capture_mode: captured.isSelection ? 'selection' : 'page',
      user_agent: 'postgram-web-clipper'
    }
  };

  if (config.owner) {
    payload.owner = config.owner;
  }

  return payload;
}

// This function is serialized and injected into the active tab via
// chrome.scripting.executeScript. It must be self-contained — no closures,
// no imports, no references to outer scope.
function capturePageContent() {
  function textFrom(node) {
    if (!node) return '';
    const clone = node.cloneNode(true);
    clone.querySelectorAll(
      'script,style,noscript,iframe,svg,canvas,nav,header,footer,aside,[aria-hidden="true"],[role="navigation"],[role="banner"],[role="contentinfo"]'
    ).forEach((el) => el.remove());
    return (clone.innerText || clone.textContent || '')
      .replace(/\u00a0/g, ' ')
      .replace(/[ \t]+\n/g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function pickMainElement() {
    const candidates = [
      document.querySelector('main'),
      document.querySelector('article'),
      document.querySelector('[role="main"]'),
      document.querySelector('#content'),
      document.querySelector('#main'),
      document.body
    ];
    for (const candidate of candidates) {
      if (candidate && textFrom(candidate).length > 100) return candidate;
    }
    return document.body;
  }

  const selection = window.getSelection ? window.getSelection() : null;
  const selectionText = selection ? selection.toString().trim() : '';

  const meta = document.querySelector('meta[name="description"]');
  const description =
    (meta && meta.getAttribute('content')) ||
    (document.querySelector('meta[property="og:description"]') &&
      document
        .querySelector('meta[property="og:description"]')
        .getAttribute('content')) ||
    '';

  if (selectionText.length > 0) {
    return {
      isSelection: true,
      title: document.title,
      url: location.href,
      description: description,
      content: selectionText
    };
  }

  const content = textFrom(pickMainElement());
  return {
    isSelection: false,
    title: document.title,
    url: location.href,
    description: description,
    content: content
  };
}

// Ignore a second click on the same tab while the first is still being saved.
const busyTabs = new Set();

async function runOncePerTab(tab, action) {
  if (!tab || typeof tab.id !== 'number' || busyTabs.has(tab.id)) return;
  busyTabs.add(tab.id);
  try {
    await action(tab);
  } catch (err) {
    console.error('Postgram: unhandled error', err);
  } finally {
    busyTabs.delete(tab.id);
  }
}

ext.action.onClicked.addListener((tab) => runOncePerTab(tab, captureActiveTab));

ext.runtime.onInstalled.addListener(async (details) => {
  try {
    // Also runs on update, when the old items still exist.
    await ext.contextMenus.removeAll();
    ext.contextMenus.create({
      id: 'postgram-shortcut',
      title: 'Add page to shortcuts',
      contexts: ['action', 'page']
    });
    ext.contextMenus.create({
      id: 'postgram-options',
      title: 'Postgram options…',
      contexts: ['action']
    });
  } catch {
    // context menu creation is best-effort; some browsers restrict contexts.
  }

  if (details.reason === 'install') {
    await openOptions();
  }
});

ext.contextMenus &&
  ext.contextMenus.onClicked &&
  ext.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId === 'postgram-options') {
      return openOptions();
    }
    if (info.menuItemId === 'postgram-shortcut') {
      return runOncePerTab(tab, addShortcut);
    }
  });
