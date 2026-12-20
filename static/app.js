/* ==========================================================================
   Vault — local Obsidian reading room & editor
   Vanilla JS single-page app. Hash routes:
     #/library            overview (colour-block folder shelves)
     #/notes[?folder=..]  all notes / folder / search results (?q=)
     #/note/<path>[?edit=1&h=<heading>]   reader / editor
     #/links              wikilink graph
     #/tags, #/tag/<tag>  tag index
     #/new?title=&folder= new-note dialog over the current view
   ========================================================================== */
(() => {
  'use strict';

  /* ------------------------------------------------------------------ *
   *  Helpers
   * ------------------------------------------------------------------ */
  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const enc = (s) => encodeURIComponent(s == null ? '' : String(s));
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const pad = (n) => String(n);
  const fmtNum = (n) => Number(n || 0).toLocaleString('en-US');
  const fmtDate = (ts) => {
    if (!ts) return '—';
    return new Date(ts * 1000).toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }).toUpperCase();
  };
  const readMin = (words) => Math.max(1, Math.round((words || 0) / 200));
  const countWords = (text) => ((text || '').match(/[\w'\u2019-]+/g) || []).length;
  const folderLabel = (n) => (n && n.folder ? n.folder : 'Root notes');
  const sanitizeTitle = (s) => (s || '').replace(/[\\/:*?"<>|#^\[\]\x00-\x1f]/g, '').replace(/\s+/g, ' ').trim().replace(/^[ .]+|[ .]+$/g, '');
  const sanitizeFolderPath = (s) => String(s || '').split('/').map((seg) => sanitizeTitle(seg)).filter(Boolean).join('/');
  const prefersReducedMotion = () => window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  // Present in the static GitHub Pages build (see builder.py). When set, the
  // SPA reads data/*.json snapshots instead of the local API and is read-only.
  const STATIC = window.__VAULT_STATIC__ || null;
  const IS_STATIC = !!STATIC;

  function fmtSyncTime(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (isNaN(d.getTime())) return String(iso).replace('T', ' ').slice(0, 16);
    return d.toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatBytes(b) {
    if (b == null) return '—';
    if (b < 1024) return b + ' B';
    if (b < 1024 * 1024) return (b / 1024).toFixed(1).replace(/\.0$/, '') + ' KB';
    return (b / (1024 * 1024)).toFixed(1) + ' MB';
  }

  function highlightSnippet(text, q) {
    const src = String(text || '');
    const needle = String(q || '').trim().toLowerCase();
    if (!needle) return esc(src);
    const lower = src.toLowerCase();
    let out = '';
    let i = 0;
    while (i < src.length) {
      const pos = lower.indexOf(needle, i);
      if (pos === -1) break;
      out += esc(src.slice(i, pos)) + '<mark>' + esc(src.slice(pos, pos + needle.length)) + '</mark>';
      i = pos + needle.length;
    }
    return out + esc(src.slice(i));
  }

  const ICONS = {
    menu: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/>',
    search: '<circle cx="11" cy="11" r="7"/><line x1="16.5" y1="16.5" x2="21" y2="21"/>',
    plus: '<line x1="12" y1="5" x2="12" y2="19"/><line x1="5" y1="12" x2="19" y2="12"/>',
    arrowRight: '<line x1="4" y1="12" x2="20" y2="12"/><polyline points="14 6 20 12 14 18"/>',
    arrowUpRight: '<line x1="7" y1="17" x2="17" y2="7"/><polyline points="8 7 17 7 17 16"/>',
    trash: '<polyline points="3 6 21 6"/><path d="M8 6V4h8v2"/><path d="M6 6l1 14h10l1-14"/><line x1="10" y1="11" x2="10" y2="17"/><line x1="14" y1="11" x2="14" y2="17"/>',
    edit: '<path d="M4 20h4L19 9l-4-4L4 16v4z"/><line x1="13.5" y1="6.5" x2="17.5" y2="10.5"/>',
    close: '<line x1="5" y1="5" x2="19" y2="19"/><line x1="19" y1="5" x2="5" y2="19"/>',
    check: '<polyline points="4 12 9.5 17.5 20 6.5"/>',
  };
  function icon(name, size = 18) {
    return `<svg class="icon" width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${ICONS[name] || ''}</svg>`;
  }

  /* ------------------------------------------------------------------ *
   *  State
   * ------------------------------------------------------------------ */
  const state = {
    meta: null,
    route: null,
    lastHash: '#/library',
    note: null,
    dirty: false,
    saving: false,
    renderToken: 0,
    cleanup: [],
    saveEditor: null,
    search: { results: [], index: -1, seq: 0, timer: null },
  };

  let activeModal = null;

  /* ------------------------------------------------------------------ *
   *  API
   * ------------------------------------------------------------------ */
  const staticCache = {};

  async function staticFetchJson(rel) {
    const res = await fetch(rel, { cache: 'no-store' });
    if (!res.ok) throw new Error(`Could not load ${rel} (${res.status})`);
    return res.json();
  }

  async function staticSearch(query) {
    const q = String(query || '').trim();
    if (!q) return [];
    if (!staticCache.search) staticCache.search = await staticFetchJson('data/search.json');
    const ql = q.toLowerCase();
    const results = [];
    for (const n of staticCache.search) {
      let score = 0;
      let where = null;
      let snippet = '';
      const titleL = (n.title || '').toLowerCase();
      if (titleL.includes(ql)) { score += 100 + (titleL.startsWith(ql) ? 20 : 0); where = 'title'; }
      if ((n.tags || []).some((t) => t.toLowerCase().includes(ql))) { score += 60; where = where || 'tag'; }
      const plain = n.plain || '';
      const pos = plain.toLowerCase().indexOf(ql);
      if (pos !== -1) {
        score += 10;
        if (where === null) where = 'content';
        const start = Math.max(0, pos - 48);
        const end = Math.min(plain.length, pos + q.length + 90);
        snippet = (start > 0 ? '…' : '') + plain.slice(start, end) + (end < plain.length ? '…' : '');
      } else if (where === null) {
        continue;
      }
      if (!snippet) snippet = (n.excerpt || '').slice(0, 140);
      results.push({
        path: n.path, title: n.title, folder: n.folder, color: n.color,
        updated: n.updated, words: n.words, where, snippet, _score: score,
      });
    }
    results.sort((a, b) => (b._score - a._score) || (b.updated - a.updated));
    results.forEach((r) => { delete r._score; });
    return results.slice(0, 20);
  }

  async function staticApi(path, opts = {}) {
    const method = String(opts.method || 'GET').toUpperCase();
    if (method !== 'GET') {
      throw new Error('This published copy is read-only. Edit notes in the Vault app on your computer.');
    }
    if (path === '/api/vault') return staticFetchJson('data/vault.json');
    if (path.startsWith('/api/note?path=')) {
      const p = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('path') || '';
      let meta = (state.meta && state.meta.notes.find((n) => n.path === p)) || null;
      if (!meta) {
        const v = await staticFetchJson('data/vault.json');
        state.meta = v;
        meta = v.notes.find((n) => n.path === p) || null;
      }
      if (!meta || !meta.data_file) throw new Error('Note not found');
      return staticFetchJson('data/notes/' + meta.data_file);
    }
    if (path.startsWith('/api/search?q=')) {
      const q = new URLSearchParams(path.slice(path.indexOf('?') + 1)).get('q') || '';
      return { results: await staticSearch(q) };
    }
    throw new Error('That action needs the Vault app running on your computer.');
  }

  async function api(path, opts = {}) {
    if (IS_STATIC) return staticApi(path, opts);
    const init = { method: opts.method || 'GET', headers: { Accept: 'application/json' } };
    if (opts.body !== undefined) {
      init.headers['Content-Type'] = 'application/json';
      init.body = typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    }
    const res = await fetch(path, init);
    let data = null;
    try { data = await res.json(); } catch (_) { /* ignore */ }
    if (!res.ok) throw new Error((data && data.error) || `Request failed (${res.status})`);
    return data;
  }

  async function refreshMeta() {
    state.meta = await api('/api/vault');
    const sub = $('#wordmark-sub');
    if (sub) sub.textContent = state.meta.name.toUpperCase();
  }

  /* ------------------------------------------------------------------ *
   *  Routing
   * ------------------------------------------------------------------ */
  const KNOWN_ROUTES = ['library', 'notes', 'note', 'new', 'links', 'tags', 'tag'];

  function parseHash() {
    const raw = (location.hash || '').replace(/^#/, '');
    const clean = raw.startsWith('/') ? raw : '/library';
    const qi = clean.indexOf('?');
    const pathPart = qi === -1 ? clean : clean.slice(0, qi);
    const params = new URLSearchParams(qi === -1 ? '' : clean.slice(qi + 1));
    const segs = pathPart.split('/').filter(Boolean);
    let name = (segs[0] || 'library').toLowerCase();
    if (!KNOWN_ROUTES.includes(name)) name = 'library';
    let arg = null;
    if (segs.length > 1) {
      try { arg = decodeURIComponent(segs.slice(1).join('/')); } catch (_) { arg = segs.slice(1).join('/'); }
    }
    return { name, arg, params };
  }

  async function onHashChange() {
    const nextHash = location.hash || '#/library';
    if (nextHash === state.lastHash) return;
    const r = parseHash();
    if (state.dirty) {
      const ok = await maybeConfirmDiscard();
      if (!ok) {
        history.replaceState(null, '', state.lastHash);
        return;
      }
      state.dirty = false;
      state.saving = false;
    }
    if (r.name === 'new') {
      history.replaceState(null, '', state.lastHash);
      openNewNoteModal({ title: r.params.get('title') || '', folder: r.params.get('folder') || '' });
      return;
    }
    state.lastHash = nextHash;
    await renderRoute(r);
  }

  function setActiveNav(r) {
    const active = r.name === 'note' ? 'notes' : (r.name === 'tag' ? 'tags' : r.name);
    $$('.topnav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === active));
  }

  function docTitle(r) {
    const name = state.meta ? state.meta.name : 'Vault';
    if (r.name === 'library') return `${name} — Vault`;
    if (r.name === 'notes') return 'All notes — Vault';
    if (r.name === 'note') return `${r.arg ? r.arg.split('/').pop().replace(/\.md$/i, '') : 'Note'} — Vault`;
    if (r.name === 'links') return 'Links — Vault';
    if (r.name === 'tags') return 'Tags — Vault';
    if (r.name === 'tag') return `#${r.arg} — Vault`;
    return 'Vault';
  }

  async function renderRoute(r) {
    state.cleanup.forEach((fn) => { try { fn(); } catch (_) { /* ignore */ } });
    state.cleanup = [];
    state.route = r;
    state.saveEditor = null;
    state.dirty = false;
    state.saving = false;
    state.note = null;
    closeDrawer();
    hideSearchPanel();
    document.title = docTitle(r);

    const hasSidebar = ['notes', 'note', 'links', 'tags', 'tag'].includes(r.name);
    document.body.classList.toggle('has-sidebar', hasSidebar);
    setActiveNav(r);

    const sidebar = $('#sidebar');
    sidebar.innerHTML = hasSidebar ? sidebarHTML() : '';
    renderDrawer();

    const view = $('#view');
    view.innerHTML = '';
    window.scrollTo(0, 0);
    const token = ++state.renderToken;

    if (r.name === 'library') viewLibrary(r);
    else if (r.name === 'notes') await viewNotes(r, token);
    else if (r.name === 'note') await viewNote(r, r.params.get('edit') === '1', token);
    else if (r.name === 'links') viewLinks(r);
    else if (r.name === 'tags') viewTags(r);
    else if (r.name === 'tag') viewTag(r);
    else viewLibrary(r);
    updateSyncButton();
  }

  /* ------------------------------------------------------------------ *
   *  GitHub sync button
   * ------------------------------------------------------------------ */
  function updateSyncButton() {
    const btn = $('#sync-btn');
    const label = $('#sync-label');
    if (!btn || !label) return;
    const s = (state.meta && state.meta.sync) || {};
    const show = !IS_STATIC && !!s.configured;
    btn.hidden = !show;
    if (!show) return;
    const syncing = btn.classList.contains('is-syncing');
    if (!syncing) {
      if (s.last_ok === false) {
        btn.classList.add('is-error');
        label.textContent = 'Sync failed';
      } else {
        btn.classList.remove('is-error');
        label.textContent = s.last_sync ? 'Synced' : 'Sync';
      }
    }
    btn.title = s.last_sync
      ? `Last synced ${fmtSyncTime(s.last_sync)} · push vault + site to GitHub`
      : 'Push vault + site to GitHub';
    btn.setAttribute('aria-label', btn.title);
  }

  async function handleSyncClick() {
    if (IS_STATIC) return;
    const btn = $('#sync-btn');
    const label = $('#sync-label');
    if (!btn || btn.disabled) return;
    if (state.dirty) {
      toast('Save or discard your edit before syncing.', 'error');
      return;
    }
    btn.disabled = true;
    btn.classList.add('is-syncing');
    btn.classList.remove('is-error');
    if (label) label.textContent = 'Syncing…';
    try {
      const res = await api('/api/sync', { method: 'POST', body: {} });
      state.meta = await api('/api/vault');
      const s = state.meta.sync || {};
      const el = document.querySelector('[data-sync-line]');
      if (el) el.textContent = s.last_sync ? 'Last synced ' + fmtSyncTime(s.last_sync) : 'Not synced yet';
      if (label) label.textContent = 'Synced';
      btn.title = s.last_sync ? `Last synced ${fmtSyncTime(s.last_sync)} · push vault + site to GitHub` : 'Push vault + site to GitHub';
      let msg;
      if (res.committed && res.deployed) msg = `Synced — ${res.changed_files} file${res.changed_files === 1 ? '' : 's'} pushed, site published`;
      else if (res.committed) msg = `Synced to GitHub — ${res.changed_files} file${res.changed_files === 1 ? '' : 's'} committed`;
      else if (res.deployed) msg = 'Site published to GitHub Pages';
      else msg = 'Already in sync with GitHub';
      toast(msg);
    } catch (err) {
      btn.classList.add('is-error');
      if (label) label.textContent = 'Sync failed';
      toast(err.message, 'error');
      setTimeout(() => {
        if (!btn.classList.contains('is-syncing') && btn.classList.contains('is-error') && label) label.textContent = 'Sync';
      }, 5000);
    } finally {
      btn.disabled = false;
      btn.classList.remove('is-syncing');
    }
  }

  /* ------------------------------------------------------------------ *
   *  Sidebar, tree & drawer
   * ------------------------------------------------------------------ */
  function treeHTML(activePath) {
    const m = state.meta;
    const groups = [];
    if (m.root.count > 0) groups.push({ path: '', color: 'cream', count: m.root.count });
    m.folders.forEach((f) => groups.push(f));
    const noteLink = (n) => `<a class="tree-note${n.path === activePath ? ' active' : ''}" data-title="${esc(n.title)}" href="#/note/${enc(n.path)}">${esc(n.title)}</a>`;
    const groupsHtml = groups.map((g) => {
      const notes = m.notes
        .filter((n) => n.folder === g.path)
        .sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
      const folderHref = `#/notes?folder=${g.path === '' ? '__root__' : enc(g.path)}`;
      const header = `<a class="tree-folder" href="${folderHref}" title="${esc(g.path || 'Root notes')}"><span class="folder-dot dot-${g.color}"></span><span class="tree-folder-name">${esc(g.path || 'Root notes')}</span><span class="side-count">${g.count}</span></a>`;
      return `<div class="tree-group">${header}${notes.map(noteLink).join('')}</div>`;
    }).join('');
    return `<div class="tree" data-tree>${groupsHtml}<div class="tree-empty t-caption" hidden>NO NOTES MATCH</div></div>`;
  }

  function sidebarHTML() {
    const m = state.meta;
    const r = state.route || { name: 'library' };
    const activeName = r.name === 'note' ? 'notes' : (r.name === 'tag' ? 'tags' : r.name);
    const activePath = r.name === 'note' ? r.arg : null;
    const links = [
      ['library', 'Library', '#/library', null],
      ['notes', 'All notes', '#/notes', m.stats.notes],
      ['links', 'Links', '#/links', m.stats.links],
      ['tags', 'Tags', '#/tags', m.stats.tags],
    ];
    const nav = links.map(([key, label, href, count]) =>
      `<a class="side-link${activeName === key ? ' active' : ''}" href="${href}"><span>${label}</span>${count !== null ? `<span class="side-count">${count}</span>` : ''}</a>`
    ).join('');
    const tags = m.tags.length
      ? `<div class="side-block"><div class="t-caption side-head">TAGS</div><div class="side-tags">${m.tags.slice(0, 14).map((t) => `<a class="side-tag" href="#/tag/${enc(t.name)}">#${esc(t.name)}</a>`).join('')}</div></div>`
      : '';
    return `
      <div class="side-block">
        <div class="t-caption side-head">VAULT</div>
        <nav class="side-nav" aria-label="Views">${nav}</nav>
      </div>
      <div class="side-block">
        <div class="t-caption side-head">FOLDERS &amp; NOTES</div>
        <input class="side-filter side-filter-input" type="search" placeholder="Filter notes" aria-label="Filter notes" autocomplete="off">
        ${treeHTML(activePath)}
      </div>
      ${tags}
      <div class="side-foot">
        <div class="t-caption side-head side-head-flush">ON THIS MACHINE</div>
        <div class="side-path">${esc(m.path)}</div>
        <div class="t-caption side-head side-head-flush">PLAIN MARKDOWN · LOCAL ONLY</div>
      </div>`;
  }

  function renderDrawer() {
    const drawer = $('#drawer');
    if (!state.meta) return;
    const r = state.route || { name: 'library' };
    const activeName = r.name === 'note' ? 'notes' : (r.name === 'tag' ? 'tags' : r.name);
    const links = [
      ['library', 'Library', '#/library'],
      ['notes', 'All notes', '#/notes'],
      ['links', 'Links', '#/links'],
      ['tags', 'Tags', '#/tags'],
    ];
    const drawerNav = links.map(([key, label, href]) => `<a class="${activeName === key ? 'active' : ''}" href="${href}">${label}</a>`).join('');
    const tags = state.meta.tags.length
      ? `<div class="side-block"><div class="t-caption side-head side-head-flush">TAGS</div><div class="side-tags" style="padding:0">${state.meta.tags.slice(0, 14).map((t) => `<a class="side-tag" href="#/tag/${enc(t.name)}">#${esc(t.name)}</a>`).join('')}</div></div>`
      : '';
    drawer.innerHTML = `
      <div class="drawer-head">
        <a class="wordmark" href="#/library">Vault</a>
        <button class="icon-btn" id="drawer-close" type="button" aria-label="Close menu">${icon('close', 18)}</button>
      </div>
      <div class="drawer-body">
        <input class="drawer-search" id="drawer-search" type="search" placeholder="Search notes, then press Enter" aria-label="Search notes" autocomplete="off">
        <nav class="drawer-nav" aria-label="Primary mobile">${drawerNav}</nav>
        <div class="side-block">
          <div class="t-caption side-head side-head-flush">FOLDERS &amp; NOTES</div>
          ${treeHTML(r.name === 'note' ? r.arg : null)}
        </div>
        ${tags}
        <div class="side-foot" style="padding-left:0;padding-right:0">
          <div class="t-caption side-head side-head-flush">ON THIS MACHINE</div>
          <div class="side-path">${esc(state.meta.path)}</div>
        </div>
      </div>`;
  }

  function openDrawer() {
    const drawer = $('#drawer');
    const scrim = $('#drawer-scrim');
    drawer.classList.add('open');
    drawer.setAttribute('aria-hidden', 'false');
    scrim.hidden = false;
    document.body.classList.add('drawer-open');
    const btn = $('#menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'true');
  }

  function closeDrawer() {
    const drawer = $('#drawer');
    if (!drawer) return;
    drawer.classList.remove('open');
    drawer.setAttribute('aria-hidden', 'true');
    const scrim = $('#drawer-scrim');
    if (scrim) scrim.hidden = true;
    document.body.classList.remove('drawer-open');
    const btn = $('#menu-btn');
    if (btn) btn.setAttribute('aria-expanded', 'false');
  }

  function filterTreesIn(q, root = document) {
    const needle = (q || '').trim().toLowerCase();
    $$('.tree', root).forEach((tree) => {
      let anyVisible = false;
      $$('.tree-group', tree).forEach((group) => {
        let groupVisible = false;
        const notes = $$('.tree-note', group);
        notes.forEach((a) => {
          const match = !needle || (a.dataset.title || '').toLowerCase().includes(needle);
          a.hidden = !match;
          if (match) groupVisible = true;
        });
        const hide = !!needle && notes.length > 0 && !groupVisible;
        group.classList.toggle('is-hidden', hide);
        if (!hide) anyVisible = true;
      });
      const empty = $('.tree-empty', tree);
      if (empty) empty.hidden = !needle || anyVisible;
    });
  }

  /* ------------------------------------------------------------------ *
   *  Toasts & modals
   * ------------------------------------------------------------------ */
  function toast(message, kind = 'ok') {
    const root = $('#toast-root');
    if (!root) return;
    const el = document.createElement('div');
    el.className = 'toast' + (kind === 'error' ? ' toast-error' : '');
    el.innerHTML = (kind === 'error' ? '' : icon('check', 16)) + `<span>${esc(message)}</span>`;
    root.appendChild(el);
    setTimeout(() => {
      el.classList.add('toast-out');
      setTimeout(() => el.remove(), 230);
    }, 2600);
  }

  function openModal({ html, onMount, onEscape }) {
    const root = $('#modal-root');
    root.innerHTML = html;
    document.body.classList.add('modal-open');
    const scrim = root.firstElementChild;
    const modal = $('.modal', root);
    const escHandler = onEscape || (() => closeModal());
    const focusables = () => $$('a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])', modal).filter((el) => el.offsetParent !== null);
    const onKey = (e) => {
      if (e.key === 'Escape') { e.preventDefault(); escHandler(); return; }
      if (e.key === 'Tab') {
        const els = focusables();
        if (!els.length) return;
        const first = els[0];
        const last = els[els.length - 1];
        if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
        else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
      }
    };
    document.addEventListener('keydown', onKey);
    if (scrim) scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) escHandler(); });
    activeModal = { cleanup: () => document.removeEventListener('keydown', onKey) };
    if (onMount) onMount(modal, () => closeModal());
    return modal;
  }

  function closeModal() {
    if (activeModal && activeModal.cleanup) activeModal.cleanup();
    activeModal = null;
    const root = $('#modal-root');
    if (root) root.innerHTML = '';
    document.body.classList.remove('modal-open');
  }

  function confirmModal({ eyebrow, title, body, confirmLabel = 'Confirm', cancelLabel = 'Cancel' }) {
    return new Promise((resolve) => {
      let settled = false;
      const finish = (val) => {
        if (settled) return;
        settled = true;
        closeModal();
        resolve(val);
      };
      openModal({
        html: `<div class="modal-scrim"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="confirm-title">
            <div class="t-eyebrow">${esc(eyebrow)}</div>
            <h2 class="t-headline modal-title" id="confirm-title">${esc(title)}</h2>
            <p class="t-body modal-body">${esc(body)}</p>
            <div class="modal-actions">
              <button type="button" class="pill pill-secondary" data-cancel>${esc(cancelLabel)}</button>
              <button type="button" class="pill pill-primary" data-confirm>${esc(confirmLabel)}</button>
            </div>
          </div></div>`,
        onEscape: () => finish(false),
        onMount: (modal) => {
          $('[data-cancel]', modal).addEventListener('click', () => finish(false));
          $('[data-confirm]', modal).addEventListener('click', () => finish(true));
          $('[data-confirm]', modal).focus();
        },
      });
    });
  }

  function maybeConfirmDiscard() {
    return confirmModal({
      eyebrow: 'UNSAVED CHANGES',
      title: 'Leave without saving?',
      body: 'Your edits to this note haven’t been saved yet. Leaving now will discard them.',
      confirmLabel: 'Discard changes',
      cancelLabel: 'Keep editing',
    });
  }

  // Used by "New note" buttons: if the editor has unsaved edits, confirm and
  // really discard them (re-render the current view from disk) before opening.
  async function openNewNoteWithGuard(prefill) {
    if (state.dirty) {
      const ok = await maybeConfirmDiscard();
      if (!ok) return;
      state.dirty = false;
      state.saving = false;
      if (state.route) await renderRoute(state.route);
    }
    openNewNoteModal(prefill);
  }

  function openNewNoteModal(prefill = {}) {
    if (!state.meta) return;
    const m = state.meta;
    const folderOptions = ['<option value="">Root notes (vault root)</option>']
      .concat(m.folders.map((f) => `<option value="${esc(f.path)}">${esc(f.path)}</option>`))
      .concat('<option value="__new__">+ New folder…</option>')
      .join('');
    openModal({
      html: `<div class="modal-scrim"><div class="modal" role="dialog" aria-modal="true" aria-labelledby="new-note-title">
          <div class="t-eyebrow">NEW NOTE</div>
          <h2 class="t-headline modal-title" id="new-note-title">Start something new.</h2>
          <form class="modal-form" id="new-note-form" novalidate>
            <div class="field">
              <label class="t-caption field-label" for="new-title">TITLE</label>
              <input class="text-input" id="new-title" type="text" placeholder="Note title" autocomplete="off" value="${esc(prefill.title || '')}">
            </div>
            <div class="field">
              <label class="t-caption field-label" for="new-folder">FOLDER</label>
              <select class="text-input select-input" id="new-folder">${folderOptions}</select>
            </div>
            <div class="field" id="new-folder-wrap" hidden>
              <label class="t-caption field-label" for="new-folder-name">NEW FOLDER NAME</label>
              <input class="text-input" id="new-folder-name" type="text" placeholder="e.g. Projects or Projects/2027" autocomplete="off">
            </div>
            <div class="new-path" id="new-path-preview"></div>
            <div class="form-error" id="new-note-error" role="alert" hidden></div>
            <div class="modal-actions">
              <button type="button" class="pill pill-secondary" data-modal-cancel>Cancel</button>
              <button type="submit" class="pill pill-primary" id="new-note-submit">Create note</button>
            </div>
          </form>
        </div></div>`,
      onMount: (modal, close) => {
        const form = $('#new-note-form', modal);
        const titleIn = $('#new-title', modal);
        const folderSel = $('#new-folder', modal);
        const folderWrap = $('#new-folder-wrap', modal);
        const folderName = $('#new-folder-name', modal);
        const pathPrev = $('#new-path-preview', modal);
        const errBox = $('#new-note-error', modal);
        const submit = $('#new-note-submit', modal);

        let pf = (prefill.folder || '').replace(/^\/+|\/+$/g, '');
        if (pf && !m.folders.some((f) => f.path === pf)) {
          folderSel.value = '__new__';
          folderWrap.hidden = false;
          folderName.value = pf;
        } else {
          folderSel.value = pf;
        }
        const syncFolder = () => { folderWrap.hidden = folderSel.value !== '__new__'; };
        const updatePath = () => {
          const folder = folderSel.value === '__new__' ? sanitizeFolderPath(folderName.value) : folderSel.value;
          const title = sanitizeTitle(titleIn.value) || 'Untitled';
          pathPrev.textContent = m.path + '/' + (folder ? folder + '/' : '') + title + '.md';
        };
        folderSel.addEventListener('change', () => {
          syncFolder();
          updatePath();
          if (folderSel.value === '__new__') folderName.focus();
        });
        titleIn.addEventListener('input', () => { errBox.hidden = true; updatePath(); });
        folderName.addEventListener('input', () => { errBox.hidden = true; updatePath(); });
        $('[data-modal-cancel]', modal).addEventListener('click', () => close());
        syncFolder();
        updatePath();
        setTimeout(() => { titleIn.focus(); titleIn.select(); }, 30);

        const showErr = (msg) => {
          errBox.textContent = msg;
          errBox.hidden = false;
        };

        form.addEventListener('submit', async (e) => {
          e.preventDefault();
          errBox.hidden = true;
          const title = titleIn.value.trim();
          let folder = folderSel.value;
          if (folder === '__new__') folder = folderName.value.trim();
          if (!title) {
            showErr('Give the note a title first.');
            titleIn.focus();
            return;
          }
          submit.disabled = true;
          submit.textContent = 'Creating…';
          try {
            const res = await api('/api/note', { method: 'POST', body: { title, folder, content: '' } });
            close();
            state.dirty = false;
            state.saving = false;
            await refreshMeta();
            toast('Note created — start writing');
            const target = '#/note/' + enc(res.path) + '?edit=1';
            if (location.hash === target) {
              state.lastHash = target;
              await renderRoute(parseHash());
            } else {
              location.hash = target;
            }
          } catch (err) {
            showErr(err.message);
            submit.disabled = false;
            submit.textContent = 'Create note';
          }
        });
      },
    });
  }

  /* ------------------------------------------------------------------ *
   *  Search (top bar)
   * ------------------------------------------------------------------ */
  function bindSearch() {
    const input = $('#search-input');
    const panel = $('#search-panel');
    if (!input || !panel) return;

    input.addEventListener('input', () => {
      clearTimeout(state.search.timer);
      const q = input.value.trim();
      if (!q) { hideSearchPanel(); return; }
      state.search.timer = setTimeout(() => runSearch(q), 120);
    });

    input.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        if (!state.search.results.length) return;
        moveSearch(1);
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        if (!state.search.results.length) return;
        moveSearch(-1);
      } else if (e.key === 'Enter') {
        e.preventDefault();
        const pick = state.search.results[state.search.index >= 0 ? state.search.index : 0];
        if (pick) openSearchResult(pick);
        else if (input.value.trim()) {
          const target = '#/notes?q=' + enc(input.value.trim());
          hideSearchPanel();
          input.blur();
          if (location.hash === target) renderRoute(parseHash());
          else location.hash = target;
        }
      } else if (e.key === 'Escape') {
        input.value = '';
        hideSearchPanel();
        input.blur();
      }
    });

    input.addEventListener('focus', () => { if (input.value.trim()) runSearch(input.value.trim()); });

    panel.addEventListener('mousemove', (e) => {
      const item = e.target.closest('.search-item');
      if (!item) return;
      const idx = Number(item.dataset.idx);
      if (idx !== state.search.index) {
        state.search.index = idx;
        $$('.search-item', panel).forEach((a) => a.classList.toggle('is-active', Number(a.dataset.idx) === idx));
      }
    });
  }

  async function runSearch(q) {
    const seq = ++state.search.seq;
    const panel = $('#search-panel');
    const input = $('#search-input');
    try {
      const res = await api('/api/search?q=' + enc(q));
      if (seq !== state.search.seq) return;
      state.search.results = res.results || [];
      state.search.index = state.search.results.length ? 0 : -1;
      renderSearchPanel(q);
    } catch (err) {
      if (seq !== state.search.seq) return;
      panel.innerHTML = `<div class="search-empty t-body-sm">${esc(err.message)}</div>`;
      panel.hidden = false;
      if (input) input.setAttribute('aria-expanded', 'true');
    }
  }

  function renderSearchPanel(q) {
    const panel = $('#search-panel');
    const input = $('#search-input');
    const results = state.search.results;
    const head = `<div class="search-head t-caption">${results.length} NOTE${results.length === 1 ? '' : 'S'} FOUND</div>`;
    const items = results.map((r, i) => `
      <a class="search-item${i === state.search.index ? ' is-active' : ''}" data-idx="${i}" href="#/note/${enc(r.path)}">
        <span class="search-item-main">
          <span class="search-title">${esc(r.title)}</span>
          <span class="t-caption">${esc(folderLabel(r))} · ${fmtDate(r.updated)}</span>
        </span>
        <span class="t-body-sm search-snippet">${highlightSnippet(r.snippet, q)}</span>
      </a>`).join('');
    const empty = `<div class="search-empty t-body-sm">No notes match “${esc(q)}”. Press Enter to search the full vault.</div>`;
    panel.innerHTML = head + (results.length ? items : empty);
    panel.hidden = false;
    if (input) input.setAttribute('aria-expanded', 'true');
    panel.scrollTop = 0;
  }

  function hideSearchPanel() {
    const panel = $('#search-panel');
    const input = $('#search-input');
    if (panel) panel.hidden = true;
    if (input) input.setAttribute('aria-expanded', 'false');
    state.search.index = -1;
  }

  function moveSearch(delta) {
    const n = state.search.results.length;
    if (!n) return;
    state.search.index = (state.search.index + delta + n) % n;
    const panel = $('#search-panel');
    $$('.search-item', panel).forEach((a) => {
      const active = Number(a.dataset.idx) === state.search.index;
      a.classList.toggle('is-active', active);
      if (active) a.scrollIntoView({ block: 'nearest' });
    });
  }

  function openSearchResult(r) {
    const input = $('#search-input');
    hideSearchPanel();
    if (input) input.blur();
    const target = '#/note/' + enc(r.path);
    if (location.hash === target) renderRoute(parseHash());
    else location.hash = target;
  }

  /* ------------------------------------------------------------------ *
   *  Shared fragments
   * ------------------------------------------------------------------ */
  const BLOCK_COLORS = ['lilac', 'lime', 'cream', 'mint', 'pink', 'coral'];

  function folderColor(filePath) {
    if (!state.meta) return 'cream';
    if (!filePath) return 'cream';
    const f = state.meta.folders.find((x) => x.path === filePath);
    return f ? f.color : 'lilac';
  }

  function footerHTML() {
    const m = state.meta;
    const st = m.stats;
    const sync = m.sync || {};
    const repoUrl = m.repo_url || sync.repo_url || null;
    const pagesUrl = m.pages_url || sync.pages_url || null;
    const canSync = !IS_STATIC && !!sync.configured;
    const storageLines = [
      '<span class="footer-static">Plain .md files</span>',
      `<span class="footer-static">${st.notes} note${st.notes === 1 ? '' : 's'} · ${fmtNum(st.words)} words</span>`,
    ];
    if (IS_STATIC) {
      storageLines.push('<span class="footer-static">Read-only Pages snapshot</span>');
    } else if (canSync) {
      storageLines.push(`<span class="footer-static" data-sync-line>${sync.last_sync && sync.last_ok !== false ? 'Last synced ' + fmtSyncTime(sync.last_sync) : sync.last_ok === false ? 'Last sync failed' : 'Not synced yet'}</span>`);
    } else {
      storageLines.push('<span class="footer-static">Nothing leaves this machine</span>');
    }
    if (repoUrl) storageLines.push(`<a href="${esc(repoUrl)}" target="_blank" rel="noopener noreferrer">GitHub repository ↗</a>`);
    if (pagesUrl) storageLines.push(`<a href="${esc(pagesUrl)}" target="_blank" rel="noopener noreferrer">Open on GitHub Pages ↗</a>`);
    const folderLinks = [];
    if (m.root.count > 0) folderLinks.push(`<a href="#/notes?folder=__root__">Root notes <span class="footer-count">${m.root.count}</span></a>`);
    m.folders.forEach((f) => folderLinks.push(`<a href="#/notes?folder=${enc(f.path)}">${esc(f.path)} <span class="footer-count">${f.count}</span></a>`));
    if (!folderLinks.length) folderLinks.push('<span class="footer-static">No folders yet</span>');
    return `<footer class="footer">
      <div class="wrap">
        <div class="footer-top">
          <div class="footer-brand">
            <a class="footer-wordmark" href="#/library">Vault</a>
            <p class="t-body-sm footer-tagline">A local, Markdown-first reading room for the Obsidian vault at <span class="mono-inline">${esc(m.name)}</span>.</p>
          </div>
          <div class="footer-col">
            <div class="t-caption footer-head">BROWSE</div>
            <a href="#/library">Library</a>
            <a href="#/notes">All notes</a>
            <a href="#/links">Links</a>
            <a href="#/tags">Tags</a>
          </div>
          <div class="footer-col">
            <div class="t-caption footer-head">FOLDERS</div>
            ${folderLinks.join('')}
          </div>
          <div class="footer-col">
            <div class="t-caption footer-head">STORAGE</div>
            ${storageLines.join('')}
          </div>
        </div>
        <div class="footer-bottom">
          <span class="t-caption">${esc(m.name.toUpperCase())} · ${st.notes} NOTE${st.notes === 1 ? '' : 'S'} · ${st.folders} FOLDER${st.folders === 1 ? '' : 'S'}</span>
          <span class="t-caption">LOCAL VAULT · MARKDOWN · NO LOCK-IN</span>
        </div>
      </div>
    </footer>`;
  }

  function noteCardHTML(n, isSearch = false, query = '') {
    const excerpt = isSearch
      ? highlightSnippet(n.snippet || '', query)
      : esc(n.excerpt || 'Empty note — open to start writing.');
    const foot = n.words != null ? `${fmtNum(n.words)} WORDS · ${readMin(n.words)} MIN READ` : '';
    return `<a class="note-card" href="#/note/${enc(n.path)}">
      <span class="note-card-inner">
        <span class="t-caption">${esc(folderLabel(n))} · ${fmtDate(n.updated)}</span>
        <span class="t-card-title card-name">${esc(n.title)}</span>
        <span class="t-body-sm card-excerpt">${excerpt}</span>
        <span class="card-foot"><span class="t-caption">${foot}</span>${icon('arrowUpRight', 16)}</span>
      </span>
    </a>`;
  }

  function noteTileHTML(n) {
    return `<a class="note-tile" href="#/note/${enc(n.path)}">
      <span class="t-caption tile-meta">${esc(folderLabel(n))} · ${fmtDate(n.updated)}</span>
      <span class="tile-title">${esc(n.title)}</span>
      <span class="t-body-sm tile-excerpt">${n.excerpt ? esc(n.excerpt) : 'Empty note — open to start writing.'}</span>
      <span class="tile-foot">
        <span class="t-caption">${fmtNum(n.words)} WORDS · ${readMin(n.words)} MIN READ</span>
        <span class="tile-arrow">${icon('arrowUpRight', 18)}</span>
      </span>
    </a>`;
  }

  function emptyBlockHTML({ color, eyebrow, title, body, action }) {
    return `<div class="wrap block-wrap"><div class="block block-${color} empty-state">
      <div class="t-eyebrow">${esc(eyebrow)}</div>
      <h2 class="t-display-lg">${esc(title)}</h2>
      <p class="t-body-lg">${body}</p>
      ${action || ''}
    </div></div>`;
  }

  /* ------------------------------------------------------------------ *
   *  View · Library
   * ------------------------------------------------------------------ */
  function viewLibrary() {
    const m = state.meta;
    const st = m.stats;
    const view = $('#view');
    const sorted = [...m.notes].sort((a, b) => b.updated - a.updated);
    const latest = sorted[0] || null;
    const recent = sorted.slice(0, 3);
    const boards = [];
    if (m.root.count > 0) boards.push({ ...m.root, name: 'Root notes', notes: m.notes.filter((n) => !n.folder) });
    m.folders
      .filter((f) => m.notes.some((n) => n.folder === f.path))
      .forEach((f) => boards.push({ ...f, name: f.path, notes: m.notes.filter((n) => n.folder === f.path) }));

    const folderWord = st.folders === 1 ? 'folder' : 'folders';
    const placeText = st.folders === 0 ? 'at the vault root' : `in ${st.folders} ${folderWord}`;
    const boardColors = ['lilac', 'lime', 'cream'];

    const marqueeItems = [
      `${st.notes} NOTE${st.notes === 1 ? '' : 'S'}`,
      `${st.folders} FOLDER${st.folders === 1 ? '' : 'S'}`,
      `${st.links} WIKILINK${st.links === 1 ? '' : 'S'}`,
      `${fmtNum(st.words)} WORDS`,
      'PLAIN MARKDOWN',
      'STORED LOCALLY',
      m.name.toUpperCase(),
      'READ · WRITE · LINK',
    ];
    const half = marqueeItems.concat(marqueeItems)
      .map((t) => `<span class="marquee-item">${esc(t)}<span class="marquee-dot"></span></span>`).join('');

    let heroCopy;
    if (latest) {
      heroCopy = `
        <div class="t-eyebrow hero-eyebrow">OBSIDIAN VAULT · ${esc(m.name)}</div>
        <h1 class="t-display-xl hero-title">Everything you’ve written, on one clean canvas.</h1>
        <p class="t-body-lg hero-lead">A local reading room for your Obsidian vault. ${st.notes} note${st.notes === 1 ? '' : 's'} ${placeText} — plain Markdown on disk, read and edited right here.</p>
        <div class="pill-row hero-actions">
          <a class="pill pill-primary" href="#/note/${enc(latest.path)}">Open latest note ${icon('arrowRight', 18)}</a>
          <a class="pill pill-secondary" href="#/notes">Browse all notes</a>
        </div>
        <div class="t-caption hero-meta">LAST EDITED ${fmtDate(latest.updated)} · ${fmtNum(st.words)} WORDS · ${st.links} WIKILINK${st.links === 1 ? '' : 'S'} · STORED LOCALLY</div>`;
    } else {
      heroCopy = `
        <div class="t-eyebrow hero-eyebrow">OBSIDIAN VAULT · ${esc(m.name)}</div>
        <h1 class="t-display-xl hero-title">A clean desk for everything you’ll write.</h1>
        <p class="t-body-lg hero-lead">This vault is empty. Create your first note and it becomes a plain Markdown file inside <span class="mono-inline">${esc(m.path)}</span>.</p>
        <div class="pill-row hero-actions">
          <button type="button" class="pill pill-primary" data-new-note>${icon('plus', 18)} Create first note</button>
        </div>`;
    }

    const stickyBoard = recent.length
      ? `<div class="sticky-board" aria-label="Recently edited notes">
          ${recent.map((n, i) => `<a class="sticky sticky-${i + 1}" style="background:var(--block-${boardColors[i]})" href="#/note/${enc(n.path)}">
              <span class="t-caption">${esc(folderLabel(n))} · ${fmtDate(n.updated)}</span>
              <span class="sticky-title">${esc(n.title)}</span>
              <span class="t-caption sticky-foot">${fmtNum(n.words)} WORDS · ${readMin(n.words)} MIN</span>
            </a>`).join('')}
        </div>`
      : '';

    const boardsHTML = boards.map((b) => {
      const words = b.notes.reduce((a, n) => a + n.words, 0);
      const newest = Math.max(...b.notes.map((n) => n.updated));
      const sortedNotes = [...b.notes].sort((a, c) => c.updated - a.updated);
      return `<section class="wrap block-wrap"><article class="block block-${b.color} folder-block">
          <div class="block-head">
            <div>
              <div class="t-eyebrow">${b.path === '' ? 'VAULT ROOT' : 'FOLDER'} · ${b.notes.length} NOTE${b.notes.length === 1 ? '' : 'S'}</div>
              <h2 class="t-display-lg block-title">${esc(b.name)}</h2>
            </div>
            <div class="block-side">
              <span class="t-caption">${fmtNum(words)} WORDS · UPDATED ${fmtDate(newest)}</span>
              <a class="pill pill-secondary" href="#/notes?folder=${b.path === '' ? '__root__' : enc(b.path)}">View folder</a>
            </div>
          </div>
          <div class="note-tiles">${sortedNotes.map(noteTileHTML).join('')}</div>
        </article></section>`;
    }).join('');

    const navyHTML = `<section class="wrap block-wrap"><div class="block block-navy under-block">
        <div class="under-copy">
          <div class="t-eyebrow">UNDER THE HOOD</div>
          <h2 class="t-display-lg under-title">Plain Markdown. No lock-in.</h2>
          <p class="t-body-lg under-lead">Every note is a .md file in one folder on this machine. Edits save straight to disk, so Obsidian picks up the change the moment you switch back.</p>
        </div>
        <dl class="receipt">
          <div class="receipt-row"><dt class="t-caption">NOTES</dt><dd class="receipt-val">${st.notes}</dd></div>
          <div class="receipt-row"><dt class="t-caption">FOLDERS</dt><dd class="receipt-val">${st.folders}</dd></div>
          <div class="receipt-row"><dt class="t-caption">WIKILINKS</dt><dd class="receipt-val">${st.links}${st.unresolved_links ? ` <span class="receipt-sub">${st.unresolved_links} UNRESOLVED</span>` : ''}</dd></div>
          <div class="receipt-row"><dt class="t-caption">WORDS</dt><dd class="receipt-val">${fmtNum(st.words)}</dd></div>
          <div class="receipt-row"><dt class="t-caption">TAGS</dt><dd class="receipt-val">${st.tags}</dd></div>
          <div class="receipt-row receipt-row-path"><dt class="t-caption">VAULT PATH</dt><dd class="receipt-path">${esc(m.path)}</dd></div>
        </dl>
      </div></section>`;

    view.innerHTML = `
      <div class="marquee" aria-hidden="true"><div class="marquee-track">${half}${half}</div></div>
      <div class="wrap hero${recent.length ? '' : ' hero-plain'}">
        <div class="hero-copy">${heroCopy}</div>
        ${stickyBoard}
      </div>
      ${boardsHTML}
      ${navyHTML}
      ${footerHTML()}`;
  }

  /* ------------------------------------------------------------------ *
   *  View · Notes (all / folder / search results)
   * ------------------------------------------------------------------ */
  async function viewNotes(r, token) {
    const m = state.meta;
    const view = $('#view');
    const q = (r.params.get('q') || '').trim();
    const folderParam = r.params.get('folder');

    if (q) {
      let results = [];
      try {
        const res = await api('/api/search?q=' + enc(q));
        results = res.results || [];
      } catch (err) {
        toast(err.message, 'error');
      }
      if (token !== state.renderToken) return;
      const grid = results.length
        ? `<div class="wrap page-grid"><div class="card-grid">${results.map((x) => noteCardHTML(x, true, q)).join('')}</div></div>`
        : emptyBlockHTML({
            color: 'pink', eyebrow: 'NO MATCHES', title: 'Nothing matched that search.',
            body: `No note title, tag or line of text contains “${esc(q)}”. Try a shorter word, or browse everything.`,
            action: `<div class="pill-row"><a class="pill pill-primary" href="#/notes">Browse all notes</a><a class="pill pill-secondary" href="#/library">Library</a></div>`,
          });
      view.innerHTML = `
        <div class="wrap page-head">
          <div class="t-eyebrow">SEARCH · ${results.length} RESULT${results.length === 1 ? '' : 'S'}</div>
          <h1 class="t-display-lg page-title">“${esc(q)}”</h1>
          <p class="t-body-lg page-lead">Matches in titles, tags and note text, ranked by relevance.</p>
          <div class="tab-row">
            <a class="tab active" href="#/notes?q=${enc(q)}">Results <span class="tab-count">${results.length}</span></a>
            <a class="tab" href="#/notes">Clear search</a>
          </div>
        </div>
        ${grid}
        ${footerHTML()}`;
      return;
    }

    let selected = 'all';
    let filtered = m.notes;
    if (folderParam === '__root__') {
      selected = '__root__';
      filtered = m.notes.filter((n) => !n.folder);
    } else if (folderParam) {
      selected = folderParam;
      filtered = m.notes.filter((n) => n.folder === folderParam || n.folder.startsWith(folderParam + '/'));
    }

    const tabs = [`<a class="tab${selected === 'all' ? ' active' : ''}" href="#/notes">All notes <span class="tab-count">${m.notes.length}</span></a>`];
    if (m.root.count > 0) tabs.push(`<a class="tab${selected === '__root__' ? ' active' : ''}" href="#/notes?folder=__root__">Root notes <span class="tab-count">${m.root.count}</span></a>`);
    m.folders.forEach((f) => tabs.push(`<a class="tab${selected === f.path ? ' active' : ''}" href="#/notes?folder=${enc(f.path)}">${esc(f.path)} <span class="tab-count">${f.count}</span></a>`));

    let eyebrow;
    let title;
    let lead;
    let newFolder = '';
    if (selected === 'all') {
      eyebrow = `ALL NOTES · ${m.notes.length} TOTAL`;
      title = 'Every note in the vault.';
      lead = 'All of your Markdown files in one place — click any card to read, edit, or follow its links.';
    } else if (selected === '__root__') {
      eyebrow = `VAULT ROOT · ${filtered.length} NOTE${filtered.length === 1 ? '' : 'S'}`;
      title = 'Root notes.';
      lead = 'Notes that live at the top level of the vault, outside any folder.';
    } else {
      eyebrow = `FOLDER · ${filtered.length} NOTE${filtered.length === 1 ? '' : 'S'}`;
      title = selected;
      lead = `Every note filed under ${selected}.`;
      newFolder = selected;
    }

    const grid = filtered.length
      ? `<div class="wrap page-grid"><div class="card-grid">${filtered.map((n) => noteCardHTML(n)).join('')}</div></div>`
      : emptyBlockHTML({
          color: selected === 'all' ? 'mint' : 'cream',
          eyebrow: selected === 'all' ? 'EMPTY VAULT' : 'NOTHING HERE YET',
          title: selected === 'all' ? 'No notes yet.' : 'This folder is empty.',
          body: selected === 'all'
            ? `Create your first note — it becomes a plain Markdown file inside <span class="mono-inline">${esc(m.path)}</span>, ready for Obsidian too.`
            : `Start a note in this folder and it will show up here the moment you save it.`,
          action: IS_STATIC
            ? `<div class="pill-row"><a class="pill pill-primary" href="#/notes">All notes</a><a class="pill pill-secondary" href="#/library">Back to library</a></div>`
            : `<div class="pill-row"><button type="button" class="pill pill-primary" data-new-note data-folder="${esc(newFolder)}">${icon('plus', 18)} New note</button><a class="pill pill-secondary" href="#/library">Back to library</a></div>`,
        });

    view.innerHTML = `
      <div class="wrap page-head">
        <div class="t-eyebrow">${esc(eyebrow)}</div>
        <h1 class="t-display-lg page-title">${esc(title)}</h1>
        <p class="t-body-lg page-lead">${esc(lead)}</p>
        <div class="tab-row">${tabs.join('')}</div>
      </div>
      ${grid}
      ${footerHTML()}`;
  }

  /* ------------------------------------------------------------------ *
   *  View · Reader & Editor (a single note)
   * ------------------------------------------------------------------ */
  function noteMetaRows(note) {
    return [
      ['FOLDER', folderLabel(note)],
      ['WORDS', fmtNum(note.words)],
      ['READ TIME', `${note.read_min || readMin(note.words)} MIN`],
      ['CREATED', fmtDate(note.created)],
      ['UPDATED', fmtDate(note.updated)],
      ['SIZE', formatBytes(note.size)],
    ].map(([k, v]) => `<div class="meta-row"><dt class="t-caption">${k}</dt><dd>${esc(v)}</dd></div>`).join('');
  }

  async function viewNote(r, editMode, token) {
    const view = $('#view');
    const path = r.arg;
    if (editMode && IS_STATIC) editMode = false;
    if (!path) {
      history.replaceState(null, '', '#/notes');
      state.lastHash = '#/notes';
      return renderRoute(parseHash());
    }
    let note;
    try {
      note = await api('/api/note?path=' + enc(path));
    } catch (err) {
      if (token !== state.renderToken) return;
      view.innerHTML = `<div class="wrap"><div class="block block-pink state-block">
          <div class="t-eyebrow">NOTE NOT FOUND</div>
          <h1 class="t-display-lg">We couldn’t open that note.</h1>
          <p class="t-body-lg">${esc(err.message)} — it may have been moved, renamed, or deleted outside Vault.</p>
          <div class="pill-row"><a class="pill pill-primary" href="#/library">Back to library</a><a class="pill pill-secondary" href="#/notes">All notes</a></div>
        </div></div>${footerHTML()}`;
      return;
    }
    if (token !== state.renderToken) return;
    state.note = note;
    if (editMode) renderEditor(note);
    else renderReader(note, r);
  }

  function renderReader(note, r) {
    const view = $('#view');
    document.title = `${note.title} — Vault`;
    const m = state.meta;
    const notes = m.notes;
    const idx = notes.findIndex((n) => n.path === note.path);
    const prev = idx > 0 ? notes[idx - 1] : null;
    const next = idx >= 0 && idx < notes.length - 1 ? notes[idx + 1] : null;
    const empty = (note.content || '').trim() === '';

    const bodyHTML = empty
      ? `<div class="empty-note">
          <p class="t-subhead">This note is empty.</p>
          <p class="t-body">${IS_STATIC ? 'Nothing has been written in this note yet.' : 'Write something in Markdown — headings, lists, [[links]], #tags — or keep it as a placeholder.'}</p>
          ${IS_STATIC ? '' : `<a class="pill pill-primary" href="#/note/${enc(note.path)}?edit=1">${icon('edit', 18)} Start writing</a>`}
        </div>`
      : `<div class="note-body" id="note-body">${note.html || ''}</div>`;

    const toc = (note.toc || []).filter((t) => t.level <= 3);
    const tocHTML = toc.length
      ? `<section class="rail-section">
          <div class="t-caption rail-head">ON THIS PAGE</div>
          <nav class="toc" id="toc" aria-label="On this page">
            ${toc.map((t) => `<button type="button" class="toc-link toc-l${Math.min(t.level, 6)}" data-target="${esc(t.id)}">${esc(t.text)}</button>`).join('')}
          </nav>
        </section>`
      : '';

    const backlinks = note.backlinks || [];
    const backlinksHTML = `<section class="rail-section">
        <div class="t-caption rail-head">BACKLINKS · ${backlinks.length}</div>
        ${backlinks.length
          ? backlinks.map((b) => `<a class="rail-link" href="#/note/${enc(b.path)}"><span class="rail-link-title">${esc(b.title)}</span><span class="t-caption">${esc(folderLabel(b))}</span></a>`).join('')
          : '<p class="t-body-sm rail-empty">No notes link here yet.</p>'}
      </section>`;

    const outgoing = (note.outgoing || []).filter((l, i, arr) => arr.findIndex((x) => x.target === l.target) === i);
    const outgoingHTML = outgoing.length
      ? `<section class="rail-section">
          <div class="t-caption rail-head">LINKS OUT · ${outgoing.length}</div>
          ${outgoing.map((l) => l.resolved
            ? `<a class="rail-link" href="#/note/${enc(l.path)}"><span class="rail-link-title">${esc(l.target)}</span><span class="t-caption">${esc(folderLabel(l.path ? (m.notes.find((n) => n.path === l.path) || { folder: '' }) : { folder: '' }))}</span></a>`
            : `<button type="button" class="rail-link rail-link-btn" data-new-note data-title="${esc(l.target)}" data-folder="${esc(note.folder)}"><span class="rail-link-title">${esc(l.target)}</span><span class="t-caption">NOT CREATED YET — CLICK TO WRITE</span></button>`
          ).join('')}
        </section>`
      : '';

    const tagsHTML = note.tags && note.tags.length
      ? `<section class="rail-section"><div class="t-caption rail-head">TAGS · ${note.tags.length}</div><div class="rail-tags">${note.tags.map((t) => `<a class="side-tag" href="#/tag/${enc(t)}">#${esc(t)}</a>`).join('')}</div></section>`
      : '';

    const propEntries = Object.entries(note.properties || {});
    const propsHTML = propEntries.length
      ? `<section class="rail-section"><div class="t-caption rail-head">PROPERTIES</div><dl class="meta">${propEntries.map(([k, v]) => `<div class="meta-row"><dt class="t-caption">${esc(k)}</dt><dd>${esc(Array.isArray(v) ? v.join(', ') : (v && typeof v === 'object' ? JSON.stringify(v) : String(v)))}</dd></div>`).join('')}</dl></section>`
      : '';

    const pagerHTML = (prev || next) && notes.length > 1
      ? `<nav class="pager" aria-label="More notes">
          ${prev ? `<a class="pager-card pager-prev" href="#/note/${enc(prev.path)}"><span class="t-caption">PREVIOUS</span><span class="pager-title">${esc(prev.title)}</span><span class="t-caption">${esc(folderLabel(prev))}</span></a>` : '<span></span>'}
          ${next ? `<a class="pager-card pager-next" href="#/note/${enc(next.path)}"><span class="t-caption">NEXT</span><span class="pager-title">${esc(next.title)}</span><span class="t-caption">${esc(folderLabel(next))}</span></a>` : ''}
        </nav>`
      : '';

    view.innerHTML = `
      <div class="wrap note-view-wrap">
        <article class="note-view">
          <header class="block block-${note.color} note-cover">
            <div class="note-cover-top">
              <span class="t-eyebrow">${esc(note.folder ? note.folder : 'ROOT NOTES')} · UPDATED ${fmtDate(note.updated)}</span>
              <span class="t-eyebrow">${fmtNum(note.words)} WORDS · ${note.read_min || readMin(note.words)} MIN READ</span>
            </div>
            <h1 class="t-display-lg note-title">${esc(note.title)}</h1>
            <div class="note-cover-actions">
              <div class="pill-row">
                ${IS_STATIC ? '' : `<a class="pill pill-primary" href="#/note/${enc(note.path)}?edit=1">${icon('edit', 18)} Edit note</a>`}
                <a class="pill pill-secondary" href="#/library">Library</a>
              </div>
              ${IS_STATIC ? '' : `<button type="button" class="icon-btn cover-icon-btn" id="delete-note-btn" aria-label="Move note to trash" title="Move to .trash">${icon('trash', 18)}</button>`}
            </div>
          </header>
          <div class="note-grid">
            <div class="note-main">
              ${bodyHTML}
              ${pagerHTML}
            </div>
            <aside class="note-rail" aria-label="Note details">
              ${tocHTML}
              <section class="rail-section">
                <div class="t-caption rail-head">NOTE</div>
                <dl class="meta">${noteMetaRows(note)}</dl>
              </section>
              ${backlinksHTML}
              ${outgoingHTML}
              ${tagsHTML}
              ${propsHTML}
            </aside>
          </div>
        </article>
      </div>
      ${footerHTML()}`;

    bindReader(note, r);
  }

  function bindReader(note, r) {
    const delBtn = $('#delete-note-btn');
    if (delBtn) {
      delBtn.addEventListener('click', async () => {
        const ok = await confirmModal({
          eyebrow: 'MOVE TO TRASH',
          title: `Move “${note.title}” to .trash?`,
          body: 'The note moves into the vault’s .trash folder — Vault and Obsidian stop listing it, and you can restore the file from there anytime.',
          confirmLabel: 'Move to trash',
          cancelLabel: 'Cancel',
        });
        if (!ok) return;
        try {
          await api('/api/note?path=' + enc(note.path), { method: 'DELETE' });
          await refreshMeta();
          toast('Moved to .trash');
          const folder = note.folder;
          const target = folder ? '#/notes?folder=' + enc(folder) : '#/notes?folder=__root__';
          if (location.hash === target) { state.lastHash = target; await renderRoute(parseHash()); }
          else location.hash = target;
        } catch (err) {
          toast(err.message, 'error');
        }
      });
    }

    // Table of contents: scroll + scroll-spy
    const tocLinks = $$('.toc-link', $('#view'));
    if (tocLinks.length) {
      const items = tocLinks.map((link) => ({ link, el: document.getElementById(link.dataset.target) })).filter((x) => x.el);
      tocLinks.forEach((link) => {
        link.addEventListener('click', () => {
          const el = document.getElementById(link.dataset.target);
          if (!el) return;
          el.scrollIntoView({ behavior: prefersReducedMotion() ? 'auto' : 'smooth', block: 'start' });
        });
      });
      if (items.length) {
        const setActive = () => {
          let current = items[0];
          for (const item of items) {
            if (item.el.getBoundingClientRect().top <= 140) current = item;
            else break;
          }
          tocLinks.forEach((a) => a.classList.toggle('active', a === current.link));
        };
        let ticking = false;
        const onScroll = () => {
          if (ticking) return;
          ticking = true;
          requestAnimationFrame(() => { setActive(); ticking = false; });
        };
        window.addEventListener('scroll', onScroll, { passive: true });
        state.cleanup.push(() => window.removeEventListener('scroll', onScroll));
        setActive();
      }
    }

    // Deep link to a heading: #/note/<path>?h=<slug>
    const h = r.params.get('h');
    if (h) {
      const target = document.getElementById(h);
      if (target) {
        requestAnimationFrame(() => {
          target.scrollIntoView({ block: 'start' });
          target.classList.add('heading-flash');
          setTimeout(() => target.classList.remove('heading-flash'), 1700);
        });
      }
    }
  }

  function renderEditor(note) {
    const view = $('#view');
    document.title = `Editing ${note.title} — Vault`;
    const words = countWords(note.content);
    const crumb = `${note.folder ? note.folder + ' / ' : 'ROOT / '}${note.path.split('/').pop()}`;

    view.innerHTML = `
      <div class="wrap note-view-wrap">
        <article class="note-view">
          <header class="block block-${note.color} note-cover">
            <div class="note-cover-top">
              <span class="t-eyebrow">EDITING · ${esc(crumb)}</span>
              <span class="t-eyebrow" id="edit-status">SAVED</span>
            </div>
            <h1 class="t-display-lg note-title">${esc(note.title)}</h1>
            <div class="note-cover-actions">
              <div class="pill-row">
                <button type="button" class="pill pill-primary" id="save-btn">${icon('check', 18)} Save changes</button>
                <button type="button" class="pill pill-secondary" id="cancel-edit-btn">Cancel</button>
              </div>
              <span class="t-caption">MARKDOWN · ${fmtNum(words)} WORDS</span>
            </div>
          </header>
          <div class="editor-grid">
            <section class="editor-pane">
              <div class="pane-head"><span class="t-caption">MARKDOWN</span><span class="t-caption" id="editor-words">${fmtNum(words)} WORDS</span></div>
              <textarea id="editor" class="editor-input" spellcheck="false" placeholder="Start writing in Markdown…" aria-label="Note Markdown"></textarea>
            </section>
            <section class="editor-pane">
              <div class="pane-head"><span class="t-caption">PREVIEW</span><span class="t-caption" id="preview-status">LIVE</span></div>
              <div class="editor-preview note-body" id="editor-preview"></div>
            </section>
          </div>
        </article>
      </div>
      ${footerHTML()}`;

    const ta = $('#editor');
    const preview = $('#editor-preview');
    const status = $('#edit-status');
    const wordsEl = $('#editor-words');
    const previewStatus = $('#preview-status');
    ta.value = note.content || '';
    const emptyPreview = '<p class="t-body-sm editor-preview-empty">Nothing to preview yet — start typing on the left.</p>';
    preview.innerHTML = (note.content || '').trim() === '' ? emptyPreview : (note.html || '');

    let previewTimer = null;
    let wordsTimer = null;
    let previewSeq = 0;

    const setStatus = (txt) => { status.textContent = txt; };

    const runPreview = () => {
      const seq = ++previewSeq;
      previewStatus.textContent = 'UPDATING…';
      api('/api/preview', { method: 'POST', body: { content: ta.value, folder: note.folder } })
        .then((res) => {
          if (seq !== previewSeq) return;
          preview.innerHTML = ta.value.trim() === '' ? emptyPreview : (res.html || '');
          previewStatus.textContent = 'LIVE';
        })
        .catch((err) => {
          if (seq !== previewSeq) return;
          previewStatus.textContent = 'PREVIEW FAILED';
          toast(err.message, 'error');
        });
    };

    ta.addEventListener('input', () => {
      state.dirty = true;
      setStatus('UNSAVED CHANGES');
      clearTimeout(wordsTimer);
      wordsTimer = setTimeout(() => { wordsEl.textContent = fmtNum(countWords(ta.value)) + ' WORDS'; }, 150);
      clearTimeout(previewTimer);
      previewTimer = setTimeout(runPreview, 320);
    });

    ta.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !e.shiftKey) {
        e.preventDefault();
        const s = ta.selectionStart;
        const en = ta.selectionEnd;
        ta.setRangeText('  ', s, en, 'end');
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
    });

    const save = async () => {
      if (state.saving) return;
      state.saving = true;
      setStatus('SAVING…');
      const saveBtn = $('#save-btn');
      if (saveBtn) saveBtn.disabled = true;
      try {
        const res = await api('/api/note', { method: 'PUT', body: { path: note.path, content: ta.value } });
        state.dirty = false;
        state.saving = false;
        state.note = res.note;
        clearTimeout(previewTimer);
        clearTimeout(wordsTimer);
        await refreshMeta();
        toast('Saved to ' + note.path);
        const target = '#/note/' + enc(note.path);
        if (location.hash === target) { state.lastHash = target; await renderRoute(parseHash()); }
        else location.hash = target;
      } catch (err) {
        state.saving = false;
        setStatus('SAVE FAILED');
        if (saveBtn) saveBtn.disabled = false;
        toast(err.message, 'error');
      }
    };
    state.saveEditor = save;

    const cancel = async () => {
      if (state.dirty) {
        const ok = await confirmModal({
          eyebrow: 'UNSAVED CHANGES',
          title: 'Discard your edits?',
          body: 'Changes made in this editing session will be lost. The note on disk stays exactly as it was last saved.',
          confirmLabel: 'Discard changes',
          cancelLabel: 'Keep editing',
        });
        if (!ok) return;
      }
      state.dirty = false;
      state.saveEditor = null;
      location.hash = '#/note/' + enc(note.path);
    };

    $('#save-btn').addEventListener('click', save);
    $('#cancel-edit-btn').addEventListener('click', cancel);

    state.cleanup.push(() => {
      clearTimeout(previewTimer);
      clearTimeout(wordsTimer);
      if (state.saveEditor === save) state.saveEditor = null;
    });

    setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 40);
  }

  /* ------------------------------------------------------------------ *
   *  View · Links (wikilink graph)
   * ------------------------------------------------------------------ */
  function buildGraphData() {
    const notes = state.meta.notes;
    const nodes = notes.map((n) => ({
      id: n.path, label: n.title, color: n.color, path: n.path,
      unresolved: false, folder: n.folder, x: 0, y: 0,
    }));
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const edges = [];
    const seen = new Set();
    notes.forEach((n) => {
      (n.links || []).forEach((l) => {
        let targetId = null;
        if (l.resolved && l.path && byId.has(l.path)) targetId = l.path;
        else if (!l.resolved) {
          targetId = 'unresolved:' + l.target.toLowerCase();
          if (!byId.has(targetId)) {
            const un = { id: targetId, label: l.target, color: '', path: null, unresolved: true, folder: n.folder, x: 0, y: 0 };
            nodes.push(un);
            byId.set(targetId, un);
          }
        }
        if (!targetId || targetId === n.path) return;
        const key = n.path + '→' + targetId;
        if (seen.has(key)) return;
        seen.add(key);
        edges.push({ source: n.path, target: targetId });
      });
    });
    layoutGraph(nodes, edges);
    return { nodes, edges };
  }

  // Deterministic clustered layout: each folder is a cluster of notes arranged
  // on a ring around the folder's anchor; folders sit around the canvas.
  function layoutGraph(nodes, edges, W = 1000, H = 600) {
    const order = [];
    const byFolder = new Map();
    nodes.forEach((n) => {
      const f = n.unresolved ? n.folder : n.folder;
      if (!byFolder.has(f)) { byFolder.set(f, []); order.push(f); }
      byFolder.get(f).push(n);
    });
    const N = order.length;
    const anchors = [];
    if (N === 1) {
      anchors.push({ x: W / 2, y: H / 2 });
    } else if (N === 2) {
      anchors.push({ x: W * 0.3, y: H / 2 });
      anchors.push({ x: W * 0.7, y: H / 2 });
    } else if (N === 3) {
      anchors.push({ x: W / 2, y: H * 0.26 });
      anchors.push({ x: W * 0.23, y: H * 0.68 });
      anchors.push({ x: W * 0.77, y: H * 0.68 });
    } else {
      order.forEach((_, i) => {
        const a = (i / N) * Math.PI * 2 - Math.PI / 2;
        anchors.push({ x: W / 2 + Math.cos(a) * W * 0.31, y: H / 2 + Math.sin(a) * H * 0.3 });
      });
    }
    order.forEach((f, ci) => {
      const list = byFolder.get(f);
      const c = anchors[ci];
      const m = list.length;
      if (m === 1) {
        list[0].x = c.x;
        list[0].y = c.y;
      } else if (m === 2) {
        list[0].x = c.x - 108;
        list[1].x = c.x + 108;
        list[0].y = c.y;
        list[1].y = c.y;
      } else if (m === 3) {
        const r = 108;
        const angles = [-Math.PI / 2, Math.PI / 6, (5 * Math.PI) / 6];
        list.forEach((n, i) => {
          n.x = c.x + Math.cos(angles[i]) * r;
          n.y = c.y + Math.sin(angles[i]) * r;
        });
      } else {
        const r = Math.min(240, Math.max(112, 46 + m * 14));
        const start = -Math.PI / 2 + (ci % 2 ? Math.PI / Math.max(m, 2) : 0);
        list.forEach((n, i) => {
          const a = start + (i / m) * Math.PI * 2;
          n.x = c.x + Math.cos(a) * r;
          n.y = c.y + Math.sin(a) * r;
        });
      }
    });
    nodes.forEach((n) => {
      n.x = Math.max(76, Math.min(W - 76, n.x));
      n.y = Math.max(46, Math.min(H - 74, n.y));
    });
  }

  function viewLinks() {
    const m = state.meta;
    const st = m.stats;
    const view = $('#view');
    const g = buildGraphData();
    const nodeById = new Map(g.nodes.map((n) => [n.id, n]));
    const noteByPath = new Map(m.notes.map((n) => [n.path, n]));

    const edgeEls = g.edges.map((e) => {
      const a = nodeById.get(e.source);
      const b = nodeById.get(e.target);
      return `<line class="graph-edge" data-a="${esc(e.source)}" data-b="${esc(e.target)}" x1="${a.x.toFixed(1)}" y1="${a.y.toFixed(1)}" x2="${b.x.toFixed(1)}" y2="${b.y.toFixed(1)}"></line>`;
    }).join('');

    const nodeEls = g.nodes.map((n) => {
      const label = n.label.length > 28 ? n.label.slice(0, 26) + '…' : n.label;
      const r = n.unresolved ? 7 : 11;
      const textY = (n.y + (n.unresolved ? 24 : 29)).toFixed(1);
      return `<g class="graph-node${n.unresolved ? ' is-unresolved' : ''}" data-id="${esc(n.id)}" data-path="${n.path ? esc(n.path) : ''}" data-label="${esc(n.label)}" tabindex="0" role="button" aria-label="${esc(n.label)}${n.unresolved ? ' (not created yet)' : ''}">
          <title>${esc(n.label)}</title>
          <circle cx="${n.x.toFixed(1)}" cy="${n.y.toFixed(1)}" r="${r}" fill="${n.unresolved ? '#ffffff' : 'var(--block-' + n.color + ')'}" stroke="#000000" stroke-width="1.6"${n.unresolved ? ' stroke-dasharray="3 3"' : ''}></circle>
          <text x="${n.x.toFixed(1)}" y="${textY}">${esc(label)}</text>
        </g>`;
    }).join('');

    const linkRows = [];
    m.notes.forEach((n) => (n.links || []).forEach((l) => linkRows.push({ from: n, link: l })));
    const rowsHTML = linkRows.length
      ? `<div class="link-rows">${linkRows.map(({ from, link }) => {
          const targetNote = link.resolved ? noteByPath.get(link.path) : null;
          return `<div class="link-row">
            <a class="link-cell" href="#/note/${enc(from.path)}">
              <span class="t-caption">FROM · ${esc(folderLabel(from))}</span>
              <span class="link-name">${esc(from.title)}</span>
            </a>
            <span class="link-arrow">${icon('arrowRight', 18)}</span>
            ${targetNote
              ? `<a class="link-cell link-cell-end" href="#/note/${enc(targetNote.path)}">
                  <span class="t-caption">TO · ${esc(folderLabel(targetNote))}</span>
                  <span class="link-name">${esc(targetNote.title)}</span>
                </a>`
              : `<button type="button" class="link-cell link-cell-end link-cell-btn" data-new-note data-title="${esc(link.target)}" data-folder="${esc(from.folder)}">
                  <span class="t-caption">NOT CREATED YET</span>
                  <span class="link-name link-new">${esc(link.target)}</span>
                </button>`}
          </div>`;
        }).join('')}</div>`
      : emptyBlockHTML({
          color: 'lime', eyebrow: 'NO LINKS YET', title: 'Type [[Note name]] inside any note.',
          body: 'Wikilinks connect your notes into a graph. Once you add one, it shows up here as an edge you can follow.',
          action: '<div class="pill-row"><a class="pill pill-primary" href="#/notes">Open a note</a><a class="pill pill-secondary" href="#/library">Library</a></div>',
        });

    view.innerHTML = `
      <div class="wrap page-head">
        <div class="t-eyebrow">LINKS · ${st.links} TOTAL</div>
        <h1 class="t-display-lg page-title">How your notes connect.</h1>
        <p class="t-body-lg page-lead">${st.resolved_links} resolved wikilink${st.resolved_links === 1 ? '' : 's'}${st.unresolved_links ? ` and ${st.unresolved_links} still waiting on a note` : ''}. Click any node to open it.</p>
      </div>
      <section class="wrap block-wrap">
        <div class="block block-mint graph-block">
          <div class="block-head">
            <div>
              <div class="t-eyebrow">LINK GRAPH</div>
              <h2 class="t-display-lg block-title">A map of your vault.</h2>
            </div>
            <div class="block-side">
              <span class="t-caption">${g.nodes.length} NODE${g.nodes.length === 1 ? '' : 'S'} · ${g.edges.length} LINK${g.edges.length === 1 ? '' : 'S'}</span>
            </div>
          </div>
          <div class="graph-panel">
            <svg class="graph-svg" viewBox="0 0 1000 600" role="group" aria-label="Wikilink graph of the vault">
              <g class="graph-edges">${edgeEls}</g>
              <g class="graph-nodes">${nodeEls}</g>
            </svg>
          </div>
          <div class="graph-legend">
            <span class="legend-item t-caption"><span class="legend-dot filled"></span>NOTE · COLOURED BY FOLDER</span>
            <span class="legend-item t-caption"><span class="legend-dot hollow"></span>NOT CREATED YET</span>
            <span class="legend-item t-caption"><span class="legend-line"></span>WIKILINK</span>
          </div>
        </div>
      </section>
      <section class="wrap block-wrap">
        <div class="t-eyebrow">ALL LINKS · ${linkRows.length}</div>
        <div style="height:20px"></div>
        ${rowsHTML}
      </section>
      ${footerHTML()}`;

    bindGraph();
  }

  function bindGraph() {
    const svg = $('.graph-svg');
    if (!svg) return;
    const nodes = $$('.graph-node', svg);
    const edges = $$('.graph-edge', svg);
    const neighbors = new Map();
    edges.forEach((e) => {
      const a = e.dataset.a;
      const b = e.dataset.b;
      if (!neighbors.has(a)) neighbors.set(a, new Set());
      if (!neighbors.has(b)) neighbors.set(b, new Set());
      neighbors.get(a).add(b);
      neighbors.get(b).add(a);
    });
    const highlight = (id) => {
      const set = new Set([id, ...(neighbors.get(id) || [])]);
      svg.classList.add('has-hover');
      nodes.forEach((n) => n.classList.toggle('hl', set.has(n.dataset.id)));
      edges.forEach((e) => e.classList.toggle('hl', e.dataset.a === id || e.dataset.b === id));
    };
    const clear = () => {
      svg.classList.remove('has-hover');
      nodes.forEach((n) => n.classList.remove('hl'));
      edges.forEach((e) => e.classList.remove('hl'));
    };
    nodes.forEach((n) => {
      n.addEventListener('mouseenter', () => highlight(n.dataset.id));
      n.addEventListener('mouseleave', clear);
      n.addEventListener('focus', () => highlight(n.dataset.id));
      n.addEventListener('blur', clear);
      const go = () => {
        const p = n.dataset.path;
        if (p) {
          const target = '#/note/' + enc(p);
          if (location.hash === target) renderRoute(parseHash());
          else location.hash = target;
        } else {
          openNewNoteModal({ title: n.dataset.label || '', folder: '' });
        }
      };
      n.addEventListener('click', go);
      n.addEventListener('keydown', (e) => {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); go(); }
      });
    });
  }

  /* ------------------------------------------------------------------ *
   *  View · Tags
   * ------------------------------------------------------------------ */
  function viewTags() {
    const m = state.meta;
    const tags = m.tags;
    const view = $('#view');
    const content = tags.length
      ? `<div class="wrap page-grid"><div class="card-grid">${tags.map((t) => `
          <a class="note-card tag-card" href="#/tag/${enc(t.name)}">
            <span class="note-card-inner">
              <span class="t-caption">TAG</span>
              <span class="t-card-title card-name">#${esc(t.name)}</span>
              <span class="t-body-sm card-excerpt">Tagged in ${t.count} note${t.count === 1 ? '' : 's'} across the vault.</span>
              <span class="card-foot"><span class="t-caption">${t.count} NOTE${t.count === 1 ? '' : 'S'}</span>${icon('arrowUpRight', 16)}</span>
            </span>
          </a>`).join('')}</div></div>`
      : emptyBlockHTML({
          color: 'mint', eyebrow: 'TAGS', title: 'No tags yet.',
          body: 'Add #tags inside any note — like <code>#idea</code> or <code>#drawing</code> — and they’ll show up here, ready to filter the vault.',
          action: IS_STATIC
            ? `<div class="pill-row"><a class="pill pill-primary" href="#/notes">All notes</a><a class="pill pill-secondary" href="#/library">Library</a></div>`
            : `<div class="pill-row"><button type="button" class="pill pill-primary" data-new-note>${icon('plus', 18)} New note</button><a class="pill pill-secondary" href="#/notes">All notes</a></div>`,
        });
    view.innerHTML = `
      <div class="wrap page-head">
        <div class="t-eyebrow">TAGS · ${tags.length}</div>
        <h1 class="t-display-lg page-title">Sorted by tag.</h1>
        <p class="t-body-lg page-lead">Inline #tags and frontmatter tags collected from every note in the vault.</p>
      </div>
      ${content}
      ${footerHTML()}`;
  }

  function viewTag(r) {
    const m = state.meta;
    const name = r.arg || '';
    const view = $('#view');
    const notes = m.notes.filter((n) => (n.tags || []).some((t) => t.toLowerCase() === name.toLowerCase()));
    const content = notes.length
      ? `<div class="wrap page-grid"><div class="card-grid">${notes.map((n) => noteCardHTML(n)).join('')}</div></div>`
      : emptyBlockHTML({
          color: 'pink', eyebrow: 'TAG', title: `No notes with #${name}.`,
          body: 'Nothing in the vault carries this tag right now. Open a note and add it inline, or browse every tag.',
          action: `<div class="pill-row"><a class="pill pill-primary" href="#/tags">All tags</a><a class="pill pill-secondary" href="#/notes">All notes</a></div>`,
        });
    view.innerHTML = `
      <div class="wrap page-head">
        <div class="t-eyebrow">TAG · ${notes.length} NOTE${notes.length === 1 ? '' : 'S'}</div>
        <h1 class="t-display-lg page-title">#${esc(name)}</h1>
        <p class="t-body-lg page-lead">Every note carrying the #${esc(name)} tag.</p>
        <div class="tab-row">
          <a class="tab active" href="#/tag/${enc(name)}">#${esc(name)} <span class="tab-count">${notes.length}</span></a>
          <a class="tab" href="#/tags">All tags</a>
        </div>
      </div>
      ${content}
      ${footerHTML()}`;
  }

  /* ------------------------------------------------------------------ *
   *  Global events & boot
   * ------------------------------------------------------------------ */
  function bindGlobalEvents() {
    $('#menu-btn').addEventListener('click', openDrawer);
    $('#drawer-scrim').addEventListener('click', closeDrawer);
    $('#skip-link').addEventListener('click', (e) => {
      e.preventDefault();
      const view = $('#view');
      view.focus();
      view.scrollIntoView({ block: 'start' });
    });
    $('#new-note-btn').addEventListener('click', () => { openNewNoteWithGuard({}); });
    const syncBtn = $('#sync-btn');
    if (syncBtn) syncBtn.addEventListener('click', handleSyncClick);

    document.addEventListener('click', (e) => {
      if (e.target.closest('#drawer-close')) { closeDrawer(); return; }
      const newBtn = e.target.closest('[data-new-note]');
      if (newBtn) {
        e.preventDefault();
        openNewNoteWithGuard({ title: newBtn.dataset.title || '', folder: newBtn.dataset.folder || '' });
        return;
      }
      const link = e.target.closest('a[href^="#/"]');
      if (link) closeDrawer();
      if (!e.target.closest('#search-wrap')) hideSearchPanel();
    });

    // Close drawer / clear search state on route changes is handled in renderRoute.
    document.addEventListener('input', (e) => {
      const t = e.target;
      if (t.classList && t.classList.contains('side-filter-input')) {
        $$('.side-filter-input').forEach((inp) => { if (inp !== t) inp.value = t.value; });
        filterTreesIn(t.value, document);
      } else if (t.id === 'drawer-search') {
        filterTreesIn(t.value, $('#drawer'));
      }
    });

    document.addEventListener('keydown', (e) => {
      const t = e.target;
      const tagName = (t && t.tagName ? t.tagName : '').toLowerCase();
      const typing = tagName === 'input' || tagName === 'textarea' || tagName === 'select' || (t && t.isContentEditable);

      if (t && t.id === 'drawer-search' && e.key === 'Enter') {
        const q = t.value.trim();
        if (!q) return;
        closeDrawer();
        const target = '#/notes?q=' + enc(q);
        t.value = '';
        if (location.hash === target) renderRoute(parseHash());
        else location.hash = target;
        return;
      }

      if ((e.key === '/' && !typing) || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k')) {
        e.preventDefault();
        const input = $('#search-input');
        if (input) { input.focus(); input.select(); }
        return;
      }

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's') {
        if (state.saveEditor) {
          e.preventDefault();
          state.saveEditor();
        }
        return;
      }
    });

    window.addEventListener('beforeunload', (e) => {
      if (state.dirty) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  async function boot() {
    bindSearch();
    if (IS_STATIC) document.body.classList.add('is-static');
    try {
      await refreshMeta();
    } catch (err) {
      $('#view').innerHTML = `<div class="wrap"><div class="block block-pink state-block">
          <div class="t-eyebrow">CANNOT REACH VAULT</div>
          <h1 class="t-display-lg">The vault server isn’t answering.</h1>
          <p class="t-body-lg">${esc(err.message)}. Make sure <span class="mono-inline">server.py</span> is running and reload this page.</p>
        </div></div>`;
      return;
    }
    bindGlobalEvents();
    if (!location.hash) history.replaceState(null, '', '#/library');
    let r = parseHash();
    if (r.name === 'new') {
      history.replaceState(null, '', '#/library');
      state.lastHash = '#/library';
      await renderRoute(parseHash());
      openNewNoteModal({ title: r.params.get('title') || '', folder: r.params.get('folder') || '' });
      return;
    }
    state.lastHash = location.hash || '#/library';
    await renderRoute(r);
  }

  window.addEventListener('hashchange', onHashChange);
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
