// Turning JSON into words. Apps often send JSON where a message is expected: a webhook body,
// an ntfy topic post, or a Pushover/Gotify "message" that is itself a JSON string (a Home
// Assistant template, a script piping curl output). Alerts should read like alerts, never as
// {"a":1,...}, so the shapes apps commonly send are understood, and anything else is laid
// out as "Key: value" lines.

const pickStr = (o, ...keys) => { for (const k of keys) { const v = k.split('.').reduce((x, p) => (x == null ? x : x[p]), o); if (typeof v === 'string' && v.trim()) return v.trim(); if (typeof v === 'number') return String(v); } return ''; };

// Apprise's notify types as Howl priorities.
const APPRISE_TYPES = { info: 0, success: 0, warning: 0, failure: 1 };

// Title, message, link and priority from the JSON shapes apps commonly send.
export function fromWebhook(body, headers = new Headers()) {
  if (typeof body === 'string' || body == null) return { message: String(body || '').trim() };
  if (Array.isArray(body)) body = body[0] || {};
  const gh = headers.get('x-github-event');
  if (gh) {
    const repo = pickStr(body, 'repository.full_name');
    const what = pickStr(body, 'pull_request.title', 'issue.title', 'release.name', 'head_commit.message', 'workflow_run.name', 'check_run.name', 'comment.body');
    const who = pickStr(body, 'sender.login');
    return {
      title: `${repo || 'GitHub'}: ${gh.replace(/_/g, ' ')}${body.action ? ` ${body.action}` : ''}`,
      message: [what, who && `by ${who}`].filter(Boolean).join('\n') || gh,
      url: pickStr(body, 'pull_request.html_url', 'issue.html_url', 'release.html_url', 'comment.html_url', 'workflow_run.html_url', 'compare', 'repository.html_url'),
    };
  }
  // Alertmanager (and Grafana, which sends the same alerts list plus its own title/message).
  if (Array.isArray(body.alerts) && body.alerts.length) {
    const firing = body.status === 'firing';
    const name = pickStr(body, 'commonLabels.alertname') || pickStr(body.alerts[0], 'labels.alertname');
    const lines = body.alerts.slice(0, 10).map((a) => `${a.status === 'resolved' ? '✓' : '•'} ${pickStr(a, 'annotations.summary', 'annotations.description', 'labels.alertname') || 'alert'}`);
    const sev = (pickStr(body, 'commonLabels.severity') || '').toLowerCase();
    return {
      title: pickStr(body, 'title') || `[${String(body.status || 'alert').toUpperCase()}${body.alerts.length > 1 ? `:${body.alerts.length}` : ''}] ${name}`.trim(),
      message: pickStr(body, 'message') || lines.join('\n'),
      url: pickStr(body, 'externalURL', 'ruleUrl') || pickStr(body.alerts[0], 'generatorURL'),
      priority: firing ? (/critical|page|high/.test(sev) ? 1 : 0) : -1,
    };
  }
  // Uptime Kuma.
  if (body.heartbeat || body.monitor) {
    const down = body.heartbeat && Number(body.heartbeat.status) === 0;
    return { title: pickStr(body, 'monitor.name') || 'Uptime Kuma', message: pickStr(body, 'msg', 'heartbeat.msg') || (down ? 'Down' : 'Up'), url: pickStr(body, 'monitor.url'), priority: down ? 1 : 0 };
  }
  // Discord.
  if (body.content !== undefined || Array.isArray(body.embeds)) {
    const e = (body.embeds || [])[0] || {};
    return { title: pickStr(e, 'title') || pickStr(body, 'username'), message: [pickStr(body, 'content'), pickStr(e, 'description')].filter(Boolean).join('\n'), url: pickStr(e, 'url') };
  }
  // Apprise's JSON (json:// and jsons://) and form (form://) services: {version, title,
  // message, type}. SABnzbd, Bazarr, Changedetection and others send through Apprise. The type
  // sets the priority: failures (SABnzbd's "Job failed", "Error") are high, the rest normal.
  const type = typeof body.type === 'string' ? body.type.toLowerCase() : '';
  if (APPRISE_TYPES[type] !== undefined && (body.version !== undefined || headers.get('user-agent')?.match(/apprise|sabnzbd/i))) {
    return { title: pickStr(body, 'title'), message: pickStr(body, 'message', 'body') || pickStr(body, 'title'), priority: APPRISE_TYPES[type] };
  }
  // Slack (text, or the text in blocks/attachments) and plain shapes.
  const blocks = Array.isArray(body.blocks) ? body.blocks.map((x) => pickStr(x, 'text.text')).filter(Boolean).join('\n') : '';
  const att = Array.isArray(body.attachments) ? body.attachments.map((x) => pickStr(x, 'title', 'text', 'fallback')).filter(Boolean).join('\n') : '';
  const p = Number(body.priority);
  return {
    title: pickStr(body, 'title', 'subject', 'summary', 'name', 'event', 'topic'),
    message: pickStr(body, 'message', 'text', 'body', 'content', 'description', 'msg', 'details') || blocks || att,
    url: pickStr(body, 'url', 'link', 'click', 'html_url'),
    priority: Number.isInteger(p) && p >= -2 && p <= 2 ? p : undefined,
  };
}

// Any JSON value as short "Key: value" lines (nested keys joined with dots).
export function readableJson(value, { maxLines = 25 } = {}) {
  const lines = [];
  const label = (k) => String(k).replace(/[_-]+/g, ' ').replace(/^\w/, (c) => c.toUpperCase());
  const scalar = (v) => (typeof v === 'boolean' ? (v ? 'yes' : 'no') : String(v).trim());
  const walk = (v, key, depth) => {
    if (lines.length >= maxLines || v === null || v === undefined || v === '') return;
    if (typeof v !== 'object') { const t = scalar(v); if (t) lines.push(key ? `${key}: ${t}` : t); return; }
    if (Array.isArray(v)) {
      if (v.every((x) => x === null || typeof x !== 'object')) {
        const t = v.filter((x) => x !== null && x !== '').map(scalar).join(', ');
        if (t) lines.push(key ? `${key}: ${t}` : t);
        return;
      }
      v.slice(0, maxLines).forEach((x, i) => walk(x, v.length > 1 ? `${key ? `${key} ` : ''}${i + 1}` : key, depth + 1));
      return;
    }
    if (depth > 4) { lines.push(`${key}: …`); return; }
    for (const [k, x] of Object.entries(v)) walk(x, key ? `${key} › ${label(k)}` : label(k), depth + 1);
  };
  walk(value, '', 0);
  return lines.length >= maxLines ? [...lines.slice(0, maxLines - 1), '…'].join('\n') : lines.join('\n');
}

// A message text that is really JSON: parsed, or null when it isn't JSON (or is a bare
// number or quoted string, which read fine as they are).
export function parseJsonText(text) {
  const t = String(text ?? '').trim();
  if (!/^[{[]/.test(t) || !/[}\]]$/.test(t)) return null;
  try { const v = JSON.parse(t); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

// Title, message and link from any JSON body: a known shape first, then Key: value lines.
export function fromJson(value, headers) {
  const got = fromWebhook(value, headers);
  if (!got.message || parseJsonText(got.message)) {
    const rest = readableJson(value);
    got.message = rest || got.title || '';
  }
  return got;
}

// Fields about to be sent whose message is JSON get a readable message (and the title and
// link from it, unless the sender gave its own). Monospace messages are left exactly as sent.
export function tidyJsonFields(fields) {
  if (!fields || fields.monospace === 1 || fields.monospace === true || fields.monospace === '1' || fields.monospace === 'true') return fields;
  const v = parseJsonText(fields.message);
  if (!v) return fields;
  const got = fromJson(v);
  const out = { ...fields, message: got.message || String(fields.message) };
  if (!String(out.title ?? '').trim() && got.title) out.title = got.title;
  if (!out.url && got.url) out.url = got.url;
  if (out.html === 1 || out.html === '1' || out.html === true || out.html === 'true') out.html = 0;
  return out;
}
