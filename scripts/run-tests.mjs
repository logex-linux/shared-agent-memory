import {execFileSync, spawn} from 'node:child_process';
import {once} from 'node:events';
import {chmodSync, globSync, mkdtempSync, rmSync} from 'node:fs';
import {resolve} from 'node:path';
import {isolatedWorkspace} from './artifacts.mjs';

const work = await isolatedWorkspace('test');
const ownSockDir = process.env.SHARED_MEMORY_EMBED_SOCK_DIR ? undefined : mkdtempSync('/tmp/sam-t-');
if (ownSockDir) chmodSync(ownSockDir, 0o700);
const args = process.argv.slice(2);
const reportFlags = args.filter(arg => arg.startsWith('--report-dir='));
if (reportFlags.length > 1 || reportFlags[0] === '--report-dir=')
  throw Error('Use --report-dir=PATH to export test reports');
const report = reportFlags.length ? resolve(reportFlags[0].slice(13)) : undefined;
const testArgs = args.filter(arg => !arg.startsWith('--report-dir='));
const files = testArgs.some(arg => !arg.startsWith('-') && arg.endsWith('.mjs')) ? [] : globSync('tests/*.test.mjs').sort();
const env = {
  ...process.env,
  SAM_TEST_WORKSPACE: work,
  SAM_TEST_REPORT_DIR: report ?? '',
  SHARED_MEMORY_EMBED_SOCK_DIR: process.env.SHARED_MEMORY_EMBED_SOCK_DIR ?? ownSockDir,
  SHARED_MEMORY_EMBED_IDLE_MS: process.env.SHARED_MEMORY_EMBED_IDLE_MS ?? '3000',
};
try {
  const child = spawn(process.execPath, ['--test', '--test-concurrency=1', ...testArgs, ...files], {env, stdio: 'inherit'});
  const [code] = await once(child, 'close');
  process.exitCode = code ?? 1;
} finally {
  if (ownSockDir) {
    if (process.platform !== 'win32') {
      try {
        const lines = execFileSync('ps', ['-eo', 'pid=,args='], {encoding: 'utf8'}).split('\n');
        for (const line of lines) {
          const match = /^\s*(\d+)\s+(.+)$/.exec(line);
          if (match && match[2].includes('dist/embedding/daemon.js') && match[2].includes(ownSockDir)) {
            try { process.kill(Number(match[1]), 'SIGTERM'); } catch {}
          }
        }
      } catch {}
    }
    rmSync(ownSockDir, {recursive: true, force: true});
  }
}
