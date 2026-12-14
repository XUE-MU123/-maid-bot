import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

// 渲染器在模块加载时确定缓存路径。
export const originalDir = process.cwd();
export const testDir = mkdtempSync(join(tmpdir(), 'maid-offline-'));
process.chdir(testDir);
process.on('exit', () => {
  process.chdir(originalDir);
  rmSync(testDir, { recursive: true, force: true });
});
