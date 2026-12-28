import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach } from 'vitest';

export function createTempDirTracker(
  lifecycle: 'afterEach' | 'afterAll' = 'afterEach'
): (prefix: string) => string {
  const tempDirs: string[] = [];
  const cleanup = (): void => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        rmSync(dir, { recursive: true, force: true });
      }
    }
  };

  if (lifecycle === 'afterAll') {
    afterAll(cleanup);
  } else {
    afterEach(cleanup);
  }

  return (prefix: string): string => {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  };
}
