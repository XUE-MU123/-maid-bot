import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'frontend/dist');
const web = join(root, 'web');
const assets = join(web, 'assets');
for (const directory of [web, assets]) {
  if (existsSync(directory) && !lstatSync(directory).isDirectory()) {
    throw new Error('网页输出路径必须是普通目录');
  }
}
mkdirSync(assets, { recursive: true });
cpSync(join(dist, 'assets'), assets, { recursive: true, force: false, errorOnExist: false });
const temp = mkdtempSync(join(web, '.entry-'));
try {
  const entry = join(temp, 'index.html');
  copyFileSync(join(dist, 'index.html'), entry);
  renameSync(entry, join(web, 'index.html'));
} finally {
  rmSync(temp, { recursive: true, force: true });
}
