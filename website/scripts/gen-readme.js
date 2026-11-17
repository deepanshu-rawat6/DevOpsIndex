// Regenerates the section index in the root README.md from SECTIONS, so the
// README can't drift from the site. `--check` exits 1 if it is out of date.
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { SECTIONS, extractTitle, extractDescription } from './sync-content.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const README = path.join(ROOT, 'README.md');
const START = /<!-- index:start[^>]*-->/;
const END = '<!-- index:end -->';

const cell = s => s.replace(/\|/g, '\\|');
const sections = [...SECTIONS].sort((a, b) => a.order - b.order);

let out = '## Recommended Order\n\n';
out += sections.map(s => `${s.order}. [${s.title}](#${s.order}-${s.title.toLowerCase().replace(/[^a-z0-9 -]/g, '').replace(/ /g, '-')}) — ${s.readOrder.length} guides`).join('\n');
for (const s of sections) {
  out += `\n\n---\n\n## ${s.order}. ${s.title}\n\n| File | Topics |\n|------|--------|\n`;
  out += s.readOrder.map(key => {
    const rel = [`${key}.md`, `${key}/README.md`].find(r => fs.existsSync(path.join(ROOT, s.slug, r)));
    if (!rel) throw new Error(`${s.slug}/${key}: in readOrder but no file`);
    const md = fs.readFileSync(path.join(ROOT, s.slug, rel), 'utf8');
    return `| [${cell(extractTitle(md, rel))}](./${s.slug}/${rel}) | ${cell(extractDescription(md))} |`;
  }).join('\n');
  out += '\n\nRead in the order listed.';
}

const current = fs.readFileSync(README, 'utf8');
const startTag = current.match(START)?.[0];
if (!startTag || !current.includes(END)) throw new Error('index markers not found in README.md');
const next = current.slice(0, current.indexOf(startTag) + startTag.length) + '\n' + out + '\n' + current.slice(current.indexOf(END));

if (process.argv.includes('--check')) {
  if (next !== current) { console.error('README.md index is out of date — run: node website/scripts/gen-readme.js'); process.exit(1); }
} else {
  fs.writeFileSync(README, next);
  console.log('README.md index updated');
}
