// Load bundled dashboard-icons assets into memory at boot.

import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const assets = join(dirname(fileURLToPath(import.meta.url)), 'assets');
const icons = new Map();
try {
  for (const f of readdirSync(join(assets, 'icons'))) {
    if (f.endsWith('.svg')) icons.set(f.slice(0, -4), readFileSync(join(assets, 'icons', f), 'utf8'));
  }
} catch {
  // Missing icons fall back to a generated initial.
}

// Brand files: the app icon for the Unraid templates, the tab icon and the inline mark.
function brandFile(name, encoding) {
  try {
    return readFileSync(join(assets, name), encoding);
  } catch {
    // Pages omit a missing brand file.
    return null;
  }
}
const logo = brandFile('logo.png');
const favicon = brandFile('favicon.png');
const mark = (brandFile('mark.svg', 'utf8') || '').trim();

// Load bundled WOFF2 fonts into memory at boot.
const fonts = new Map();
try {
  for (const f of readdirSync(join(assets, 'fonts'))) {
    if (f.endsWith('.woff2')) fonts.set(f, readFileSync(join(assets, 'fonts', f)));
  }
} catch {
  // Use the system font stack when bundled fonts are absent.
}


export function getLogo() {
  return logo;
}

export function getFavicon() {
  return favicon;
}

export function getMark() {
  return mark;
}

export function getFont(name) {
  if (!/^[a-z0-9-]+\.woff2$/.test(name)) return null;
  return fonts.get(name) || null;
}

export function hasIcon(kind) {
  return icons.has(kind);
}

export function getIcon(kind) {
  return icons.get(kind) || null;
}
