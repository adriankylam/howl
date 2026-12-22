// Howl's screens: Alerts (history), Send, Apps, Devices and Settings. One file used by two
// pages, so it imports nothing. Master copy: mini-apps-shared kit/client/alerts.js (change it
// there and sync; Howl and Dogear hold copies):
//   - howl.adrianlam.com (public/assets/app.js), talking to /api/v1 behind Access
//   - Dogear's Alerts tab, talking to Dogear's /api/v1/alerts proxy
//
//   const close = mountAlerts(el, {
//     request: (method, path, body) => Promise<json>,  // path like '/messages?before=9'
//     image: (att) => url,          // a message picture
//     logo: (name) => url,          // an app logo found by name (GET /logo/:name)
//     sound: (name) => url | null,  // a sound preview, or null to hide the play buttons
//     webPush: { subscribe } | null,  // "get alerts in this browser" (Howl site only)
//     tab: 'alerts', onTab(tab), onUnread(n),
//   });
// CSS: alerts.css (class prefix hw-).

const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
// A person's shown name. The owner shows as "You" until they give themselves a name.
const nm = (p) => (!p ? 'You' : p.owner && (!p.name || p.name === 'You') ? 'You' : p.name);
const $ = (sel, root) => root.querySelector(sel);
const $$ = (sel, root) => [...root.querySelectorAll(sel)];
const TABS = [['alerts', 'Alerts'], ['send', 'Send'], ['apps', 'Apps'], ['devices', 'Devices'], ['settings', 'Settings']];
const PRIORITY = { '-2': 'Lowest: history only, no alert', '-1': 'Low: quiet, no sound', 0: 'Normal: with sound, except during quiet hours', 1: 'High: gets past quiet hours and Focus', 2: 'Emergency: repeats until acknowledged' };
const PNAME = { '-2': 'Lowest', '-1': 'Low', 0: 'Normal: with sound, except during quiet hours', 1: 'High', 2: 'Emergency' };
const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const SVG = {
  trash: '<svg viewBox="0 0 24 24"><path d="M5 7h14M10 7V5h4v2M7 7l1 12.5h8L17 7"/></svg>',
  link: '<svg viewBox="0 0 24 24"><path d="M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1"/></svg>',
  play: '<svg viewBox="0 0 24 24"><path d="M8 5.5v13l10.5-6.5z"/></svg>',
  copy: '<svg viewBox="0 0 24 24"><rect x="8" y="8" width="11" height="12" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h8"/></svg>',
  search: '<svg viewBox="0 0 24 24"><circle cx="10.5" cy="10.5" r="6"/><path d="m15 15 5 5"/></svg>',
  bell: '<svg viewBox="0 0 24 24"><path d="M6 16.5V11a6 6 0 0 1 12 0v5.5l1.5 2h-15zM10 20.5a2 2 0 0 0 4 0"/></svg>',
};

export function sanitizeHtml(html) {
  // Pushover's HTML: <b> <i> <u> <s> <font color> <a href>, plus line breaks.
  const doc = new DOMParser().parseFromString(`<div>${String(html)}</div>`, 'text/html');
  const out = document.createElement('div');
  const walk = (src, dst) => {
    for (const n of src.childNodes) {
      if (n.nodeType === 3) { dst.append(n.textContent); continue; }
      if (n.nodeType !== 1) continue;
      const tag = n.tagName.toLowerCase();
      let el = null;
      if (['b', 'strong', 'i', 'em', 'u', 's', 'small', 'big', 'p', 'code'].includes(tag)) el = document.createElement(tag === 'big' ? 'strong' : tag);
      else if (tag === 'br') { dst.append(document.createElement('br')); continue; }
      else if (tag === 'font') {
        el = document.createElement('span');
        const c = n.getAttribute('color') || '';
        if (/^(#[0-9a-f]{3,8}|[a-z]{3,20})$/i.test(c)) el.style.color = c;
      } else if (tag === 'a') {
        const href = n.getAttribute('href') || '';
        if (/^(https?:|mailto:|tel:)/i.test(href)) { el = document.createElement('a'); el.href = href; el.target = '_blank'; el.rel = 'noopener noreferrer'; }
      }
      if (el) { walk(n, el); dst.append(el); } else walk(n, dst);
    }
  };
  walk(doc.body.firstChild, out);
  return out.innerHTML;
}

const when = (t) => {
  const d = new Date(t);
  const now = new Date();
  const time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
  if (d.toDateString() === now.toDateString()) return time;
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return `Yesterday ${time}`;
  return `${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: d.getFullYear() === now.getFullYear() ? undefined : 'numeric' })} ${time}`;
};
const dayHead = (t) => {
  const d = new Date(t), now = new Date();
  if (d.toDateString() === now.toDateString()) return 'Today';
  const y = new Date(now); y.setDate(y.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString(undefined, { weekday: 'long', day: 'numeric', month: 'long' });
};
const ago = (t) => {
  if (!t) return 'never';
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
};
const iconHtml = (icon, name) => {
  if (icon && icon.startsWith('data:image/')) return `<img class="hw-icon" src="${esc(icon)}" alt="">`;
  if (icon) return `<span class="hw-icon hw-emoji" aria-hidden="true">${esc(icon)}</span>`;
  return `<span class="hw-icon hw-letter" aria-hidden="true">${esc((name || 'H').trim().charAt(0).toUpperCase())}</span>`;
};

function toast(root, text) {
  let t = $('.hw-toast', root);
  if (!t) { t = document.createElement('div'); t.className = 'hw-toast'; t.setAttribute('role', 'status'); root.append(t); }
  t.textContent = text;
  t.classList.add('on');
  clearTimeout(t._t);
  t._t = setTimeout(() => t.classList.remove('on'), 3500);
}

async function copy(root, text, what = 'Copied') {
  try { await navigator.clipboard.writeText(text); toast(root, what); } catch { window.prompt('Copy this:', text); }
}

// Shrinks a big photo so it fits Howl's limit (about 1.9 MB) and sends faster.
async function pictureData(file, max = 1_850_000) {
  if (!/^image\/(png|jpeg|gif|webp)$/.test(file.type)) throw new Error('Pick a JPEG, PNG, GIF or WebP picture');
  let blob = file;
  if (file.size > max || file.type === 'image/png' && file.size > 600_000) {
    const bmp = await createImageBitmap(file);
    const scale = Math.min(1, 1600 / Math.max(bmp.width, bmp.height));
    const c = document.createElement('canvas');
    c.width = Math.round(bmp.width * scale); c.height = Math.round(bmp.height * scale);
    c.getContext('2d').drawImage(bmp, 0, 0, c.width, c.height);
    blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.85));
    if (blob.size > max) throw new Error('That picture is too big even after shrinking');
  }
  const buf = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < buf.length; i += 0x8000) s += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { base64: btoa(s), type: blob.type, url: URL.createObjectURL(blob) };
}

async function iconData(file) {
  const bmp = await createImageBitmap(file);
  const c = document.createElement('canvas');
  c.width = 96; c.height = 96;
  const ctx = c.getContext('2d');
  const s = Math.max(96 / bmp.width, 96 / bmp.height);
  ctx.drawImage(bmp, (96 - bmp.width * s) / 2, (96 - bmp.height * s) / 2, bmp.width * s, bmp.height * s);
  return c.toDataURL('image/png');
}

export function mountAlerts(el, opts) {
  const { request, image = () => '', sound = () => null, webPush = null, logo = null } = opts;
  let logoIndex = null; // public/icon-index.json, loaded on the first Find
  // The iPhone app's web view has no built-in confirm/prompt: Dogear passes its own dialogs.
  const ask = opts.confirm || (async (text) => window.confirm(text));
  const askText = opts.prompt || (async (text, value) => window.prompt(text, value));
  let tab = TABS.some(([k]) => k === opts.tab) ? opts.tab : 'alerts';
  let ov = null; // overview
  let list = []; let more = false; let q = ''; let appFilter = ''; let personFilter = ''; let loading = false;
  let audio = null;
  let alive = true;
  let pick = null; // the picture chosen in the Send form
  const timers = [];

  el.classList.add('hw');
  el.innerHTML = `<nav class="hw-tabs" role="tablist">${TABS.map(([k, n]) => `<button type="button" role="tab" data-tab="${k}">${n}</button>`).join('')}</nav><div class="hw-body"></div>`;
  const body = $('.hw-body', el);

  const fail = (err) => toast(el, err && err.message ? err.message : 'Something went wrong');
  async function call(method, path, data) {
    try { return await request(method, path, data); } catch (err) { fail(err); throw err; }
  }

  // Someone other than the owner (through Dogear) sees only Alerts, Devices and their key.
  const isPerson = () => ov && ov.role === 'person';
  const personName = (id) => { const p = (ov.people || []).find((x) => x.id === id); return p ? nm(p) : 'someone removed'; };
  async function loadOverview() {
    ov = await request('GET', '/overview');
    ov.people = ov.people || [];
    $$('[data-tab=send],[data-tab=apps]', el).forEach((b) => { b.hidden = isPerson(); });
    if (isPerson() && (tab === 'send' || tab === 'apps')) setTab('alerts');
    if (opts.onUnread) opts.onUnread(ov.unread);
    return ov;
  }

  function setTab(next) {
    tab = next;
    $$('[data-tab]', el).forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    if (opts.onTab) opts.onTab(tab);
    draw();
  }

  function draw() {
    if (!ov) { body.innerHTML = '<p class="hw-muted hw-pad">Loading…</p>'; return; }
    if (tab === 'alerts') drawAlerts();
    else if (tab === 'send') drawSend();
    else if (tab === 'apps') drawApps();
    else if (tab === 'devices') drawDevices();
    else drawSettings();
  }

  // ---------------- Alerts ----------------
  async function loadList(reset = true) {
    if (loading) return;
    loading = true;
    const params = new URLSearchParams();
    if (!reset && list.length) params.set('before', list[list.length - 1].id);
    if (q) params.set('q', q);
    if (appFilter) params.set('app', appFilter);
    if (personFilter) params.set('person', personFilter);
    try {
      const r = await request('GET', `/messages?${params}`);
      list = reset ? r.messages : list.concat(r.messages);
      more = r.more;
    } finally { loading = false; }
    if (tab === 'alerts') drawList();
    const unread = list.filter((m) => !m.read).map((m) => m.id);
    if (unread.length) {
      request('POST', '/messages/read', { ids: unread }).then(() => { if (ov) { ov.unread = Math.max(0, ov.unread - unread.length); if (opts.onUnread) opts.onUnread(ov.unread); } }).catch(() => {});
    }
  }

  function drawAlerts() {
    const apps = ov.apps.filter((a) => a.last_used || a.system);
    body.innerHTML = `
      <div class="hw-bar">
        <label class="hw-search">${SVG.search}<input type="search" placeholder="Search alerts" value="${esc(q)}" data-in="q" aria-label="Search alerts"></label>
        <select data-in="app" aria-label="Show alerts from">
          <option value="">All apps</option><option value="howl"${appFilter === 'howl' ? ' selected' : ''}>Sent from the web</option>
          ${apps.map((a) => `<option value="${esc(a.id)}"${appFilter === a.id ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}
        </select>
        ${ov.people.length > 1 ? `<select data-in="person" aria-label="Show alerts for"><option value="">Everyone</option>${ov.people.map((p) => `<option value="${esc(p.id)}"${personFilter === p.id ? ' selected' : ''}>${esc(nm(p))}</option>`).join('')}</select>` : ''}
        ${isPerson() ? '' : '<button type="button" class="hw-btn hw-ghost" data-act="clear">Clear…</button>'}
      </div>
      <div class="hw-list" aria-live="polite"></div>`;
    drawList();
  }

  function drawList() {
    const box = $('.hw-list', body);
    if (!box) return;
    if (!list.length) {
      box.innerHTML = `<div class="hw-empty">${SVG.bell}<p>${q || appFilter ? 'No alerts match.' : 'No alerts yet.'}</p>${q || appFilter ? '' : '<p class="hw-muted">Send one from the Send tab, or from a script with an app token (see Apps).</p>'}</div>`;
      return;
    }
    let lastDay = '';
    const rows = [];
    for (const m of list) {
      const d = dayHead(m.ts);
      if (d !== lastDay) { rows.push(`<h3 class="hw-day">${esc(d)}</h3>`); lastDay = d; }
      rows.push(alertRow(m));
    }
    if (more) rows.push('<p class="hw-more"><button type="button" class="hw-btn" data-act="more">Show older</button></p>');
    box.innerHTML = rows.join('');
  }

  function alertRow(m) {
    const app = m.app || { name: 'Howl', icon: '🔔' };
    const pending = m.priority === 2 && !m.acked_at && !m.cancelled && m.expire_at > Date.now();
    const text = m.html ? sanitizeHtml(m.message) : m.monospace ? `<pre>${esc(m.message)}</pre>` : esc(m.message).replace(/\n/g, '<br>');
    const badge = m.priority >= 1 || m.priority < 0 ? `<span class="hw-pri p${m.priority < 0 ? 'low' : m.priority}">${PNAME[m.priority]}</span>` : '';
    const state = m.priority === 2 ? (m.acked_at ? `<span class="hw-muted">Acknowledged ${esc(when(m.acked_at))}${m.acked_by ? ` on ${esc(m.acked_by)}` : ''}</span>`
      : m.cancelled ? '<span class="hw-muted">Cancelled</span>' : pending ? `<span class="hw-urgent">Repeating every ${Math.round(m.retry / 60) || 1} min until ${esc(when(m.expire_at))}</span>` : '<span class="hw-muted">Expired without an answer</span>') : '';
    return `<article class="hw-alert${pending ? ' pending' : ''}${m.priority >= 1 ? ' high' : ''}${m.priority < 0 ? ' low' : ''}" data-id="${m.id}">
      ${iconHtml(app.icon, app.name)}
      <div class="hw-a-main">
        <header><b class="hw-a-app">${esc(app.name)}</b>${badge}<time datetime="${new Date(m.ts).toISOString()}">${esc(when(m.ts))}</time>${isPerson() ? '' : `<button type="button" class="hw-icon-btn hw-del" data-act="del" aria-label="Delete this alert" title="Delete">${SVG.trash}</button>`}</header>
        ${m.title ? `<h4>${esc(m.title)}</h4>` : ''}
        ${ov.people.length > 1 && m.to && !(m.to.length === 1 && m.to[0] === 'owner') ? `<p class="hw-a-to hw-muted hw-small-text">To ${esc(m.to.map(personName).join(', '))}</p>` : ''}
        <div class="hw-a-text${m.monospace ? ' mono' : ''}">${text}</div>
        ${m.image ? `<a class="hw-a-pic" href="${esc(image(m.image))}" target="_blank" rel="noopener"><img src="${esc(image(m.image))}" alt="Picture" loading="lazy"></a>` : ''}
        ${m.url || pending || state || m.quiet ? `<footer>
          ${m.url ? `<a class="hw-btn hw-small" href="${esc(m.url)}" target="_blank" rel="noopener noreferrer">${SVG.link}${esc(m.url_title || shortUrl(m.url))}</a>` : ''}
          ${pending ? `<button type="button" class="hw-btn hw-small hw-primary" data-act="ack">Acknowledge</button>${isPerson() ? '' : '<button type="button" class="hw-btn hw-small" data-act="cancel">Stop repeating</button>'}` : ''}
          ${state}
          ${m.quiet ? '<span class="hw-muted" title="Arrived during quiet hours or while the app was muted">Silent</span>' : ''}
        </footer>` : ''}
      </div>
    </article>`;
  }
  const shortUrl = (u) => { try { const x = new URL(u); return x.hostname.replace(/^www\./, ''); } catch { return 'Open link'; } };

  // ---------------- Send ----------------
  function drawSend() {
    const s = ov.settings;
    const dev = ov.devices.filter((d) => d.enabled && d.person === 'owner');
    const others = ov.people.filter((p) => !p.owner);
    const sounds = Object.entries(ov.sounds);
    body.innerHTML = `
      <form class="hw-form hw-send" autocomplete="off">
        <label><span>Title <span class="hw-muted">(optional)</span></span><input name="title" maxlength="${ov.limits.title}"></label>
        <label>Message<textarea name="message" rows="4" maxlength="${ov.limits.message}" required></textarea><span class="hw-count hw-muted" data-count>0 / ${ov.limits.message}</span></label>
        <div class="hw-row">
          <label>Format<select name="format"><option value="">Plain text</option><option value="html">HTML (b, i, u, font colour, links)</option><option value="mono">Monospace</option></select></label>
          <label>Priority<select name="priority">${[-2, -1, 0, 1, 2].map((p) => `<option value="${p}"${p === 0 ? ' selected' : ''}>${PNAME[p]}</option>`).join('')}</select></label>
        </div>
        <p class="hw-hint hw-muted" data-pri-hint>${PRIORITY[0]}</p>
        <div class="hw-row" data-emerg hidden>
          <label>Repeat every<select name="retry"><option value="30">30 seconds</option><option value="60" selected>1 minute</option><option value="120">2 minutes</option><option value="300">5 minutes</option><option value="900">15 minutes</option></select></label>
          <label>For up to<select name="expire"><option value="600">10 minutes</option><option value="1800">30 minutes</option><option value="3600" selected>1 hour</option><option value="10800">3 hours</option></select></label>
        </div>
        <div class="hw-row">
          <label>Sound<span class="hw-inline"><select name="sound"><option value="">Default (${esc(ov.sounds[s.sound] || s.sound)})</option>${sounds.map(([k, n]) => `<option value="${k}">${esc(n)}</option>`).join('')}</select>${sound('howl') ? `<button type="button" class="hw-icon-btn" data-act="play" aria-label="Play the sound" title="Play">${SVG.play}</button>` : ''}</span></label>
          <label>Send as<select name="app"><option value="">Howl (web)</option>${ov.apps.map((a) => `<option value="${esc(a.id)}">${esc(a.name)}</option>`).join('')}</select></label>
        </div>
        <div class="hw-row">
          <label><span>Link <span class="hw-muted">(optional)</span></span><input name="url" type="url" maxlength="${ov.limits.url}" placeholder="https://"></label>
          <label>Link text<input name="url_title" maxlength="${ov.limits.url_title}" placeholder="Open"></label>
        </div>
        <div class="hw-row">
          <label><span>Picture <span class="hw-muted">(optional)</span></span><input name="pic" type="file" accept="image/png,image/jpeg,image/gif,image/webp"></label>
          <label>Delete after<select name="ttl"><option value="">Keep</option><option value="3600">1 hour</option><option value="86400">1 day</option><option value="604800">1 week</option></select></label>
        </div>
        <div class="hw-pic-preview" data-pic hidden></div>
        <fieldset class="hw-to"><legend>Send to</legend>
          <label class="hw-check"><input type="radio" name="to" value="all" checked> ${others.length ? esc(nm(ov.people.find((p) => p.owner))) : 'All devices'} (${dev.length} device${dev.length === 1 ? '' : 's'})</label>
          ${others.map((p) => `<label class="hw-check"><input type="radio" name="to" value="u:${esc(p.key)}"> ${esc(p.name)} (${p.devices} device${p.devices === 1 ? '' : 's'})</label>`).join('')}
          ${ov.groups.map((g) => `<label class="hw-check"><input type="radio" name="to" value="g:${esc(g.key)}"> Group: ${esc(g.name)}</label>`).join('')}
          ${dev.length > 1 ? `<label class="hw-check"><input type="radio" name="to" value="pick"> Some devices</label><div class="hw-pick" data-pick hidden>${dev.map((d) => `<label class="hw-check"><input type="checkbox" name="dev" value="${esc(d.name)}"> ${esc(d.name)}</label>`).join('')}</div>` : ''}
        </fieldset>
        ${dev.length ? '' : '<p class="hw-warn">No devices yet. Open Dogear on your iPhone and allow notifications, or turn on alerts in this browser under Devices.</p>'}
        <div class="hw-actions"><button type="submit" class="hw-btn hw-primary">Send alert</button><button type="button" class="hw-btn hw-ghost" data-act="curl">Show as a command</button></div>
        <pre class="hw-code" data-curl hidden></pre>
      </form>`;
    pick = null;
  }

  function sendFields(form) {
    const f = new FormData(form);
    const b = { title: f.get('title').trim(), message: f.get('message'), priority: Number(f.get('priority')) };
    if (f.get('format') === 'html') b.html = 1;
    if (f.get('format') === 'mono') b.monospace = 1;
    if (f.get('sound')) b.sound = f.get('sound');
    if (f.get('url').trim()) b.url = f.get('url').trim();
    if (f.get('url_title').trim()) b.url_title = f.get('url_title').trim();
    if (f.get('ttl') && b.priority !== 2) b.ttl = Number(f.get('ttl'));
    if (b.priority === 2) { b.retry = Number(f.get('retry')); b.expire = Number(f.get('expire')); }
    if (f.get('app')) b.app = f.get('app');
    const to = f.get('to');
    if (to && to.startsWith('g:')) b.group = to.slice(2);
    if (to && to.startsWith('u:')) b.user = to.slice(2);
    if (to === 'pick') b.device = f.getAll('dev').join(',');
    return b;
  }

  function curlFor(b) {
    const app = b.app ? ov.apps.find((a) => a.id === b.app) : null;
    const lines = [`curl -s ${ov.api}/1/messages.json \\`, `  --form-string "token=${app && !app.system ? `<${app.name} token>` : '<app token>'}" \\`, `  --form-string "user=${b.user || b.group || ov.user_key}" \\`];
    for (const k of ['title', 'message', 'priority', 'sound', 'url', 'url_title', 'html', 'monospace', 'ttl', 'retry', 'expire', 'device']) {
      if (b[k] !== undefined && b[k] !== '' && !(k === 'priority' && b[k] === 0)) lines.push(`  --form-string "${k}=${String(b[k]).replace(/(["\\$`])/g, '\\$1')}" \\`);
    }
    if (pick) lines.push('  -F "attachment=@picture.jpg" \\');
    lines[lines.length - 1] = lines[lines.length - 1].replace(/ \\$/, '');
    return lines.join('\n');
  }

  // ---------------- Apps ----------------
  function drawApps() {
    const own = ov.apps.filter((a) => !a.system);
    const sys = ov.apps.filter((a) => a.system);
    body.innerHTML = `
      <section class="hw-card">
        <h3>Your user key</h3>
        <p class="hw-muted">Scripts send with an app token plus this key, the same way as with Pushover: change the address to <code>${esc(ov.api)}/1/messages.json</code>.</p>
        <p class="hw-key"><code>${esc(ov.user_key)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(ov.user_key)}" aria-label="Copy the user key" title="Copy">${SVG.copy}</button><button type="button" class="hw-btn hw-small hw-ghost" data-act="rotate-user">New key…</button></p>
      </section>
      <section class="hw-card">
        <div class="hw-head"><h3>Apps and tokens</h3><button type="button" class="hw-btn hw-primary hw-small" data-act="new-app">New app</button></div>
        <div data-new-app hidden></div>
        ${own.length ? own.map(appRow).join('') : '<p class="hw-muted">No apps yet. Make one for each script or service that sends alerts, so each has its own token, icon and limit.</p>'}
      </section>
      ${sys.length ? `<section class="hw-card"><h3>From your own apps</h3><p class="hw-muted">These send from inside your Workers (Kennel, email), so they have no token.</p>${sys.map(appRow).join('')}</section>` : ''}
      <section class="hw-card hw-doc">
        <h3>Connecting other apps</h3>
        <p class="hw-muted">Apps with a built-in Pushover option only talk to Pushover's own server. Most of them can also send to <b>Gotify</b>, <b>ntfy</b> or a <b>webhook</b> at an address you choose, so pick one of those and use the app's Howl token:</p>
        ${connectList('APP_TOKEN')}
        <p class="hw-muted hw-small-text">Add <code>?priority=1</code>, <code>?sound=siren</code>, <code>?device=NAME</code> or <code>?user=GROUP_KEY</code> to any of these to change every alert from that app. Apps that can only send email can use an email alias (Settings).</p>
      </section>
      <section class="hw-card hw-doc">
        <h3>Sending from a script</h3>
<pre class="hw-code">curl -s ${esc(ov.api)}/1/messages.json \\
  --form-string "token=APP_TOKEN" \\
  --form-string "user=${esc(ov.user_key)}" \\
  --form-string "title=Backup" \\
  --form-string "message=Backup finished"</pre>
        <p class="hw-muted">Also works: priority (-2 to 2; 2 needs retry and expire, and returns a receipt), sound, url, url_title, html, monospace, timestamp, ttl, device, tags, callback, and a picture as <code>attachment</code> or <code>attachment_base64</code> + <code>attachment_type</code>. Other calls: <code>/1/receipts/RECEIPT.json</code>, <code>/1/receipts/RECEIPT/cancel.json</code>, <code>/1/receipts/cancel_by_tag/TAG.json</code>, <code>/1/users/validate.json</code>, <code>/1/sounds.json</code>, <code>/1/apps/limits.json</code>, <code>/1/glances.json</code>.</p>
        ${ov.email ? `<p class="hw-muted">Email: send to <code>${esc(ov.email)}</code>. Add options after a +: <code>${esc(ov.email.replace('@', '+p1@'))}</code> for high priority, <code>+kennel</code> to send as an app, <code>+siren</code> for a sound.</p>` : ''}
      </section>`;
  }

  function appRow(a) {
    const muted = a.muted_until && a.muted_until > Date.now();
    return `<div class="hw-app" data-app="${esc(a.id)}">
      ${iconHtml(a.icon, a.name)}
      <div class="hw-app-main">
        <b>${esc(a.name)}</b>${muted ? ` <span class="hw-pri plow">Muted until ${esc(when(a.muted_until))}</span>` : ''}
        <span class="hw-muted hw-small-text">${a.sent_this_month} of ${a.monthly_limit} this month · last sent ${esc(ago(a.last_used))}${a.system ? '' : ` · token …${esc(a.token_tail)}`}${a.sound ? ` · ${esc(ov.sounds[a.sound] || a.sound)}` : ''}</span>
      </div>
      <button type="button" class="hw-btn hw-small" data-act="app-menu">Edit</button>
    </div>`;
  }

  function appEditor(a) {
    const sounds = Object.entries(ov.sounds);
    return `<form class="hw-form hw-app-edit" data-app-form="${a ? esc(a.id) : ''}">
      <div class="hw-row">
        <label>Name<input name="name" maxlength="60" value="${esc(a ? a.name : '')}" required></label>
        <label><span>Icon <span class="hw-muted">(an emoji, or pick a picture)</span></span><span class="hw-inline"><input name="icon" maxlength="16" value="${esc(a && a.icon && !a.icon.startsWith('data:') ? a.icon : '')}" placeholder="💾"><input type="file" name="iconfile" accept="image/*" aria-label="Icon picture">${logo ? '<button type="button" class="hw-btn hw-small" data-act="logo-find">Find icon</button>' : ''}</span></label>
      </div>
      <div class="hw-row">
        <label>Sound<select name="sound"><option value="">Default</option>${sounds.map(([k, n]) => `<option value="${k}"${(a ? a.sound : 'none') === k ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
        <label>Monthly limit<input name="monthly_limit" type="number" min="1" max="100000" value="${a ? a.monthly_limit : 10000}"></label>
      </div>
      ${a ? `<div class="hw-row"><label>Mute<select name="mute"><option value="">${a.muted_until && a.muted_until > Date.now() ? 'Keep muted' : 'Not muted'}</option><option value="0">Unmute</option><option value="3600">For 1 hour</option><option value="28800">For 8 hours</option><option value="86400">For 1 day</option><option value="604800">For 1 week</option></select></label><span></span></div>` : ''}
      <div class="hw-logos" data-logos hidden></div>
      ${a && !a.system ? (a.token ? tokenBox(a.token) : '<p class="hw-muted hw-small-text">This app was made before Howl kept tokens. Tap New token once to see it here.</p>') : ''}
      <p class="hw-muted hw-small-text">Muted apps still arrive, without sound, and show in the history.</p>
      <div class="hw-actions">
        <button type="submit" class="hw-btn hw-primary">${a ? 'Save' : 'Create app'}</button>
        <button type="button" class="hw-btn hw-ghost" data-act="app-cancel">Cancel</button>
        ${a && !a.system ? '<button type="button" class="hw-btn" data-act="app-token">New token…</button>' : ''}
        ${a ? '<button type="button" class="hw-btn hw-danger" data-act="app-delete">Delete…</button>' : ''}
      </div>
    </form>`;
  }

  // The ways in for an app (src/compat.js), ready to paste when the token is known.
  function connectList(token) {
    const row = (label, value, hint) => `<div class="hw-connect"><span>${label}</span><p class="hw-key"><code>${esc(value)}</code>${token === 'APP_TOKEN' ? '' : `<button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(value)}" aria-label="Copy" title="Copy">${SVG.copy}</button>`}</p>${hint ? `<small class="hw-muted">${hint}</small>` : ''}</div>`;
    return `<div class="hw-connects">
      ${row('Gotify', `${ov.api}/gotify`, `Server address. Application token: <code>${esc(token)}</code>`)}
      ${row('ntfy', `${ov.api}/ntfy/${token}`, 'Server <code>' + esc(ov.api) + '/ntfy</code> and topic = the token. Or any topic, with the token as the access token or password.')}
      ${row('Webhook', `${ov.api}/hook/${token}`, 'POST any JSON or text. Slack, Discord, Grafana, Alertmanager, Uptime Kuma and GitHub formats are understood.')}
      ${row('Apprise (SABnzbd)', `${String(ov.api).replace(/^http/, 'json')}/hook/${token}`, 'For SABnzbd (Config &gt; Notifications &gt; Apprise) and other apps that take Apprise URLs. Failed jobs and errors arrive as high priority.')}
      ${row('Pushover API', `${ov.api}/1/messages.json`, `For apps that let you change the Pushover address. User key <code>${esc(ov.user_key)}</code>.`)}
    </div>`;
  }

  function tokenBox(token) {
    return `<div class="hw-token"><p><b>Token</b></p><p class="hw-key"><code>${esc(token)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(token)}" aria-label="Copy the token" title="Copy">${SVG.copy}</button></p><details class="hw-more" open><summary>Ready-made addresses for other apps</summary>${connectList(token)}</details></div>`;
  }

  // After making an app or a new token: open its editor, which shows the token.
  function showToken(token, name, id) {
    const btn = id && $(`[data-app="${CSS.escape(id)}"] [data-act=app-menu]`, body);
    if (btn) { btn.click(); $('[data-app-form] .hw-token', body)?.scrollIntoView({ block: 'center' }); return; }
    const box = document.createElement('div');
    box.innerHTML = tokenBox(token);
    body.prepend(box);
  }

  // Logos whose name or alias matches the words typed, best first.
  async function findLogos(q) {
    if (!logoIndex) logoIndex = (await request('GET', '/logo-index')).map((r) => r.split('|'));
    const want = q.toLowerCase().replace(/[^a-z0-9 .-]+/g, ' ').trim();
    if (!want) return [];
    const slug = want.replace(/\s+/g, '-');
    const scored = [];
    for (const [name, ...aliases] of logoIndex) {
      const all = [name, name.replace(/-/g, ' '), ...aliases];
      let score = 0;
      if (name === slug) score = 110;
      else if (aliases.includes(want)) score = 100;
      else if (name.startsWith(slug) || aliases.some((x) => x.startsWith(want))) score = 60 - name.length / 10;
      else if (all.some((x) => x.includes(want))) score = 30 - name.length / 10;
      else if (want.split(' ').every((w) => w.length > 1 && all.some((x) => x.includes(w)))) score = 10;
      if (score) scored.push([score, name]);
    }
    return scored.sort((x, y) => y[0] - x[0]).slice(0, 12).map((x) => x[1]);
  }

  // ---------------- Devices ----------------
  function drawDevices() {
    const ios = ov.devices.filter((d) => d.kind === 'ios');
    body.innerHTML = `
      ${ov.apns ? '' : '<p class="hw-warn">iPhone alerts are not set up yet: Howl needs the Apple push key (APNS_KEY, APNS_KEY_ID, APNS_TEAM_ID).</p>'}
      <section class="hw-card">
        <div class="hw-head"><h3>Devices</h3>${webPush ? '<button type="button" class="hw-btn hw-small hw-primary" data-act="web-push">Get alerts in this browser</button>' : ''}</div>
        ${ov.devices.length ? ov.devices.map(deviceRow).join('') : '<p class="hw-muted">No devices yet.</p>'}
        ${ios.length ? '' : '<p class="hw-muted">To add your iPhone, open the Dogear app, go to Alerts, and allow notifications.</p>'}
      </section>
      ${isPerson() ? '' : `<section class="hw-card">
        <div class="hw-head"><h3>People</h3><button type="button" class="hw-btn hw-small" data-act="new-person">Add person</button></div>
        <p class="hw-muted">Each person has their own user key and devices, and sees only their own alerts. They sign in to Dogear with their email (invite them to a Dogear space first), and their iPhone signs up for alerts there.</p>
        <div data-new-person hidden></div>
        ${ov.people.map(personRow).join('')}
      </section>
      <section class="hw-card">
        <div class="hw-head"><h3>Delivery groups</h3><button type="button" class="hw-btn hw-small" data-act="new-group">New group</button></div>
        <p class="hw-muted">A group has its own key, used in place of a user key, and sends to the people and devices in it.</p>
        <div data-new-group hidden></div>
        ${ov.groups.map(groupRow).join('') || ''}
      </section>`}`;
  }

  function personRow(p) {
    return `<div class="hw-person" data-person="${esc(p.id)}">
      <span class="hw-icon hw-letter" aria-hidden="true">${esc(nm(p).slice(0, 1).toUpperCase())}</span>
      <div class="hw-app-main"><b>${esc(nm(p))}</b>
        <span class="hw-muted hw-small-text">${p.owner ? 'Owner (you)' : esc(p.email || 'No email yet: they can\'t sign in')} · ${p.devices} device${p.devices === 1 ? '' : 's'}</span>
        <span class="hw-key hw-small-text"><code>${esc(p.key)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(p.key)}" aria-label="Copy ${esc(p.name)}'s user key" title="Copy">${SVG.copy}</button></span></div>
      <button type="button" class="hw-btn hw-small" data-act="person-edit">Edit</button>
    </div>`;
  }

  function personEditor(p) {
    return `<form class="hw-form" data-person-form="${p ? esc(p.id) : ''}">
      <div class="hw-row">
        <label>Name<input name="name" maxlength="60" value="${esc(p ? p.name : '')}" required></label>
        ${p && p.owner ? '' : `<label><span>Email <span class="hw-muted">(the one they sign in to Dogear with)</span></span><input name="email" type="email" value="${esc(p ? p.email || '' : '')}" autocapitalize="off"></label>`}
      </div>
      <div class="hw-actions"><button type="submit" class="hw-btn hw-primary">${p ? 'Save' : 'Add person'}</button><button type="button" class="hw-btn hw-ghost" data-act="person-cancel">Cancel</button>${p ? '<button type="button" class="hw-btn" data-act="person-key">New key…</button>' : ''}${p && !p.owner ? '<button type="button" class="hw-btn hw-danger" data-act="person-delete">Remove…</button>' : ''}</div>
    </form>`;
  }

  function deviceRow(d) {
    return `<div class="hw-dev${d.enabled ? '' : ' off'}" data-dev="${esc(d.id)}">
      <span class="hw-icon hw-emoji" aria-hidden="true">${d.kind === 'ios' ? '📱' : '💻'}</span>
      <div class="hw-app-main"><b>${esc(d.name)}</b><span class="hw-muted hw-small-text">${d.kind === 'ios' ? `iPhone (Dogear)${d.apns_env === 'sandbox' ? ', test build' : ''}` : 'Browser'} · seen ${esc(ago(d.last_seen))}${d.enabled ? '' : ' · off'}${d.last_error ? ` · last error: ${esc(d.last_error)}` : ''}</span>
        ${ov.people.length > 1 ? `<label class="hw-inline hw-small-text">Gets alerts for <select data-in="dev-person">${ov.people.map((p) => `<option value="${esc(p.id)}"${d.person === p.id ? ' selected' : ''}>${esc(nm(p))}</option>`).join('')}</select></label>` : ''}</div>
      <button type="button" class="hw-btn hw-small" data-act="dev-test">Test</button>
      <button type="button" class="hw-btn hw-small" data-act="dev-menu">Edit</button>
    </div>`;
  }

  function groupRow(g) {
    const names = [...ov.people.filter((p) => (g.people || []).includes(p.id)).map((p) => nm(p)), ...ov.devices.filter((d) => g.devices.includes(d.id)).map((d) => d.name)];
    return `<div class="hw-group" data-group="${esc(g.key)}">
      <div class="hw-app-main"><b>${esc(g.name)}</b><span class="hw-muted hw-small-text">${names.length ? esc(names.join(', ')) : 'Nobody yet'}</span>
      <span class="hw-key hw-small-text"><code>${esc(g.key)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(g.key)}" aria-label="Copy the group key" title="Copy">${SVG.copy}</button></span></div>
      <button type="button" class="hw-btn hw-small" data-act="group-edit">Edit</button>
    </div>`;
  }

  function groupEditor(g) {
    return `<form class="hw-form" data-group-form="${g ? esc(g.key) : ''}">
      <label>Name<input name="name" maxlength="60" value="${esc(g ? g.name : '')}" required></label>
      ${ov.people.length > 1 ? `<fieldset class="hw-to"><legend>People <span class="hw-muted">(all their devices)</span></legend>${ov.people.map((p) => `<label class="hw-check"><input type="checkbox" name="person" value="${esc(p.id)}"${g && (g.people || []).includes(p.id) ? ' checked' : ''}> ${esc(nm(p))}</label>`).join('')}</fieldset>` : ''}
      <fieldset class="hw-to"><legend>${ov.people.length > 1 ? 'And these devices' : 'Devices'}</legend>${ov.devices.map((d) => `<label class="hw-check"><input type="checkbox" name="dev" value="${esc(d.id)}"${g && g.devices.includes(d.id) ? ' checked' : ''}> ${esc(d.name)}</label>`).join('') || '<p class="hw-muted">No devices yet.</p>'}</fieldset>
      <div class="hw-actions"><button type="submit" class="hw-btn hw-primary">${g ? 'Save' : 'Create group'}</button><button type="button" class="hw-btn hw-ghost" data-act="group-cancel">Cancel</button>${g ? '<button type="button" class="hw-btn hw-danger" data-act="group-delete">Delete…</button>' : ''}</div>
    </form>`;
  }

  // ---------------- Settings ----------------
  // ---------------- Email options (main address and aliases) ----------------
  const PRIOS = [[-2, 'Lowest (no alert)'], [-1, 'Low (no sound)'], [0, 'Normal'], [1, 'High'], [2, 'Emergency (repeats until acknowledged)']];
  const TITLES = [['subject', 'Subject'], ['sender', 'Sender'], ['both', 'Sender: Subject']];
  const emailParts = () => (ov.settings.email.address || ov.email || 'howl@example.com').split('@');
  const plusAddr = (name) => { const [l, d] = emailParts(); return `${l.split('+')[0]}+${name}@${d}`; };
  const directAddr = (name) => `${name}@${emailParts()[1]}`;
  function addressList() {
    if (!ov.email && !ov.settings.email.address) return '';
    return `<p class="hw-muted hw-small-text">Your user key works as an address too, like Pushover's: <code>${esc(directAddr(ov.user_key.toLowerCase()))}</code> (it needs its own routing rule).</p>`;
  }
  function emailFields(px, o, alias) {
    const own = ov.apps.filter((a) => !a.system);
    const devs = ov.devices || [];
    const ck = (k, label, on) => `<label class="hw-check"><input type="checkbox" name="${px}${k}"${on ? ' checked' : ''}> ${label}</label>`;
    return `
      <div class="hw-row">
        <label>Send as<select name="${px}app"><option value="">Email</option>${own.map((a) => `<option value="${esc(a.id)}"${o.app === a.id ? ' selected' : ''}>${esc(a.name)}</option>`).join('')}</select></label>
        <label>Priority<select name="${px}priority">${PRIOS.filter(([v]) => v < 2).map(([v, n]) => `<option value="${v}"${Math.min(1, o.priority ?? 0) === v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      </div>
      ${ov.people.length > 1 || ov.groups.length ? `<label>Send to<select name="${px}key"><option value="">${esc(nm(ov.people.find((p) => p.owner)))}</option>${ov.people.filter((p) => !p.owner).map((p) => `<option value="${esc(p.key)}"${o.key === p.key ? ' selected' : ''}>${esc(p.name)}</option>`).join('')}${ov.groups.map((g) => `<option value="${esc(g.key)}"${o.key === g.key ? ' selected' : ''}>Group: ${esc(g.name)}</option>`).join('')}</select></label>` : ''}
      <div class="hw-row">
        <label>Sound<select name="${px}sound"><option value="">App or default sound</option>${Object.entries(ov.sounds).map(([k, n]) => `<option value="${k}"${o.sound === k ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select></label>
        <label>Title<select name="${px}title">${TITLES.map(([v, n]) => `<option value="${v}"${(o.title || 'subject') === v ? ' selected' : ''}>${n}</option>`).join('')}</select></label>
      </div>
      ${devs.length ? `<fieldset class="hw-days"><legend>Only these devices <span class="hw-muted">(none ticked = all)</span></legend>${devs.map((d) => `<label class="hw-check"><input type="checkbox" name="${px}dev" value="${esc(d.name)}"${(o.devices || []).includes(d.name) ? ' checked' : ''}> ${esc(d.name)}</label>`).join('')}</fieldset>` : ''}
      <fieldset class="hw-opts"><legend>Formatting</legend>
        ${ck('html', 'Keep bold, italic and links from HTML email', o.html)}
        ${ck('mono', 'Monospace text', o.mono)}
        ${ck('strip', 'Remove quoted replies and signatures', o.strip !== false)}
        ${ck('attach', 'Attach the first picture', o.attach !== false)}
        ${ck('url', 'Use the first link as the alert\'s link', o.url)}
      </fieldset>
      <label><span>Only from these senders <span class="hw-muted">(one per line; @example.com for a whole domain; * for anyone; empty = ${alias ? 'same as your main address' : 'only you'}. Senders must pass their mail server's SPF or DKIM check. Email can't send emergencies.)</span></span><textarea name="${px}senders" rows="2">${esc((o.senders || []).join('\n'))}</textarea></label>`;
  }
  function readEmailFields(f, px) {
    return {
      key: f.get(`${px}key`) || null, app: f.get(`${px}app`) || null, priority: Number(f.get(`${px}priority`) || 0), sound: f.get(`${px}sound`) || null,
      title: f.get(`${px}title`) || 'subject', devices: f.getAll(`${px}dev`),
      html: f.get(`${px}html`) === 'on', mono: f.get(`${px}mono`) === 'on', strip: f.get(`${px}strip`) === 'on',
      attach: f.get(`${px}attach`) === 'on', url: f.get(`${px}url`) === 'on',
      senders: String(f.get(`${px}senders`) || '').split(/\s+/).filter(Boolean),
    };
  }
  let aliasSeq = 0;
  function aliasBlock(a, i) {
    const px = `a${i}_`;
    aliasSeq = Math.max(aliasSeq, i + 1);
    const pr = PRIOS.find(([v]) => v === Math.min(1, a.priority ?? 0));
    return `<details class="hw-alias" data-alias="${px}"${a.name ? '' : ' open'}>
      <summary><b>${esc(a.name || 'New alias')}</b>${a.name ? ` <span class="hw-muted">${esc(plusAddr(a.name))} · ${esc(pr ? pr[1].split(' (')[0] : 'Normal')}${a.on === false ? ' · off' : ''}</span>` : ''}</summary>
      <div class="hw-row">
        <label>Name<input name="${px}name" value="${esc(a.name || '')}" placeholder="e.g. backups" pattern="[a-z0-9][a-z0-9._\-]{0,39}" maxlength="40" autocapitalize="off" required></label>
        <label class="hw-check hw-end"><input type="checkbox" name="${px}on"${a.on !== false ? ' checked' : ''}> On</label>
      </div>
      ${emailFields(px, a, true)}
      <div class="hw-actions"><button type="button" class="hw-btn hw-small hw-ghost" data-act="del-alias">Delete alias</button></div>
    </details>`;
  }

  function drawSettings() {
    if (isPerson()) {
      body.innerHTML = `<section class="hw-card">
        <h3>Your account</h3>
        <p class="hw-muted">Signed in as ${esc(ov.person.name)}${ov.person.email ? ` (${esc(ov.person.email)})` : ''}.</p>
        <label>User key</label>
        <p class="hw-key"><code>${esc(ov.user_key)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(ov.user_key)}" aria-label="Copy the user key" title="Copy">${SVG.copy}</button><button type="button" class="hw-btn hw-small hw-ghost" data-act="rotate-user">New key…</button></p>
        <p class="hw-muted hw-small-text">Alerts sent with this key reach only your devices. Use it with an app token from Adrian, at <code>${esc(ov.api)}/1/messages.json</code>.</p>
      </section>`;
      return;
    }
    const s = ov.settings;
    const w = s.watch || { line: { on: false, days: [1, 2, 3, 4, 5], from: '06:30', to: '09:30', from2: '16:00', to2: '19:00' }, rain: { on: false, days: [0, 1, 2, 3, 4, 5, 6], from: '07:00', to: '21:00', chance: 60 } };
    const sounds = Object.entries(ov.sounds);
    let zones = [];
    try { zones = Intl.supportedValuesOf('timeZone'); } catch { zones = [s.tz]; }
    body.innerHTML = `
      <form class="hw-form hw-settings">
        <section class="hw-card">
          <h3>Your account</h3>
          <label>User key</label>
          <p class="hw-key"><code>${esc(ov.user_key)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(ov.user_key)}" aria-label="Copy the user key" title="Copy">${SVG.copy}</button><button type="button" class="hw-btn hw-small hw-ghost" data-act="rotate-user">New key…</button></p>
          ${ov.email ? `<label>Email address</label><p class="hw-key"><code>${esc(ov.email)}</code><button type="button" class="hw-icon-btn" data-act="copy" data-text="${esc(ov.email)}" aria-label="Copy the email address" title="Copy">${SVG.copy}</button></p>` : '<p class="hw-muted">Set your email address under Email below.</p>'}
          <p class="hw-muted hw-small-text">API: <code>${esc(ov.api)}/1/messages.json</code>, with the same fields as Pushover.</p>
        </section>
        <section class="hw-card">
          <h3>Quiet hours</h3>
          <p class="hw-muted">Normal and low alerts arrive without sound. High and emergency alerts still ring.</p>
          <label class="hw-check"><input type="checkbox" name="quiet_on"${s.quiet.on ? ' checked' : ''}> Quiet hours on</label>
          <div class="hw-row"><label>From<input type="time" name="quiet_start" value="${esc(s.quiet.start)}"></label><label>Until<input type="time" name="quiet_end" value="${esc(s.quiet.end)}"></label></div>
          <fieldset class="hw-days"><legend>On</legend>${DAYS.map((d, i) => `<label class="hw-check"><input type="checkbox" name="day" value="${i}"${s.quiet.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}</fieldset>
          <label>Time zone<select name="tz">${zones.map((z) => `<option${z === s.tz ? ' selected' : ''}>${esc(z)}</option>`).join('')}</select></label>
        </section>
        <section class="hw-card">
          <h3>Watches</h3>
          <p class="hw-muted">Alerts Howl sends by itself. It checks every 10 minutes during the hours you pick.</p>
          <label class="hw-check"><input type="checkbox" name="wl_on"${w.line.on ? ' checked' : ''}> Line disruptions <span class="hw-muted">(Transport Victoria, for the lines on your Departures board)</span></label>
          <div class="hw-row"><label>From<input type="time" name="wl_from" value="${esc(w.line.from)}"></label><label>Until<input type="time" name="wl_to" value="${esc(w.line.to)}"></label></div>
          <div class="hw-row"><label>and from<input type="time" name="wl_from2" value="${esc(w.line.from2 || '')}"></label><label>Until<input type="time" name="wl_to2" value="${esc(w.line.to2 || '')}"></label></div>
          <fieldset class="hw-days"><legend>On</legend>${DAYS.map((d, i) => `<label class="hw-check"><input type="checkbox" name="wl_day" value="${i}"${w.line.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}</fieldset>
          <label class="hw-check"><input type="checkbox" name="wl_planned"${w.line.planned ? ' checked' : ''}> Also tell me about works starting later today</label>
          <hr class="hw-sep">
          <label class="hw-check"><input type="checkbox" name="wr_on"${w.rain.on ? ' checked' : ''}> Rain in the next hour <span class="hw-muted">(Fairfield, Open-Meteo; at most every 3 hours)</span></label>
          <div class="hw-row"><label>From<input type="time" name="wr_from" value="${esc(w.rain.from)}"></label><label>Until<input type="time" name="wr_to" value="${esc(w.rain.to)}"></label></div>
          <fieldset class="hw-days"><legend>On</legend>${DAYS.map((d, i) => `<label class="hw-check"><input type="checkbox" name="wr_day" value="${i}"${w.rain.days.includes(i) ? ' checked' : ''}> ${d}</label>`).join('')}</fieldset>
          <label>Chance of rain at least<select name="wr_chance">${[40, 50, 60, 70, 80, 90].map((n) => `<option value="${n}"${w.rain.chance === n ? ' selected' : ''}>${n}%</option>`).join('')}</select></label>
          <hr class="hw-sep">
          <label class="hw-check"><input type="checkbox" name="wt_on"${w.trips && w.trips.on ? ' checked' : ''}> Leave now for trip bookings <span class="hw-muted">(Satchel: 15 minutes before you need to leave home)</span></label>
          <div class="hw-row"><label>From<input type="time" name="wt_from" value="${esc((w.trips && w.trips.from) || '05:00')}"></label><label>Until<input type="time" name="wt_to" value="${esc((w.trips && w.trips.to) || '23:00')}"></label></div>
        </section>
        <section class="hw-card">
          <h3>Alerts</h3>
          <label>Default sound<span class="hw-inline"><select name="sound">${sounds.map(([k, n]) => `<option value="${k}"${s.sound === k ? ' selected' : ''}>${esc(n)}</option>`).join('')}</select>${sound('howl') ? `<button type="button" class="hw-icon-btn" data-act="play" aria-label="Play the sound" title="Play">${SVG.play}</button>` : ''}</span></label>
          <label>Keep history for<select name="keep_days">${[7, 30, 90, 180, 365].map((n) => `<option value="${n}"${s.keep_days === n ? ' selected' : ''}>${n} days</option>`).join('')}</select></label>
          <p class="hw-muted hw-small-text">Emergency alerts: ${ov.critical ? 'Critical Alerts (ring through silent mode)' : 'Time Sensitive (Apple has not granted Critical Alerts yet)'}.</p>
        </section>
        <section class="hw-card">
          <h3>Email</h3>
          <p class="hw-muted">Mail sent to Howl becomes an alert. Options after a + change one email: <code>+p1</code> high priority, <code>+siren</code> a sound, <code>+kennel</code> send as that app.</p>
          <label class="hw-check"><input type="checkbox" name="email_on"${s.email.on ? ' checked' : ''}> Accept email</label>
          <label><span>Your email address <span class="hw-muted">(the one Cloudflare Email Routing sends to Howl)</span></span><input type="email" name="email_address" value="${esc(s.email.address || ov.email || '')}" placeholder="howl@example.com"></label>
          ${addressList()}
          <details class="hw-more"><summary>Options for your main address</summary>${emailFields('m_', s.email, false)}</details>
        </section>
        <section class="hw-card">
          <div class="hw-head"><h3>Email aliases</h3><button type="button" class="hw-btn hw-small" data-act="add-alias">Add alias</button></div>
          <p class="hw-muted">Each alias has its own app, priority, sound, devices and formatting. Send to <code>${esc(plusAddr('alias'))}</code> with no extra setup, or add a Cloudflare routing rule for <code>${esc(directAddr('alias'))}</code>.</p>
          <div data-aliases>${(s.email.aliases || []).map((a, i) => aliasBlock(a, i)).join('') || '<p class="hw-muted" data-no-alias>No aliases yet.</p>'}</div>
        </section>
        <div class="hw-actions"><button type="submit" class="hw-btn hw-primary">Save settings</button></div>
      </form>`;
  }

  // ---------------- Events ----------------
  el.addEventListener('click', async (e) => {
    const t = e.target.closest('[data-tab],[data-act]');
    if (!t || !el.contains(t)) return;
    if (t.dataset.tab) { setTab(t.dataset.tab); if (t.dataset.tab === 'alerts') loadList(); return; }
    const act = t.dataset.act;
    const row = t.closest('[data-id]');
    const id = row && Number(row.dataset.id);
    try {
      if (act === 'more') loadList(false);
      else if (act === 'del') {
        await call('DELETE', `/messages/${id}`);
        list = list.filter((m) => m.id !== id); drawList();
      } else if (act === 'ack') {
        await call('POST', `/messages/${id}/ack`, { device: opts.deviceName || 'web' });
        toast(el, 'Acknowledged'); loadList();
      } else if (act === 'cancel') {
        await call('POST', `/messages/${id}/cancel`, {});
        loadList();
      } else if (act === 'clear') {
        const what = appFilter ? 'this app\'s alerts' : 'all alerts';
        if (!await ask(`Delete ${what}? Emergency alerts still waiting for an answer are kept.`)) return;
        await call('POST', '/messages/clear', { app: appFilter || undefined });
        loadList();
      } else if (act === 'play') {
        const sel = t.parentElement.querySelector('select');
        const name = sel.value || ov.settings.sound;
        const url = sound(name);
        if (audio) audio.pause();
        if (url && name !== 'none') { audio = new Audio(url); audio.play().catch(() => toast(el, 'Your browser blocked the sound')); }
      } else if (act === 'curl') {
        const pre = $('[data-curl]', body);
        pre.hidden = !pre.hidden;
        pre.textContent = curlFor(sendFields($('.hw-send', body)));
      } else if (act === 'copy') copy(el, t.dataset.text);
      else if (act === 'rotate-user') {
        if (!await ask('Make a new user key? Scripts using the old one stop working until you update them.')) return;
        const r = await call('POST', '/user-key', {});
        ov.user_key = r.user_key; draw();
      } else if (act === 'add-alias') {
        const box = $('[data-aliases]', body);
        const none = $('[data-no-alias]', box);
        if (none) none.hidden = true;
        box.insertAdjacentHTML('beforeend', aliasBlock({ name: '' }, aliasSeq));
        $$('[data-alias]', box).pop().querySelector('input').focus();
      } else if (act === 'del-alias') {
        t.closest('[data-alias]').remove();
        toast(el, 'Press Save settings to keep this change');
      } else if (act === 'new-app') {
        const box = $('[data-new-app]', body); box.hidden = false; box.innerHTML = appEditor(null); $('input[name=name]', box).focus();
      } else if (act === 'app-menu') {
        const a = ov.apps.find((x) => x.id === t.closest('[data-app]').dataset.app);
        const holder = t.closest('[data-app]');
        holder.insertAdjacentHTML('afterend', appEditor(a)); t.disabled = true;
      } else if (act === 'app-cancel') { drawApps(); }
      else if (act === 'logo-find') {
        const form = t.closest('form');
        const box = $('[data-logos]', form);
        const q = form.elements.name.value;
        if (!q.trim()) { toast(el, 'Type the app\'s name first'); return; }
        box.hidden = false; box.innerHTML = '<p class="hw-muted hw-small-text">Looking…</p>';
        const names = await findLogos(q).catch((err) => { fail(err); return []; });
        box.innerHTML = names.length
          ? `<p class="hw-muted hw-small-text">Tap one to use it. Logos from the open Dashboard Icons set.</p><div class="hw-logo-grid">${names.map((n) => `<button type="button" class="hw-logo" data-act="logo-pick" data-logo="${esc(n)}" title="${esc(n)}"><img src="${esc(logo(n))}" alt="" loading="lazy" width="40" height="40"><span>${esc(n)}</span></button>`).join('')}</div>`
          : `<p class="hw-muted hw-small-text">No logo matches “${esc(q)}”. Try a shorter name, or pick a picture.</p>`;
      } else if (act === 'logo-pick') {
        const form = t.closest('form');
        const r = await fetch(logo(t.dataset.logo), { credentials: 'same-origin' });
        if (!r.ok) { fail(new Error('Could not load that logo')); return; }
        const blob = await r.blob();
        form.dataset.icon = await iconData(new File([blob], 'logo.png', { type: 'image/png' }));
        form.elements.icon.value = '';
        $$('.hw-logo', form).forEach((b) => b.classList.toggle('on', b === t));
        toast(el, 'Logo ready; save to use it');
      }
      else if (act === 'app-token') {
        const aid = t.closest('[data-app-form]').dataset.appForm;
        const a = ov.apps.find((x) => x.id === aid);
        if (!await ask(`Make a new token for ${a.name}? The old token stops working at once.`)) return;
        const r = await call('POST', `/apps/${aid}/token`, {});
        await loadOverview(); drawApps(); showToken(r.token, a.name, aid);
      } else if (act === 'app-delete') {
        const aid = t.closest('[data-app-form]').dataset.appForm;
        const a = ov.apps.find((x) => x.id === aid);
        if (!await ask(`Delete ${a.name}? Its token stops working. Its alerts stay in the history.`)) return;
        await call('DELETE', `/apps/${aid}`); await loadOverview(); drawApps();
      } else if (act === 'dev-test') {
        const did = t.closest('[data-dev]').dataset.dev;
        t.disabled = true;
        const r = await call('POST', `/devices/${did}/test`, {});
        t.disabled = false;
        toast(el, r.ok ? 'Sent. It should arrive in a few seconds.' : `Not delivered: ${r.error || 'unknown error'}`);
        await loadOverview(); drawDevices();
      } else if (act === 'dev-menu') {
        const did = t.closest('[data-dev]').dataset.dev;
        const d = ov.devices.find((x) => x.id === did);
        const choice = await askText(`Rename ${d.name} (letters, digits, - and _), or type "off", "on" or "remove":`, d.name);
        if (choice === null) return;
        if (choice === 'remove') { if (await ask(`Remove ${d.name}? It gets no more alerts until it signs up again.`)) await call('DELETE', `/devices/${did}`); }
        else if (choice === 'off' || choice === 'on') await call('PATCH', `/devices/${did}`, { enabled: choice === 'on' });
        else if (choice.trim() && choice !== d.name) await call('PATCH', `/devices/${did}`, { name: choice });
        await loadOverview(); drawDevices();
      } else if (act === 'web-push') {
        await webPush.subscribe(async (subscription, name) => call('POST', '/devices/web', { subscription, name }));
        toast(el, 'This browser now gets alerts'); await loadOverview(); drawDevices();
      } else if (act === 'new-person') {
        const box = $('[data-new-person]', body); box.hidden = false; box.innerHTML = personEditor(null); $('input[name=name]', box).focus();
      } else if (act === 'person-edit') {
        const p = ov.people.find((x) => x.id === t.closest('[data-person]').dataset.person);
        t.closest('[data-person]').insertAdjacentHTML('afterend', personEditor(p)); t.disabled = true;
      } else if (act === 'person-cancel') drawDevices();
      else if (act === 'person-key') {
        const id = t.closest('[data-person-form]').dataset.personForm;
        if (!await ask('Make a new user key? Anything using the old one stops reaching them until it is updated.')) return;
        const r = await call('POST', `/people/${id}/key`, {});
        if (id === 'owner') ov.user_key = r.key;
        await loadOverview(); drawDevices(); toast(el, 'New key made');
      } else if (act === 'person-delete') {
        const id = t.closest('[data-person-form]').dataset.personForm;
        const p = ov.people.find((x) => x.id === id);
        if (!await ask(`Remove ${p.name}? Their devices stop getting alerts. Their past alerts stay in your history.`)) return;
        await call('DELETE', `/people/${id}`); await loadOverview(); drawDevices();
      } else if (act === 'new-group') {
        const box = $('[data-new-group]', body); box.hidden = false; box.innerHTML = groupEditor(null);
      } else if (act === 'group-edit') {
        const g = ov.groups.find((x) => x.key === t.closest('[data-group]').dataset.group);
        t.closest('[data-group]').insertAdjacentHTML('afterend', groupEditor(g)); t.disabled = true;
      } else if (act === 'group-cancel') drawDevices();
      else if (act === 'group-delete') {
        const key = t.closest('[data-group-form]').dataset.groupForm;
        if (!await ask('Delete this group? Scripts using its key stop working.')) return;
        await call('DELETE', `/groups/${key}`); await loadOverview(); drawDevices();
      }
    } catch { /* toast shown */ }
  });

  el.addEventListener('input', (e) => {
    const t = e.target;
    if (t.dataset.in === 'q') { clearTimeout(timers.q); timers.q = setTimeout(() => { q = t.value.trim(); loadList(); }, 300); }
    if (t.name === 'message' && t.closest('.hw-send')) $('[data-count]', body).textContent = `${t.value.length} / ${ov.limits.message}`;
  });

  el.addEventListener('change', async (e) => {
    const t = e.target;
    if (t.dataset.in === 'app') { appFilter = t.value; loadList(); return; }
    if (t.dataset.in === 'person') { personFilter = t.value; loadList(); return; }
    if (t.dataset.in === 'dev-person') { await call('PATCH', `/devices/${t.closest('[data-dev]').dataset.dev}`, { person: t.value }); await loadOverview(); drawDevices(); return; }
    const form = t.closest('form');
    if (form && form.classList.contains('hw-send')) {
      if (t.name === 'priority') {
        $('[data-pri-hint]', form).textContent = PRIORITY[t.value];
        $('[data-emerg]', form).hidden = t.value !== '2';
        form.elements.ttl.disabled = t.value === '2';
      }
      if (t.name === 'to') { const p = $('[data-pick]', form); if (p) p.hidden = t.value !== 'pick'; }
      if (t.name === 'pic') {
        const box = $('[data-pic]', form);
        pick = null; box.hidden = true;
        if (t.files[0]) {
          try {
            pick = await pictureData(t.files[0]);
            box.hidden = false;
            box.innerHTML = `<img src="${pick.url}" alt="The picture to send"><button type="button" class="hw-btn hw-small hw-ghost" data-act="pic-clear">Remove</button>`;
            $('[data-act=pic-clear]', box).onclick = () => { pick = null; t.value = ''; box.hidden = true; };
          } catch (err) { t.value = ''; fail(err); }
        }
      }
    }
    if (t.name === 'iconfile' && t.files[0]) {
      try { form.dataset.icon = await iconData(t.files[0]); form.elements.icon.value = ''; toast(el, 'Picture ready; save to use it'); } catch { fail(new Error('Could not read that picture')); }
    }
  });

  el.addEventListener('submit', async (e) => {
    e.preventDefault();
    const form = e.target;
    const btn = $('[type=submit]', form);
    btn.disabled = true;
    try {
      if (form.classList.contains('hw-send')) {
        const b = sendFields(form);
        if (pick) { b.attachment_base64 = pick.base64; b.attachment_type = pick.type; }
        if ($('[name=to]:checked', form)?.value === 'pick' && !b.device) throw new Error('Pick at least one device');
        await call('POST', '/messages', b);
        toast(el, b.priority === -2 ? 'Saved to the history' : 'Sent');
        form.reset(); pick = null; $('[data-pic]', form).hidden = true; $('[data-emerg]', form).hidden = true;
        $('[data-count]', form).textContent = `0 / ${ov.limits.message}`;
      } else if (form.dataset.appForm !== undefined) {
        const f = new FormData(form);
        const b = { name: f.get('name').trim(), sound: f.get('sound') || null, monthly_limit: Number(f.get('monthly_limit')) };
        if (form.dataset.icon) b.icon = form.dataset.icon; else if (f.get('icon').trim()) b.icon = f.get('icon').trim();
        else if (form.dataset.appForm) { const a = ov.apps.find((x) => x.id === form.dataset.appForm); if (a && a.icon && !a.icon.startsWith('data:')) b.icon = null; }
        const mute = f.get('mute');
        if (mute === '0') b.muted_until = null; else if (mute) b.muted_until = Date.now() + Number(mute) * 1000;
        if (form.dataset.appForm) { await call('PATCH', `/apps/${form.dataset.appForm}`, b); await loadOverview(); drawApps(); }
        else { const r = await call('POST', '/apps', b); await loadOverview(); drawApps(); showToken(r.token, r.app.name, r.app.id); }
      } else if (form.dataset.personForm !== undefined) {
        const f = new FormData(form);
        const b = { name: f.get('name').trim() };
        if (f.has('email')) b.email = f.get('email').trim();
        if (form.dataset.personForm) await call('PATCH', `/people/${form.dataset.personForm}`, b);
        else { const r = await call('POST', '/people', b); toast(el, `${r.person.name} added. Give them their user key, or send to them from the Send tab.`); }
        await loadOverview(); drawDevices();
      } else if (form.dataset.groupForm !== undefined) {
        const f = new FormData(form);
        const b = { name: f.get('name').trim(), devices: f.getAll('dev'), people: f.getAll('person') };
        if (form.dataset.groupForm) await call('PATCH', `/groups/${form.dataset.groupForm}`, b); else await call('POST', '/groups', b);
        await loadOverview(); drawDevices();
      } else if (form.classList.contains('hw-settings')) {
        const f = new FormData(form);
        const b = {
          tz: f.get('tz'), sound: f.get('sound'), keep_days: Number(f.get('keep_days')),
          quiet: { on: f.get('quiet_on') === 'on', start: f.get('quiet_start'), end: f.get('quiet_end'), days: f.getAll('day').map(Number) },
          watch: {
            line: { on: f.get('wl_on') === 'on', from: f.get('wl_from'), to: f.get('wl_to'), from2: f.get('wl_from2') || '', to2: f.get('wl_to2') || '', days: f.getAll('wl_day').map(Number), planned: f.get('wl_planned') === 'on' },
            rain: { on: f.get('wr_on') === 'on', from: f.get('wr_from'), to: f.get('wr_to'), days: f.getAll('wr_day').map(Number), chance: Number(f.get('wr_chance')) },
            trips: { on: f.get('wt_on') === 'on', from: f.get('wt_from'), to: f.get('wt_to'), days: [0, 1, 2, 3, 4, 5, 6] },
          },
          email: {
            on: f.get('email_on') === 'on', address: String(f.get('email_address') || '').trim() || null, ...readEmailFields(f, 'm_'),
            aliases: $$('[data-alias]', form).map((d) => ({ name: String(f.get(`${d.dataset.alias}name`) || '').trim().toLowerCase(), on: f.get(`${d.dataset.alias}on`) === 'on', ...readEmailFields(f, d.dataset.alias) })).filter((a) => a.name),
          },
        };
        const r = await call('PUT', '/settings', b);
        ov.settings = r.settings;
        if (r.settings.email.address) ov.email = r.settings.email.address;
        const dropped = b.email.aliases.length - r.settings.email.aliases.length;
        toast(el, dropped > 0 ? `Saved, but ${dropped} alias name${dropped > 1 ? 's were' : ' was'} not allowed or used twice` : 'Saved');
        drawSettings();
      }
    } catch (err) { if (err && !err.status) fail(err); } finally { btn.disabled = false; }
  });

  (async () => {
    $$('[data-tab]', el).forEach((b) => b.setAttribute('aria-selected', String(b.dataset.tab === tab)));
    draw();
    try { await loadOverview(); } catch (err) { body.innerHTML = `<div class="hw-empty"><p><b>Howl can't be reached right now.</b></p><p class="hw-muted">${esc(err && err.message || err)}</p></div>`; return; }
    if (!alive) return;
    draw();
    if (tab === 'alerts') loadList();
  })();

  // Fresh alerts while the screen is open (every 30 s, only when visible).
  const poll = setInterval(() => { if (alive && tab === 'alerts' && document.visibilityState === 'visible' && !q) loadList(); }, 30000);
  return {
    close() { alive = false; clearInterval(poll); if (audio) audio.pause(); },
    refresh() { loadOverview().then(() => { draw(); if (tab === 'alerts') loadList(); }).catch(() => {}); },
    show(next) { setTab(next); if (next === 'alerts') loadList(); },
  };
}
