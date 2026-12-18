# Howl

Pushover-style alerts for Adrian's apps and scripts. Anything that can make an HTTP request
(or send an email) can push an alert to his iPhone, through the Dogear app, and to browsers.

- **howl.adrianlam.com**: the web page (behind Cloudflare Access) to send alerts, read the
  history, and manage apps, tokens, devices, groups, quiet hours and email.
- **howl.adrianlam.com/1/...**: an API that works like Pushover's, so scripts written for
  `api.pushover.net` only need the new host.
- **Dogear on the iPhone**: signs up for push, plays Howl's sounds, shows the history in its
  Alerts tab, and has an Acknowledge button for emergency alerts.

## Sending

```sh
curl -s https://howl.adrianlam.com/1/messages.json \
  --form-string "token=APP_TOKEN" \
  --form-string "user=USER_KEY" \
  --form-string "title=Backup" \
  --form-string "message=Backup finished"
```

Make an app (and its token) under **Apps** on the web page; the user key is shown there too.

| Pushover feature | Howl |
| --- | --- |
| `POST /1/messages.json`: message, title, url, url_title, html, monospace, timestamp, ttl, device, sound | Yes (form, multipart or JSON) |
| Priorities -2 to 2 | Yes. 1 is Time Sensitive (gets past Focus and quiet hours); 2 repeats every `retry` seconds until acknowledged or `expire` |
| Emergency receipts, `callback`, `tags`, cancel and cancel by tag | Yes (`/1/receipts/...`) |
| Attachments (`attachment` or `attachment_base64` + `attachment_type`) | Yes, up to about 1.9 MB (D1's row limit; Pushover allows 5 MB) |
| Sounds | 17 of Howl's own (`/1/sounds.json`), plus `vibrate` and `none` |
| Per-app tokens, icons, monthly limits (`X-Limit-App-*`, `/1/apps/limits.json`) | Yes (10,000 a month by default) |
| User and group keys, `/1/users/validate.json`, `/1/groups/:key.json` | Yes (groups are sets of devices) |
| Glances (`/1/glances.json`) | Yes: a Dogear widget shows them |
| Quiet hours, per-app mute | Yes (Settings, Apps) |
| Email to alert | Yes: `howl@lamaservers.com`, options after a `+` (`howl+p1+siren@...`, `howl+kennel@...`). Only your own address by default (Settings > Email > senders; `*` = anyone), the sender must pass SPF or DKIM, and email can't send emergencies (p2 arrives as High) |
| Message history | Yes, kept 90 days by default |
| Desktop alerts | Web Push in any browser (Devices > Get alerts in this browser) |
| Critical alerts through silent mode | After Apple grants the entitlement (then set `HOWL_CRITICAL` to `1`); until then emergency alerts are Time Sensitive |

Other Workers send over a service binding, with no token:

```jsonc
// wrangler.jsonc
"services": [{ "binding": "HOWL", "service": "howl", "entrypoint": "HowlSend" }]
```
```js
await env.HOWL.send({ app: 'Kennel', title: 'kibble is down', message: 'HTTP 522', priority: 1 });
```

## Third-party apps

Apps with a built-in Pushover option are locked to api.pushover.net. Most can also send to a
Gotify or ntfy server or a webhook at an address you choose, so Howl speaks those too
(`src/compat.js`), with the app's Howl token as the sign-in:

| Way in | Address | Token |
| --- | --- | --- |
| Gotify | server `https://howl.adrianlam.com/gotify` | application token |
| ntfy | server `https://howl.adrianlam.com/ntfy` | topic = token, or token as access token / password |
| Webhook | `https://howl.adrianlam.com/hook/APP_TOKEN` | in the address |

Webhooks understand Slack, Discord, Grafana, Alertmanager, Uptime Kuma, GitHub, Apprise and
plain `{title, message}`. Any of them take `?priority=`, `?sound=`, `?device=` and `?user=`.

### SABnzbd (and other Apprise apps)

SABnzbd's own Pushover option is locked to api.pushover.net, but it has Apprise built in.
In SABnzbd: **Config > Notifications > Apprise**, tick **Enable Apprise notifications**, and
put this in **URLs**:

```
jsons://howl.adrianlam.com/hook/APP_TOKEN
```

Tick the events you want, Save, then **Test Notification**. Apprise's type sets the
priority: "failure" (Job failed, Error) is high (1, Time Sensitive), the rest normal. Add
Howl's options with a `-` in front (Apprise's rule for query values):
`jsons://howl.adrianlam.com/hook/APP_TOKEN?-sound=siren&-priority=-1`. SABnzbd can also give
an event its own URL, for example a quieter one for "Added NZB".

## How it works

- `src/worker.js`: routes; `HowlApp` (Dogear's Alerts tab) and `HowlSend` (other Workers)
  entrypoints; the `email()` handler.
- `src/papi.js`: the Pushover-compatible API. `src/owner.js`: the web page's API.
- `src/send.js`: checks, history, delivery, emergency repeats, clean-up.
- `src/apns.js`: Apple push with a .p8 key (plain `fetch`). `src/webpush.js`: browsers.
- `src/pager.js`: one Durable Object whose alarm repeats emergencies and cleans up daily
  (no cron), and runs the watches.
- `src/watch.js`: **Watches** (Settings › Watches), alerts Howl sends by itself: Transport
  Victoria line disruptions on the lines on adrianlam.com's Departures board, during the commute
  hours you pick (each one once; "no service" and major delays as high priority; from
  adrianlam.com's `HomeDepartures.headsUp()` over the `HOMEPAGE` service binding), and rain
  starting within the hour in Fairfield (Open-Meteo 15-minute forecast, at most every 3 hours).
  While a watch is on, the pager wakes every 10 minutes in its hours and every 30 outside them.
- `public/assets/alerts.js` + `alerts.css`: the screens, also copied into Dogear.
- `tools/sounds.py`: makes the sounds in `public/sounds/` (and Dogear's copies).

D1 database `howl`. Free plan: Workers, D1, one SQLite Durable Object.

## Setup (once)

1. Workers Builds: import this repo as Worker `howl`, add the custom domain
   `howl.adrianlam.com`.
2. Cloudflare Access: an app for `howl.adrianlam.com` (Adrian only) with **Bypass** for
   `howl.adrianlam.com/1/*`, `/i/*`, `/gotify`, `/gotify/*`, `/ntfy`, `/ntfy/*` and `/hook/*`.
3. Secrets: `ACCESS_TEAM`, `ACCESS_AUD`, `ALLOWED_EMAIL`; Apple push: `APNS_KEY` (the whole
   .p8 file), `APNS_KEY_ID`, `APNS_TEAM_ID`.
4. Email (optional): Email Routing > custom address (now `howl@lamaservers.com`, because
   adrianlam.com mail is Microsoft 365) > Send to a Worker > `howl`. Subaddressing on for `+`.
5. Second address `howl.lamaservers.com` (custom domain on the same Worker): for senders that
   Bot Fight Mode on adrianlam.com challenges, such as GitHub Actions (the TestFlight alerts in
   Dogear, Satchel and Pedigree). It answers only the send paths (`/1/*`, `/hook/*`, `/ntfy`,
   `/gotify`) and `/i/*`; the page and owner API are 404 there. No Access app needed.

## Develop

```sh
npm test                # unit and API tests (Node 22+, no Cloudflare needed)
echo DEV_EMAIL=me@example.com > .dev.vars && npm run dev
python3 tools/sounds.py public/sounds
```
