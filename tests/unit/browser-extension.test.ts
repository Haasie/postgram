import { readFileSync } from 'node:fs';
import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

type Doc = {
  id: string;
  content: string;
  version: number;
  created_at: string;
  tags: string[];
};
type Tab = { id: number; url: string; title: string };
type Listener = (...args: unknown[]) => Promise<void>;

const ENDPOINT = 'https://pgm.example';

function load(browser: string, docs: Doc[] = []) {
  const stored: Record<string, unknown> = {
    pgm_endpoint: ENDPOINT,
    pgm_api_key: 'k'
  };
  const listeners: Record<string, Listener> = {};
  const notes: string[] = [];
  const menus: string[] = [];
  const on = (name: string) => ({
    addListener: (fn: Listener) => {
      listeners[name] = fn;
    }
  });
  const page = { isSelection: false, content: 'tekst' };
  const state = { conflicts: 0 };

  const reply = (status: number, body: unknown) =>
    Promise.resolve({
      ok: status < 400,
      status,
      text: () => Promise.resolve(JSON.stringify(body))
    });
  const fetchMock = (
    url: string,
    init: { method: string; body?: string }
  ) => {
    const { pathname, searchParams } = new URL(url);
    const body = JSON.parse(init.body ?? '{}') as Partial<Doc>;
    const doc = docs.find((d) => pathname.endsWith(`/${d.id}`));
    if (init.method === 'POST') {
      const created = {
        ...body,
        id: `n${docs.length}`,
        version: 1,
        created_at: '2027-01-01'
      } as Doc;
      docs.push(created);
      return reply(201, { entity: created });
    }
    if (init.method === 'GET' && searchParams.has('tags')) {
      const tag = searchParams.get('tags') ?? '';
      return reply(200, {
        items: docs.filter((d) => d.tags.includes(tag)).map((d) => ({ ...d }))
      });
    }
    if (!doc) return reply(404, { error: { message: 'Entity not found' } });
    if (init.method === 'PATCH') {
      if (state.conflicts > 0) {
        state.conflicts -= 1;
        doc.version += 1;
        doc.content += '\n- [Elders](https://elders.example)';
      }
      if (body.version !== doc.version) {
        return reply(409, { error: { message: 'Version conflict' } });
      }
      doc.content = body.content ?? doc.content;
      doc.version += 1;
    }
    return reply(200, { entity: { ...doc } });
  };

  const chrome = {
    storage: {
      local: {
        get: () => Promise.resolve(structuredClone(stored)),
        set: (v: object) => Promise.resolve(void Object.assign(stored, v))
      }
    },
    notifications: { create: (n: { title: string }) => notes.push(n.title) },
    permissions: { contains: () => Promise.resolve(true) },
    scripting: {
      executeScript: () =>
        Promise.resolve([
          { result: { title: 'T', url: 'https://a.example/', ...page } }
        ])
    },
    runtime: {
      getURL: (p: string) => p,
      openOptionsPage: () => Promise.resolve(),
      onInstalled: on('installed')
    },
    action: {
      setBadgeText: () => Promise.resolve(),
      setBadgeBackgroundColor: () => Promise.resolve(),
      onClicked: on('click')
    },
    contextMenus: {
      removeAll: () => Promise.resolve(void (menus.length = 0)),
      create: (m: { id: string }) => menus.push(m.id),
      onClicked: on('menu')
    }
  };
  vm.runInNewContext(
    readFileSync(
      `packages/browser-extension-${browser}/src/background.js`,
      'utf8'
    ),
    {
      chrome,
      fetch: fetchMock,
      URL,
      console: { ...console, error: () => undefined },
      setTimeout: () => 0
    }
  );
  const tab = (url: string, title: string): Tab => ({ id: 1, url, title });
  return {
    docs,
    notes,
    menus,
    page,
    state,
    install: () => listeners.installed!({ reason: 'update' }),
    clip: () => listeners.click!(tab('https://a.example/', 'T')),
    shortcut: (url: string, title = 'Naam') =>
      listeners.menu!({ menuItemId: 'postgram-shortcut' }, tab(url, title))
  };
}

const list = (content: string, id = 's', created_at = '2026-01-01'): Doc => ({
  id,
  content,
  version: 3,
  created_at,
  tags: ['snelkoppelingen']
});

describe.each(['chrome', 'firefox'])('web clipper (%s)', (browser) => {
  it('adds new shortcuts under Nieuw, above the existing categories', async () => {
    const x = load(browser, [
      list('# Snelkoppelingen\n\n## Infra\n- [NAS](https://nas.example)\n')
    ]);
    await x.shortcut('https://a.example/', 'Een [test]\n titel');
    await x.shortcut('https://b.example/x?y=1#/z', '');
    expect(x.docs[0]!.content).toBe(
      '# Snelkoppelingen\n\n## Nieuw\n- [Een (test) titel](https://a.example/)\n' +
        '- [b.example](https://b.example/x?y=1#/z)\n\n## Infra\n- [NAS](https://nas.example)\n'
    );
    expect(x.docs).toHaveLength(1);
  });

  it('does not add a URL twice', async () => {
    const x = load(browser, [list('## Infra\n- [NAS](https://nas.example) thuis')]);
    await x.shortcut('https://nas.example/');
    expect(x.docs[0]!.version).toBe(3);
    expect(x.notes).toEqual(['Already in your shortcuts']);
  });

  it('keeps an edit made elsewhere and uses the oldest document', async () => {
    const x = load(browser, [
      list('', 'nieuwer', '2026-02-01'),
      list('## Nieuw')
    ]);
    x.state.conflicts = 1;
    await x.shortcut('https://a.example/');
    expect(x.docs[1]!.content).toBe(
      '## Nieuw\n- [Elders](https://elders.example)\n- [Naam](https://a.example/)'
    );
    expect(x.docs[0]!.content).toBe('');
  });

  it('creates a personal document when there is none', async () => {
    const x = load(browser);
    await x.shortcut('https://a.example/');
    expect(x.docs).toMatchObject([
      {
        visibility: 'personal',
        tags: ['snelkoppelingen'],
        content: '# Snelkoppelingen\n\n## Nieuw\n- [Naam](https://a.example/)\n'
      }
    ]);
  });

  it('refuses pages without http(s)', async () => {
    const x = load(browser);
    await x.shortcut('chrome://settings');
    expect(x.docs).toHaveLength(0);
  });

  it('updates a page clipped before, and recreates it after deletion', async () => {
    const x = load(browser);
    await x.clip();
    x.page.content = 'nieuwe tekst';
    await x.clip();
    expect(x.docs).toHaveLength(1);
    expect(x.docs[0]!.content).toContain('nieuwe tekst');
    x.docs.length = 0;
    await x.clip();
    expect(x.docs).toHaveLength(1);
    expect(x.notes).toEqual([
      'Page saved to Postgram',
      'Page updated in Postgram',
      'Page saved to Postgram'
    ]);
  });

  it('ignores a double click but keeps separate selections', async () => {
    const x = load(browser);
    await Promise.all([x.clip(), x.clip()]);
    expect(x.docs).toHaveLength(1);
    x.page.isSelection = true;
    await x.clip();
    await x.clip();
    expect(x.docs).toHaveLength(3);
  });

  it('registers both menu items on update', async () => {
    const x = load(browser);
    await x.install();
    await x.install();
    expect(x.menus).toEqual(['postgram-shortcut', 'postgram-options']);
  });
});
