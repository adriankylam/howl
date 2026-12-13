// Builds public/icon-index.json: the names (and aliases) of the PNG logos in the open
// Dashboard Icons set (github.com/homarr-labs/dashboard-icons, Apache-2.0), so the app editor
// can find a logo by an app's name. Run again now and then to pick up new logos:
//   node tools/icon-index.mjs
import { writeFileSync } from 'node:fs';

const base = 'https://raw.githubusercontent.com/homarr-labs/dashboard-icons/main';
const tree = await (await fetch(`${base}/tree.json`)).json();
const meta = await (await fetch(`${base}/metadata.json`)).json();
const names = new Set(tree.png.map((f) => f.replace(/\.png$/, '')));
const out = [];
for (const n of [...names].sort()) {
  // Skip -dark/-light variants when the plain logo exists.
  const plain = n.replace(/-(dark|light)$/, '');
  if (plain !== n && names.has(plain)) continue;
  const aliases = (meta[n]?.aliases || []).map((a) => String(a).toLowerCase()).filter((a) => a && a !== n.replace(/-/g, ' '));
  out.push(aliases.length ? [n, ...aliases].join('|') : n);
}
writeFileSync(new URL('../public/icon-index.json', import.meta.url), JSON.stringify(out));
console.log(`${out.length} logos`);
