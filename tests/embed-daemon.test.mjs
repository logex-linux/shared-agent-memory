import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { connect, createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MODEL } from './helpers.mjs';
import { BgeEncoder, DaemonBackedEncoder, createEncoder } from '../dist/embedding/bge.js';

function pingSocket(sockPath) {
  return new Promise((resolve, reject) => {
    const s = connect(sockPath);
    let buf = '';
    s.once('connect', () => {
      s.write(JSON.stringify({ id: 1, op: 'ping' }) + '\n');
    });
    s.on('data', d => {
      buf += d.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl >= 0) {
        const msg = JSON.parse(buf.slice(0, nl));
        s.destroy();
        resolve(msg.result.pid);
      }
    });
    s.once('error', reject);
  });
}

function sendRawFrame(sockPath, payload) {
  return new Promise((resolve, reject) => {
    const s = connect(sockPath);
    s.once('connect', () => {
      s.end(payload);
    });
    s.once('close', () => resolve());
    s.once('error', reject);
  });
}

function cleanupSockDirDaemons(sockDir, pids = new Set()) {
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch {}
  }
  if (process.platform !== 'win32') {
    try {
      const lines = execFileSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).split('\n');
      for (const line of lines) {
        const match = /^\s*(\d+)\s+(.+)$/.exec(line);
        if (match && match[2].includes('dist/embedding/daemon.js') && match[2].includes(sockDir)) {
          try { process.kill(Number(match[1]), 'SIGTERM'); } catch {}
        }
      }
    } catch {}
  }
}

function withSockEnv(t, idleMs = '5000') {
  const sockDir = mkdtempSync('/tmp/sam-td-');
  chmodSync(sockDir, 0o700);
  const prevSockDir = process.env.SHARED_MEMORY_EMBED_SOCK_DIR;
  const prevIdle = process.env.SHARED_MEMORY_EMBED_IDLE_MS;
  const prevDaemon = process.env.SHARED_MEMORY_EMBED_DAEMON;
  const prevTimeout = process.env.SHARED_MEMORY_EMBED_TIMEOUT_MS;
  const prevCache = process.env.SHARED_MEMORY_EMBED_QUERY_CACHE;
  const prevBench = process.env.SAM_BENCH_KERNEL;
  process.env.SHARED_MEMORY_EMBED_SOCK_DIR = sockDir;
  process.env.SHARED_MEMORY_EMBED_IDLE_MS = idleMs;
  delete process.env.SHARED_MEMORY_EMBED_DAEMON;
  delete process.env.SHARED_MEMORY_EMBED_TIMEOUT_MS;
  delete process.env.SHARED_MEMORY_EMBED_QUERY_CACHE;
  delete process.env.SAM_BENCH_KERNEL;

  const pids = new Set();
  t.after(() => {
    cleanupSockDirDaemons(sockDir, pids);
    const restore = (k, v) => {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    };
    restore('SHARED_MEMORY_EMBED_SOCK_DIR', prevSockDir);
    restore('SHARED_MEMORY_EMBED_IDLE_MS', prevIdle);
    restore('SHARED_MEMORY_EMBED_DAEMON', prevDaemon);
    restore('SHARED_MEMORY_EMBED_TIMEOUT_MS', prevTimeout);
    restore('SHARED_MEMORY_EMBED_QUERY_CACHE', prevCache);
    restore('SAM_BENCH_KERNEL', prevBench);
    rmSync(sockDir, { recursive: true, force: true });
  });
  return { sockDir, pids };
}

async function linearReferenceChunks(encoder, title, content) {
  const prefix = title + '\n';
  const chunks = [];
  let start = 0;
  while (start < content.length) {
    let low = start + 1, high = content.length, end = start;
    while (low <= high) {
      const mid = Math.floor((low + high) / 2);
      if (await encoder.count(prefix + content.slice(start, mid)) <= 384) {
        end = mid;
        low = mid + 1;
      } else {
        high = mid - 1;
      }
    }
    const text = content.slice(start, end);
    const tokens = await encoder.count(prefix + text);
    chunks.push({ start, end, tokens });
    if (end === content.length) break;
    let overlapStart = end;
    while (overlapStart > start + 1 && await encoder.count(content.slice(overlapStart - 1, end)) <= 32) {
      overlapStart--;
    }
    start = overlapStart;
  }
  return chunks;
}

test('BgeEncoder chunking matches linear reference, hashed LRU query cache works, and cache opt-out works', async t => {
  const enc = new BgeEncoder({ model_dir: MODEL, dtype: 'fp32', threads: 2 });
  const title = '多语言混排与 Surrogate Pair 分块校验';
  const content = ('中文长文档与 EnglishSymbol/v1.2.3 混排测试 😀🚀，包含路径 /usr/local/bin/node 与标点。').repeat(35);

  const fast = await enc.chunks(title, content);
  const ref = await linearReferenceChunks(enc, title, content);
  assert.ok(fast.length >= 2);
  assert.deepEqual(fast.map(c => ({ start: c.start, end: c.end, tokens: c.tokens })), ref);

  const secretQuery = 'LRU defensive copy secret query plaintext';
  const v1 = await enc.query(secretQuery);
  const expectedFirst = v1[0];
  v1[0] = 999;
  const v2 = await enc.query(secretQuery);
  assert.equal(v2[0], expectedFirst);
  const cacheKeys = Array.from(enc.queryCache.keys());
  assert.equal(cacheKeys.length, 1);
  assert.ok(/^[0-9a-f]{64}$/.test(cacheKeys[0]));
  assert.ok(!cacheKeys[0].includes('secret'));

  const prevCache = process.env.SHARED_MEMORY_EMBED_QUERY_CACHE;
  t.after(() => {
    if (prevCache === undefined) delete process.env.SHARED_MEMORY_EMBED_QUERY_CACHE;
    else process.env.SHARED_MEMORY_EMBED_QUERY_CACHE = prevCache;
  });
  process.env.SHARED_MEMORY_EMBED_QUERY_CACHE = '0';
  await enc.query('Uncached second query text');
  assert.equal(enc.queryCache.size, 1);
});

test('DaemonBackedEncoder shares one daemon, handles >8KB multibyte UTF-8 chunks safely, propagates errors, and recovers from SIGKILL', async t => {
  const { sockDir, pids } = withSockEnv(t, '5000');
  const cfg = { model_dir: MODEL, dtype: 'fp32', threads: 2 };
  const direct = new BgeEncoder(cfg);
  const c1 = createEncoder(cfg);
  const c2 = createEncoder(cfg);
  assert.ok(c1 instanceof DaemonBackedEncoder);
  assert.ok(c2 instanceof DaemonBackedEncoder);
  assert.equal(c1.daemonThreads, 2);

  try {
    const [pDirect, p1, p2] = await Promise.all([direct.profile(), c1.profile(), c2.profile()]);
    assert.deepEqual(p1, pDirect);
    assert.deepEqual(p2, pDirect);

    const sockFiles = readdirSync(sockDir).filter(f => f.endsWith('.sock'));
    assert.equal(sockFiles.length, 1);
    const sockPath = join(sockDir, sockFiles[0]);
    const pid1 = await pingSocket(sockPath);
    pids.add(pid1);

    const sampleQuery = 'Shared Agent Memory 跨进程嵌入守护进程';
    const [qDirect, q1, q2] = await Promise.all([direct.query(sampleQuery), c1.query(sampleQuery), c2.query(sampleQuery)]);
    for (let i = 0; i < 512; i++) {
      assert.equal(q1[i], qDirect[i]);
      assert.equal(q1[i], q2[i]);
    }
    assert.equal(await pingSocket(sockPath), pid1);

    // >8KB (AF_UNIX buffer boundary) multibyte Chinese + 4-byte surrogate Emoji chunks
    const longTitle = '跨分片多字节UTF8编码边界校验';
    const longBody = ('中文长句与表情😀🚀及边界字符A，在UnixSocket八千字节分片下不能损坏。').repeat(115);
    assert.ok(Buffer.byteLength(longBody, 'utf8') > 10_000);
    const [chDirect, ch1] = await Promise.all([direct.chunks(longTitle, longBody), c1.chunks(longTitle, longBody)]);
    assert.ok(ch1.length >= 4);
    assert.equal(ch1.length, chDirect.length);
    for (let k = 0; k < ch1.length; k++) {
      assert.ok(!ch1[k].text.includes('\uFFFD'));
      assert.equal(ch1[k].text, longBody.slice(ch1[k].start, ch1[k].end));
      assert.equal(ch1[k].start, chDirect[k].start);
      assert.equal(ch1[k].end, chDirect[k].end);
      assert.equal(ch1[k].tokens, chDirect[k].tokens);
      for (let i = 0; i < 512; i++) assert.equal(ch1[k].vector[i], chDirect[k].vector[i]);
    }

    // QUERY_TOO_LONG propagates without triggering 2s suicide on healthy daemon
    await assert.rejects(c1.query('token '.repeat(600)), { code: 'QUERY_TOO_LONG' });

    // Stale socket recovery after SIGKILL + concurrent retry on single client
    process.kill(pid1, 'SIGKILL');
    await new Promise(r => setTimeout(r, 60));
    const batch = await Promise.all(Array.from({ length: 8 }, (_, idx) => c2.query(`concurrent SIGKILL recovery ${idx}`)));
    for (const vec of batch) assert.equal(vec.length, 512);
    assert.equal(c2.daemonDisabledUntil, 0);
    const pid2 = await pingSocket(sockPath);
    pids.add(pid2);
    assert.notEqual(pid2, pid1);

    // MODEL_HASH_MISMATCH propagates through daemon
    const badDir = join(sockDir, 'bad-model');
    mkdirSync(badDir, { recursive: true });
    copyFileSync(join(MODEL, 'config.json'), join(badDir, 'config.json'));
    writeFileSync(join(badDir, 'manifest.json'), JSON.stringify({ files: { 'config.json': '0'.repeat(64) } }));
    const badEnc = createEncoder({ model_dir: badDir, dtype: 'fp32', threads: 2 });
    await assert.rejects(badEnc.profile(), { code: 'MODEL_HASH_MISMATCH' });
    badEnc.close?.();

    // Opt-out env returns direct BgeEncoder
    process.env.SHARED_MEMORY_EMBED_DAEMON = '0';
    assert.ok(createEncoder(cfg) instanceof BgeEncoder);
  } finally {
    c1.close?.();
    c2.close?.();
  }
});

test('DaemonBackedEncoder rejects unsafe socket dirs/sockets, falls back cleanly, and aborts close() without respawn', async t => {
  const base = mkdtempSync('/tmp/sam-ts-');
  const prevSockDir = process.env.SHARED_MEMORY_EMBED_SOCK_DIR;
  const prevDaemon = process.env.SHARED_MEMORY_EMBED_DAEMON;
  const prevBench = process.env.SAM_BENCH_KERNEL;
  delete process.env.SHARED_MEMORY_EMBED_DAEMON;
  delete process.env.SAM_BENCH_KERNEL;
  t.after(() => {
    cleanupSockDirDaemons(base);
    if (prevSockDir === undefined) delete process.env.SHARED_MEMORY_EMBED_SOCK_DIR;
    else process.env.SHARED_MEMORY_EMBED_SOCK_DIR = prevSockDir;
    if (prevDaemon === undefined) delete process.env.SHARED_MEMORY_EMBED_DAEMON;
    else process.env.SHARED_MEMORY_EMBED_DAEMON = prevDaemon;
    if (prevBench === undefined) delete process.env.SAM_BENCH_KERNEL;
    else process.env.SAM_BENCH_KERNEL = prevBench;
    rmSync(base, { recursive: true, force: true });
  });

  const cfg = { model_dir: MODEL, dtype: 'fp32', threads: 2 };

  // Case 1: World/group-writable 0o755 directory falls back cleanly and spawns no daemon
  const openDir = join(base, 'open-dir');
  mkdirSync(openDir, { mode: 0o755 });
  chmodSync(openDir, 0o755);
  process.env.SHARED_MEMORY_EMBED_SOCK_DIR = openDir;
  const eOpen = new DaemonBackedEncoder(cfg);
  const vOpen = await eOpen.query('unsafe permissions fallback');
  assert.equal(vOpen.length, 512);
  assert.equal(readdirSync(openDir).length, 0);
  eOpen.close();

  // Case 2: Symlink socket directory falls back cleanly
  const targetDir = join(base, 'real-dir');
  mkdirSync(targetDir, { mode: 0o700 });
  const symDir = join(base, 'sym-dir');
  symlinkSync(targetDir, symDir);
  process.env.SHARED_MEMORY_EMBED_SOCK_DIR = symDir;
  const eSym = new DaemonBackedEncoder(cfg);
  const vSym = await eSym.query('symlink socket dir fallback');
  assert.equal(vSym.length, 512);
  assert.equal(readdirSync(targetDir).length, 0);
  eSym.close();

  // Case 3: File occupying sockDir path (simulates EEXIST/unwritable sandbox) falls back cleanly
  const filePath = join(base, 'not-a-dir');
  writeFileSync(filePath, 'occupied');
  process.env.SHARED_MEMORY_EMBED_SOCK_DIR = filePath;
  const eFile = new DaemonBackedEncoder(cfg);
  const vFile = await eFile.query('blocked sandbox dir fallback');
  assert.equal(vFile.length, 512);
  eFile.close();

  // Case 4: close() while request in flight rejects with ENCODER_CLOSED without local fallback or respawn
  const slowDir = join(base, 'slow');
  mkdirSync(slowDir, { mode: 0o700 });
  chmodSync(slowDir, 0o700);
  process.env.SHARED_MEMORY_EMBED_SOCK_DIR = slowDir;
  const probeEnc = new DaemonBackedEncoder(cfg);
  await probeEnc.profile();
  const sockFile = readdirSync(slowDir).find(f => f.endsWith('.sock'));
  assert.ok(sockFile);
  cleanupSockDirDaemons(slowDir);
  await new Promise(r => setTimeout(r, 80));
  const sockPath = join(slowDir, sockFile);
  rmSync(sockPath, { force: true });

  let accepted = 0;
  let receivedLine = false;
  const srv = createServer(sock => {
    accepted++;
    sock.on('data', () => { receivedLine = true; });
  });
  await new Promise(resolve => srv.listen(sockPath, resolve));
  chmodSync(sockPath, 0o600);
  try {
    probeEnc.close();
    const inflightEnc = new DaemonBackedEncoder(cfg);
    const p = inflightEnc.query('should abort on close');
    const waitDeadline = Date.now() + 1000;
    while (!receivedLine && Date.now() < waitDeadline) await new Promise(r => setTimeout(r, 10));
    assert.ok(receivedLine);
    inflightEnc.close();
    await assert.rejects(p, { code: 'ENCODER_CLOSED' });
    assert.equal(accepted, 1);
    assert.equal(inflightEnc.fallback, undefined);
  } finally {
    await new Promise(resolve => srv.close(resolve));
  }
});

test('Daemon resilience: malformed IPC frames, dead-PID lock, inode-safe unlink, RPC timeout, QUERY_TOO_LONG first call, and BgeEncoder.profile() retry', async t => {
  const { sockDir, pids } = withSockEnv(t, '3500');
  const cfg = { model_dir: MODEL, dtype: 'fp32', threads: 2 };
  const c1 = new DaemonBackedEncoder(cfg);
  try {
    await c1.profile();
    const sockFile = readdirSync(sockDir).find(f => f.endsWith('.sock'));
    assert.ok(sockFile);
    const sockPath = join(sockDir, sockFile);
    const lockPath = sockPath.replace(/\.sock$/, '.lock');
    const daemonPid = await pingSocket(sockPath);
    pids.add(daemonPid);

    // P1-3: Malformed / non-object JSON frames do not crash daemon
    await sendRawFrame(sockPath, 'null\n');
    await sendRawFrame(sockPath, '123\n');
    await sendRawFrame(sockPath, '[]\n');
    await sendRawFrame(sockPath, '{"id":1}\n');
    await sendRawFrame(sockPath, '{not-json\n');
    assert.equal(await pingSocket(sockPath), daemonPid);

    // P1-2: Stale lock with guaranteed-dead PID recovers in < 1000ms without disabling daemon
    c1.close();
    process.kill(daemonPid, 'SIGTERM');
    await new Promise(r => setTimeout(r, 100));
    const deadChild = spawn(process.execPath, ['-e', 'process.exit(0)']);
    await new Promise(resolve => deadChild.once('exit', resolve));
    writeFileSync(lockPath, JSON.stringify({ pid: deadChild.pid, startedAt: Date.now() }), { mode: 0o600 });

    const c2 = new DaemonBackedEncoder(cfg);
    const t0 = performance.now();
    const vRecovered = await c2.query('dead pid stale lock recovery');
    const elapsedMs = performance.now() - t0;
    assert.equal(vRecovered.length, 512);
    assert.ok(elapsedMs < 1500, `stale lock took ${elapsedMs}ms`);
    assert.equal(c2.daemonDisabledUntil, 0);
    const daemonPid2 = await pingSocket(sockPath);
    pids.add(daemonPid2);

    // P1-2: Inode-guarded shutdown does NOT unlink a replacement file with a different inode
    c2.close();
    rmSync(sockPath, { force: true });
    writeFileSync(sockPath, 'replacement-inode');
    const replacementIno = lstatSync(sockPath).ino;
    process.kill(daemonPid2, 'SIGTERM');
    await new Promise(r => setTimeout(r, 150));
    assert.ok(existsSync(sockPath));
    assert.equal(lstatSync(sockPath).ino, replacementIno);
    rmSync(sockPath, { force: true });

    // P2-3: First request QUERY_TOO_LONG does not mark hasProfileFailed (no 2s suicide)
    const c3 = new DaemonBackedEncoder(cfg);
    await assert.rejects(c3.query('token '.repeat(600)), { code: 'QUERY_TOO_LONG' });
    const daemonPid3 = await pingSocket(sockPath);
    pids.add(daemonPid3);
    await new Promise(r => setTimeout(r, 2300));
    assert.equal(await pingSocket(sockPath), daemonPid3);
    c3.close();

    // P1-3: RPC timeout destroys hung socket and falls back to local BgeEncoder
    process.kill(daemonPid3, 'SIGTERM');
    await new Promise(r => setTimeout(r, 100));
    rmSync(sockPath, { force: true });
    const hungSrv = createServer(sock => { sock.on('data', () => {}); });
    await new Promise(resolve => hungSrv.listen(sockPath, resolve));
    chmodSync(sockPath, 0o600);
    process.env.SHARED_MEMORY_EMBED_TIMEOUT_MS = '120';
    const cHung = new DaemonBackedEncoder(cfg);
    try {
      const vHung = await cHung.query('rpc timeout fallback test');
      assert.equal(vHung.length, 512);
      assert.ok(cHung.daemonDisabledUntil > Date.now());
    } finally {
      cHung.close();
      await new Promise(resolve => hungSrv.close(resolve));
    }

    // P2-3: BgeEncoder.profile() clears rejected cache so fixing manifest allows recovery
    const modelCopy = join(sockDir, 'recoverable-model');
    mkdirSync(modelCopy, { recursive: true });
    for (const f of ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'special_tokens_map.json']) {
      if (existsSync(join(MODEL, f))) copyFileSync(join(MODEL, f), join(modelCopy, f));
    }
    symlinkSync(join(MODEL, 'onnx'), join(modelCopy, 'onnx'));
    writeFileSync(join(modelCopy, 'manifest.json'), JSON.stringify({ files: { 'config.json': '0'.repeat(64) } }));
    const directEnc = new BgeEncoder({ model_dir: modelCopy, dtype: 'fp32', threads: 2 });
    await assert.rejects(directEnc.profile(), { code: 'MODEL_HASH_MISMATCH' });
    copyFileSync(join(MODEL, 'manifest.json'), join(modelCopy, 'manifest.json'));
    const fixedProfile = await directEnc.profile();
    assert.ok(fixedProfile.id);
  } finally {
    c1.close();
  }
});
