import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

// Build metadata only. The runnable bundle never needs Git or a checkout.
let commit = process.env.GITHUB_SHA || 'unknown';
try {
  const git = (...args) => execFileSync('git', args, {
    cwd: import.meta.dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
  }).trim();
  commit = git('rev-parse', 'HEAD');
  if (git('status', '--porcelain', '--', '.')) commit += '-dirty';
} catch {
  // Building from an exported source tree without .git.
}
writeFileSync(new URL('./dist/revision.txt', import.meta.url), commit);
