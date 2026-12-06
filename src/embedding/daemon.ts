import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createServer, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { hash, MemoryError } from '../core/contracts.js';
import { assertSafeSocket, BgeEncoder, ensurePrivateDir } from './bge.js';

function flag(name: string, fallback?: string): string | undefined {
  const idx = process.argv.indexOf('--' + name);
  return idx >= 0 && idx + 1 < process.argv.length ? process.argv[idx + 1] : fallback;
}

const MAX_LINE_CHARS = 512 * 1024;
const MAX_TEXT_CHARS = 65_536;
const MAX_QUEUE_DEPTH = 128;

const socketPath = flag('socket');
const modelDir = flag('model-dir');
const dtype = flag('dtype', 'fp32') as 'fp32' | 'q8';
const threads = Math.max(1, Math.min(8, Number(flag('threads', '2')) || 2));
const idleMs = Math.max(500, Number(flag('idle-ms', process.env.SHARED_MEMORY_EMBED_IDLE_MS ?? '1800000')) || 1800000);

if (!socketPath || !modelDir || (dtype !== 'fp32' && dtype !== 'q8') || Buffer.byteLength(socketPath) >= 100) {
  process.stderr.write('Usage: daemon.js --socket PATH --model-dir DIR --dtype fp32|q8 --threads N [--idle-ms MS]\n');
  process.exit(2);
}

const encoder = new BgeEncoder({ model_dir: modelDir, dtype, threads });
let tail = Promise.resolve();
let queuedRequests = 0;

function enqueue<T>(fn: () => Promise<T>, isAlive: () => boolean): Promise<T> {
  if (queuedRequests >= MAX_QUEUE_DEPTH) {
    return Promise.reject(new MemoryError('BUSY_RETRYABLE', 'Embedding daemon queue full'));
  }
  queuedRequests++;
  const run = async () => {
    try {
      if (!isAlive()) throw new MemoryError('EMBEDDING_UNAVAILABLE', 'Client disconnected');
      return await fn();
    } finally {
      queuedRequests--;
    }
  };
  const next = tail.then(run, run);
  tail = next.then(() => {}, () => {});
  return next;
}

function isModelLoadFailure(err: unknown): boolean {
  if (err instanceof MemoryError) {
    return err.code !== 'QUERY_TOO_LONG' && err.code !== 'CONTENT_TOKEN_BUDGET' && err.code !== 'INVALID_INPUT' && err.code !== 'BUSY_RETRYABLE';
  }
  return true;
}

let activeRequests = 0;
let profileSucceeded = false;
let hasProfileFailed = false;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let ownSocketIno: number | bigint | undefined;
const sockets = new Set<Socket>();
const inFlightQueries = new Map<string, { promise: Promise<{ vector: string }>; waiters: Set<Socket> }>();

function scheduleIdle() {
  if (idleTimer) clearTimeout(idleTimer);
  if (activeRequests > 0) return;
  const delay = !profileSucceeded && hasProfileFailed ? Math.min(idleMs, 2000) : idleMs;
  idleTimer = setTimeout(() => shutdown(0), delay);
  idleTimer.unref();
}

function unlinkOwnSocket() {
  if (ownSocketIno === undefined || !socketPath) return;
  try {
    const st = lstatSync(socketPath);
    if (st.isSocket() && st.ino === ownSocketIno) unlinkSync(socketPath);
  } catch {}
}

let shuttingDown = false;
function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  if (idleTimer) clearTimeout(idleTimer);
  for (const s of sockets) s.destroy();
  // Avoid server.close(), whose libuv pipe teardown unlinks socketPath unconditionally
  // even when another daemon has already rebound a newer inode at that path.
  unlinkOwnSocket();
  process.exit(code);
}

async function dispatch(req: Record<string, any>, socket: Socket) {
  const socketAlive = () => !shuttingDown && !socket.destroyed;
  switch (req.op) {
    case 'ping':
      return { pid: process.pid };
    case 'profile':
      return enqueue(async () => {
        try {
          const res = await encoder.profile();
          profileSucceeded = true;
          return res;
        } catch (err) {
          if (!profileSucceeded && isModelLoadFailure(err)) hasProfileFailed = true;
          throw err;
        }
      }, socketAlive);
    case 'query': {
      if (typeof req.text !== 'string' || req.text.length > MAX_TEXT_CHARS) {
        throw new MemoryError('INVALID_INPUT', 'text must be a bounded string');
      }
      const queryKey = hash(req.text);
      const existing = inFlightQueries.get(queryKey);
      if (existing) {
        existing.waiters.add(socket);
        return existing.promise;
      }
      const waiters = new Set<Socket>([socket]);
      const promise = enqueue(async () => {
        try {
          const vec = await encoder.query(req.text);
          profileSucceeded = true;
          return { vector: Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64') };
        } catch (err) {
          if (!profileSucceeded && isModelLoadFailure(err)) hasProfileFailed = true;
          throw err;
        }
      }, () => {
        const alive = !shuttingDown && [...waiters].some(s => !s.destroyed);
        if (!alive && inFlightQueries.get(queryKey)?.waiters === waiters) inFlightQueries.delete(queryKey);
        return alive;
      });
      const cleanup = promise.finally(() => {
        if (inFlightQueries.get(queryKey)?.promise === cleanup) inFlightQueries.delete(queryKey);
      });
      inFlightQueries.set(queryKey, { promise: cleanup, waiters });
      return cleanup;
    }
    case 'chunks':
      if (typeof req.title !== 'string' || typeof req.content !== 'string' || req.title.length + req.content.length > MAX_TEXT_CHARS) {
        throw new MemoryError('INVALID_INPUT', 'title and content must be bounded strings');
      }
      return enqueue(async () => {
        try {
          const chunks = await encoder.chunks(req.title, req.content);
          profileSucceeded = true;
          return chunks.map(c => ({
            start: c.start,
            end: c.end,
            tokens: c.tokens,
            vector: Buffer.from(c.vector.buffer, c.vector.byteOffset, c.vector.byteLength).toString('base64'),
          }));
        } catch (err) {
          if (!profileSucceeded && isModelLoadFailure(err)) hasProfileFailed = true;
          throw err;
        }
      }, socketAlive);
    default:
      throw new MemoryError('INVALID_INPUT', `Unknown op: ${String(req.op)}`);
  }
}

process.umask(0o077);
try {
  ensurePrivateDir(dirname(socketPath));
  try {
    assertSafeSocket(socketPath);
    unlinkSync(socketPath);
  } catch (err: any) {
    let exists = false;
    try { lstatSync(socketPath); exists = true; } catch {}
    if (exists) throw err;
  }
} catch {
  process.exit(1);
}

const server = createServer(socket => {
  sockets.add(socket);
  const decoder = new StringDecoder('utf8');
  let buf = '';
  socket.on('data', chunk => {
    buf += decoder.write(chunk);
    if (buf.length > MAX_LINE_CHARS) {
      socket.destroy();
      return;
    }
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      let req: any;
      try {
        req = JSON.parse(line);
      } catch {
        socket.destroy();
        return;
      }
      if (!req || typeof req !== 'object' || Array.isArray(req) || typeof req.op !== 'string' ||
        ((typeof req.id !== 'number' || !Number.isSafeInteger(req.id)) && typeof req.id !== 'string')) {
        socket.destroy();
        return;
      }
      const reqId = req.id;
      activeRequests++;
      if (idleTimer) clearTimeout(idleTimer);
      void dispatch(req, socket)
        .then(result => {
          if (!socket.destroyed) socket.write(JSON.stringify({ id: reqId, ok: true, result }) + '\n');
        })
        .catch(err => {
          const code = err instanceof MemoryError ? err.code : 'EMBEDDING_UNAVAILABLE';
          const message = err instanceof Error ? err.message : String(err);
          if (!socket.destroyed) socket.write(JSON.stringify({ id: reqId, ok: false, error: { code, message } }) + '\n');
        })
        .finally(() => {
          activeRequests--;
          scheduleIdle();
        });
    }
  });
  socket.on('close', () => sockets.delete(socket));
  socket.on('error', () => sockets.delete(socket));
});

server.listen(socketPath, () => {
  try {
    chmodSync(socketPath, 0o600);
    ownSocketIno = lstatSync(socketPath).ino;
  } catch {}
  scheduleIdle();
});

server.on('error', () => {
  process.exit(1);
});

process.on('SIGTERM', () => shutdown(0));
process.on('SIGINT', () => shutdown(0));
