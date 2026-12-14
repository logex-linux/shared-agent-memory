import { createReadStream, existsSync, lstatSync, mkdirSync, realpathSync, statSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { open, readFile, rename, stat, unlink } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { hash, MemoryError, type Chunk, type Config, type Encoder } from '../core/contracts.js';

export const QUERY_PREFIX = '为这个句子生成表示以用于检索相关文章：';

const QUERY_CACHE_MAX = 1024;
const CLIENT_QUERY_CACHE_MAX = 256;
const CHUNK_CACHE_MAX = 512;
const MAX_LINE_CHARS = 4 * 1024 * 1024;
const STALE_LOCK_MS = 4000;
const DAEMON_COOLDOWN_MS = 30_000;
const PROTOCOL_VERSION = 'sam-embed-v2';

const queryCacheEnabled = () => process.env.SHARED_MEMORY_EMBED_QUERY_CACHE !== '0';

const SELF_PATH = fileURLToPath(import.meta.url);
const DAEMON_SCRIPT = fileURLToPath(new URL('./daemon.js', import.meta.url));
const MODULE_CODE_STAMP = [SELF_PATH, DAEMON_SCRIPT].map(p => {
  try {
    const rp = realpathSync(p);
    const s = statSync(rp);
    return `${rp}:${s.size}:${Math.trunc(s.mtimeMs)}`;
  } catch {
    return '0';
  }
}).join('|');

function decodeVector(b64: unknown): Float32Array {
  if (typeof b64 !== 'string') throw new TransportError('Corrupt embedding vector payload');
  const buf = Buffer.from(b64, 'base64');
  if (buf.byteLength !== 2048) throw new TransportError(`Corrupt embedding vector length: ${buf.byteLength}`);
  const vec = new Float32Array(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  let normSq = 0;
  for (let i = 0; i < vec.length; i++) {
    const v = vec[i];
    if (!Number.isFinite(v)) throw new TransportError('Non-finite embedding vector component');
    normSq += v * v;
  }
  if (Math.abs(Math.sqrt(normSq) - 1) > 1e-3) throw new TransportError('Corrupt embedding vector norm');
  return vec;
}

function lruGet(cache: Map<string, Float32Array>, key: string): Float32Array | undefined {
  const cached = cache.get(key);
  if (!cached) return undefined;
  cache.delete(key);
  cache.set(key, cached);
  return new Float32Array(cached);
}

function lruSet(cache: Map<string, Float32Array>, key: string, value: Float32Array, limit: number) {
  if (cache.has(key)) cache.delete(key);
  else if (cache.size >= limit) cache.delete(cache.keys().next().value!);
  cache.set(key, new Float32Array(value));
}

export class BgeEncoder implements Encoder {
  private ready?: Promise<any>;
  private profileReady?: Promise<{ id: string; manifest: unknown }>;
  private queryCache = new Map<string, Float32Array>();
  private chunkCache = new Map<string, Float32Array>();

  constructor(private config: Pick<Config, 'model_dir' | 'dtype' | 'threads'>) {}

  profile() {
    if (!this.profileReady) {
      this.profileReady = (async () => {
        const manifest = JSON.parse(await readFile(join(this.config.model_dir, 'manifest.json'), 'utf8'));
        const entries = Object.entries(manifest.files as Record<string, string>);
        for (const [name] of entries) {
          if (!/^(config\.json|tokenizer\.json|tokenizer_config\.json|special_tokens_map\.json|onnx\/model(_quantized)?\.onnx)$/.test(name)) {
            throw new MemoryError('MODEL_MANIFEST_INVALID');
          }
        }
        await Promise.all(entries.map(async ([name, expected]) => {
          const digest = createHash('sha256');
          for await (const chunk of createReadStream(join(this.config.model_dir, name))) digest.update(chunk);
          if (digest.digest('hex') !== expected) throw new MemoryError('MODEL_HASH_MISMATCH', name);
        }));
        const required = ['config.json', 'tokenizer.json', 'tokenizer_config.json', 'onnx/' + (this.config.dtype === 'fp32' ? 'model.onnx' : 'model_quantized.onnx')];
        if (required.some(x => !manifest.files[x])) throw new MemoryError('MODEL_MANIFEST_INVALID');
        const protocol = { ...manifest, dtype: this.config.dtype, pooling: 'cls', normalize: true, dimensions: 512, prefix: QUERY_PREFIX, chunking: 'char-offset-token-budget-v1:384:32' };
        return { id: hash(protocol), manifest: protocol };
      })();
      this.profileReady.catch(() => {
        this.profileReady = undefined;
      });
    }
    return this.profileReady;
  }

  private async load() {
    if (!this.ready) {
      this.ready = (async () => {
        await this.profile();
        const { env, pipeline } = await import('@huggingface/transformers');
        env.allowRemoteModels = false;
        env.allowLocalModels = true;
        env.useBrowserCache = false;
        return pipeline('feature-extraction', this.config.model_dir, {
          dtype: this.config.dtype,
          device: 'cpu',
          local_files_only: true,
          session_options: { intraOpNumThreads: this.config.threads, interOpNumThreads: 1 },
        });
      })();
      this.ready.catch(() => {
        this.ready = undefined;
        this.profileReady = undefined;
      });
    }
    return this.ready;
  }

  private async count(text: string) {
    const extractor = await this.load();
    return (await extractor.tokenizer(text, { truncation: false })).input_ids.data.length;
  }

  async encode(text: string, tokenCount?: number): Promise<Float32Array> {
    const extractor = await this.load();
    const tokens = tokenCount ?? await this.count(text);
    if (tokens > 512) throw new MemoryError('QUERY_TOO_LONG', 'Encoded input exceeds 512 tokens');
    const output = await extractor(text, { pooling: 'cls', normalize: true, truncation: false });
    const vector = Float32Array.from(output.data as Iterable<number>);
    let normSq = 0;
    for (let i = 0; i < vector.length; i++) normSq += vector[i] * vector[i];
    const norm = Math.sqrt(normSq);
    if (vector.length !== 512 || !Number.isFinite(norm) || Math.abs(norm - 1) > 1e-4) throw new MemoryError('EMBEDDING_INVALID');
    return vector;
  }

  async query(text: string): Promise<Float32Array> {
    const useCache = queryCacheEnabled();
    const cacheKey = useCache ? hash(text) : '';
    if (useCache) {
      const cached = lruGet(this.queryCache, cacheKey);
      if (cached) return cached;
    }
    const vector = await this.encode(QUERY_PREFIX + text);
    if (useCache) lruSet(this.queryCache, cacheKey, vector, QUERY_CACHE_MAX);
    return vector;
  }

  async chunks(title: string, content: string) {
    const prefix = title + '\n';
    const chunks: Chunk[] = [];
    let start = 0;
    while (start < content.length) {
      const tailText = content.slice(start);
      const tailTokens = await this.count(prefix + tailText);
      let end = content.length;
      let tokens = tailTokens;
      if (tailTokens > 380) {
        let low = start + 1, high = content.length;
        end = start;
        tokens = 0;
        while (low <= high) {
          const mid = Math.floor((low + high) / 2);
          const n = await this.count(prefix + content.slice(start, mid));
          if (n <= 384) {
            end = mid;
            tokens = n;
            low = mid + 1;
          } else {
            high = mid - 1;
          }
        }
        if (end === start) throw new MemoryError('CONTENT_TOKEN_BUDGET');
      }
      const text = end === content.length ? tailText : content.slice(start, end);
      const cacheChunk = queryCacheEnabled();
      const chunkKey = cacheChunk ? hash(prefix + text) : '';
      let vector: Float32Array | undefined;
      if (cacheChunk) {
        const cached = lruGet(this.chunkCache, chunkKey);
        if (cached) vector = cached;
      }
      if (!vector) {
        vector = await this.encode(prefix + text, tokens);
        if (cacheChunk) lruSet(this.chunkCache, chunkKey, vector, CHUNK_CACHE_MAX);
      }
      chunks.push({ text, start, end, tokens, vector });
      if (end === content.length) break;
      let overlapStart = end;
      while (overlapStart > start + 1 && await this.count(content.slice(overlapStart - 1, end)) <= 32) {
        overlapStart--;
      }
      start = overlapStart;
    }
    return chunks;
  }
}

export class TransportError extends Error {
  constructor(message: string, readonly conn?: DaemonConnection) {
    super(message);
  }
}

interface PendingRequest {
  resolve: (val: any) => void;
  reject: (err: any) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DaemonConnection {
  sock: Socket;
  pending: Map<number, PendingRequest>;
  decoder: StringDecoder;
  readBuf: string;
  dropped: boolean;
}

export function ensurePrivateDir(dir: string) {
  try {
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    try {
      const pre = lstatSync(dir);
      if (!pre.isDirectory() || (uid !== undefined && pre.uid !== uid) || (pre.mode & 0o077) !== 0) {
        throw new TransportError(`Unsafe embedding socket directory: ${dir}`);
      }
      return;
    } catch (err: any) {
      if (err instanceof TransportError) throw err;
      if (err?.code !== 'ENOENT') throw new TransportError(err?.message ?? `Cannot inspect socket directory: ${dir}`);
    }
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const st = lstatSync(dir);
    if (!st.isDirectory() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      throw new TransportError(`Unsafe embedding socket directory: ${dir}`);
    }
  } catch (err: any) {
    if (err instanceof TransportError) throw err;
    throw new TransportError(err?.message ?? `Failed to prepare socket directory: ${dir}`);
  }
}

export function assertSafeSocket(sockPath: string) {
  try {
    const st = lstatSync(sockPath);
    const uid = typeof process.getuid === 'function' ? process.getuid() : undefined;
    if (!st.isSocket() || (uid !== undefined && st.uid !== uid) || (st.mode & 0o077) !== 0) {
      throw new TransportError(`Unsafe embedding socket: ${sockPath}`);
    }
  } catch (err: any) {
    if (err instanceof TransportError) throw err;
    throw new TransportError(err?.message ?? `Socket unavailable: ${sockPath}`);
  }
}

function resolveSocketPaths(modelDir: string, dtype: 'fp32' | 'q8', threads: number) {
  if (!existsSync(DAEMON_SCRIPT)) return null;
  let resolvedModel = modelDir;
  try { resolvedModel = realpathSync(modelDir); } catch {}
  const key = hash({
    protocol: PROTOCOL_VERSION,
    model_dir: resolvedModel,
    dtype,
    threads,
    code: MODULE_CODE_STAMP,
  }).slice(0, 16);
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
  const customBase = process.env.SHARED_MEMORY_EMBED_SOCK_DIR;
  const runtimeBase = process.platform === 'linux' && process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, 'sam-e')
    : undefined;
  const tmpBase = join('/tmp', `sam-e-${uid}`);
  let base = customBase ?? runtimeBase ?? tmpBase;
  let sockPath = join(base, `e-${key}.sock`);
  if (!customBase && runtimeBase && Buffer.byteLength(sockPath) >= 100) {
    base = tmpBase;
    sockPath = join(base, `e-${key}.sock`);
  }
  if (Buffer.byteLength(sockPath) >= 100) {
    throw new TransportError(`Embedding socket path exceeds SUN_LEN: ${sockPath}`);
  }
  return {
    daemonScript: DAEMON_SCRIPT,
    base,
    sockPath,
    lockPath: join(base, `e-${key}.lock`),
  };
}

function tryConnect(sockPath: string, timeoutMs = 400): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const socket = connect(sockPath);
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new TransportError('Socket connect timeout'));
    }, timeoutMs);
    socket.once('connect', () => {
      clearTimeout(timer);
      socket.unref();
      resolve(socket);
    });
    socket.once('error', err => {
      clearTimeout(timer);
      socket.destroy();
      reject(new TransportError(err.message));
    });
  });
}

async function tryConnectSafe(sockPath: string, timeoutMs = 400): Promise<Socket> {
  assertSafeSocket(sockPath);
  return tryConnect(sockPath, timeoutMs);
}

async function isLockStale(lockPath: string): Promise<boolean> {
  try {
    const st = await stat(lockPath);
    if (Date.now() - st.mtimeMs > STALE_LOCK_MS) return true;
    const raw = await readFile(lockPath, 'utf8').catch(() => '');
    if (!raw) return false;
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
        try {
          process.kill(parsed.pid, 0);
        } catch (err: any) {
          if (err?.code === 'ESRCH') return true;
        }
      }
    } catch {}
    return false;
  } catch {
    return false;
  }
}

export class DaemonBackedEncoder implements Encoder {
  private conn?: DaemonConnection;
  private connecting?: Promise<DaemonConnection>;
  private nextId = 1;
  private fallback?: BgeEncoder;
  private daemonDisabledUntil = 0;
  private closed = false;
  private profileCache?: Promise<{ id: string; manifest: unknown }>;
  private queryCache = new Map<string, Float32Array>();
  private daemonThreads: number;

  constructor(private config: Pick<Config, 'model_dir' | 'dtype' | 'threads'>) {
    const envThreads = Number(process.env.SHARED_MEMORY_EMBED_THREADS);
    this.daemonThreads = Number.isInteger(envThreads) && envThreads >= 1 && envThreads <= 8
      ? envThreads
      : config.threads;
  }

  private getFallback() {
    return this.fallback ??= new BgeEncoder(this.config);
  }

  private drop(conn: DaemonConnection, reason?: Error) {
    if (conn.dropped) return;
    conn.dropped = true;
    if (this.conn === conn) this.conn = undefined;
    const err = reason ?? new TransportError('Embedding daemon connection closed', conn);
    for (const [id, waiter] of conn.pending) {
      conn.pending.delete(id);
      clearTimeout(waiter.timer);
      waiter.reject(err);
    }
  }

  private attachSocket(sock: Socket): DaemonConnection {
    const conn: DaemonConnection = {
      sock,
      pending: new Map(),
      decoder: new StringDecoder('utf8'),
      readBuf: '',
      dropped: false,
    };
    this.conn = conn;
    sock.on('data', chunk => {
      if (conn.dropped) return;
      conn.readBuf += conn.decoder.write(chunk);
      if (conn.readBuf.length > MAX_LINE_CHARS) {
        this.drop(conn, new TransportError('Embedding daemon frame too large', conn));
        sock.destroy();
        return;
      }
      let nl: number;
      while ((nl = conn.readBuf.indexOf('\n')) >= 0) {
        const line = conn.readBuf.slice(0, nl).trim();
        conn.readBuf = conn.readBuf.slice(nl + 1);
        if (!line) continue;
        let msg: any;
        try {
          msg = JSON.parse(line);
        } catch {
          this.drop(conn, new TransportError('Malformed daemon JSON frame', conn));
          sock.destroy();
          return;
        }
        if (!msg || typeof msg !== 'object' || Array.isArray(msg) || typeof msg.id !== 'number') {
          this.drop(conn, new TransportError('Invalid daemon response envelope', conn));
          sock.destroy();
          return;
        }
        const waiter = conn.pending.get(msg.id);
        if (!waiter) continue;
        conn.pending.delete(msg.id);
        clearTimeout(waiter.timer);
        if (conn.pending.size === 0) sock.unref();
        if (msg.ok) waiter.resolve(msg.result);
        else waiter.reject(new MemoryError(msg.error?.code ?? 'EMBEDDING_UNAVAILABLE', msg.error?.message ?? 'EMBEDDING_UNAVAILABLE'));
      }
    });
    const onClose = () => this.drop(conn);
    sock.on('close', onClose);
    sock.on('error', onClose);
    return conn;
  }

  private async ensureSocket(): Promise<DaemonConnection> {
    if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
    if (this.conn && !this.conn.dropped && !this.conn.sock.destroyed) return this.conn;
    if (this.connecting) return this.connecting;
    this.connecting = (async () => {
      if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
      const paths = resolveSocketPaths(this.config.model_dir, this.config.dtype, this.daemonThreads);
      if (!paths) throw new TransportError('Daemon script unavailable');
      ensurePrivateDir(paths.base);
      try {
        const sock = await tryConnectSafe(paths.sockPath);
        if (this.closed) {
          sock.destroy();
          throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
        }
        return this.attachSocket(sock);
      } catch (err) {
        if (err instanceof MemoryError) throw err;
      }

      const deadline = Date.now() + 3500;
      while (Date.now() < deadline) {
        if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
        let lockHandle: Awaited<ReturnType<typeof open>> | undefined;
        try {
          lockHandle = await open(paths.lockPath, 'wx', 0o600);
        } catch (err: any) {
          if (err?.code === 'EEXIST') {
            if (await isLockStale(paths.lockPath)) {
              const stale = `${paths.lockPath}.stale.${process.pid}.${Math.random().toString(36).slice(2)}`;
              await rename(paths.lockPath, stale).catch(() => {});
              await unlink(stale).catch(() => {});
            }
            await delay(20);
            if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
            try {
              const sock = await tryConnectSafe(paths.sockPath);
              if (this.closed) {
                sock.destroy();
                throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
              }
              return this.attachSocket(sock);
            } catch (connErr) {
              if (connErr instanceof MemoryError) throw connErr;
              continue;
            }
          }
          throw new TransportError(err?.message ?? 'Failed to acquire daemon lock');
        }

        let lockIno: number | bigint | undefined;
        let child: ReturnType<typeof spawn> | undefined;
        let started = false;
        try {
          await lockHandle.writeFile(JSON.stringify({ pid: process.pid, startedAt: Date.now() }));
          lockIno = (await lockHandle.stat()).ino;
          try {
            const sock = await tryConnectSafe(paths.sockPath);
            if (this.closed) {
              sock.destroy();
              throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
            }
            started = true;
            return this.attachSocket(sock);
          } catch (connErr) {
            if (connErr instanceof MemoryError) throw connErr;
          }

          try {
            assertSafeSocket(paths.sockPath);
            await unlink(paths.sockPath).catch(() => {});
          } catch (sockErr: any) {
            if (lstatExists(paths.sockPath)) throw sockErr;
          }

          if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
          const spawnEnv = { ...process.env };
          delete spawnEnv.NODE_OPTIONS;
          child = spawn(process.execPath, [
            paths.daemonScript,
            '--socket', paths.sockPath,
            '--model-dir', this.config.model_dir,
            '--dtype', this.config.dtype,
            '--threads', String(this.daemonThreads),
          ], { detached: true, stdio: 'ignore', env: spawnEnv, cwd: paths.base });
          let spawnErr: Error | undefined;
          child.on('error', err => { spawnErr = err; });
          child.unref();

          const spawnDeadline = Date.now() + 3000;
          while (Date.now() < spawnDeadline) {
            if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
            if (spawnErr) throw new TransportError(spawnErr.message);
            if (child.exitCode !== null) throw new TransportError(`Daemon exited early with code ${child.exitCode}`);
            try {
              const sock = await tryConnectSafe(paths.sockPath, 250);
              if (this.closed) {
                sock.destroy();
                throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
              }
              started = true;
              return this.attachSocket(sock);
            } catch (connErr) {
              if (connErr instanceof MemoryError) throw connErr;
              await delay(15);
            }
          }
          throw new TransportError('Daemon startup timed out');
        } finally {
          if (!started && child && child.exitCode === null) {
            try { child.kill('SIGTERM'); } catch {}
          }
          await lockHandle.close().catch(() => {});
          if (lockIno !== undefined) {
            try {
              if (lstatSync(paths.lockPath).ino === lockIno) await unlink(paths.lockPath);
            } catch {}
          } else {
            await unlink(paths.lockPath).catch(() => {});
          }
        }
      }
      throw new TransportError('Timed out waiting for embedding daemon');
    })();
    try {
      return await this.connecting;
    } finally {
      this.connecting = undefined;
    }
  }

  private async rpcOnce(op: string, payload: Record<string, unknown>): Promise<any> {
    const conn = await this.ensureSocket();
    if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
    if (conn.dropped || conn.sock.destroyed) throw new TransportError('Embedding daemon connection closed', conn);
    const id = this.nextId++;
    const envTimeout = Number(process.env.SHARED_MEMORY_EMBED_TIMEOUT_MS);
    const timeoutMs = Number.isFinite(envTimeout) && envTimeout >= 50 ? envTimeout : (op === 'chunks' ? 60_000 : 20_000);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (conn.pending.has(id)) {
          conn.pending.delete(id);
          if (conn.pending.size === 0) conn.sock.unref();
          this.drop(conn, new TransportError('Embedding daemon RPC timeout', conn));
          conn.sock.destroy();
          reject(new TransportError('Embedding daemon RPC timeout', conn));
        }
      }, timeoutMs);
      timer.unref();
      conn.pending.set(id, { resolve, reject, timer });
      conn.sock.ref();
      try {
        conn.sock.write(JSON.stringify({ id, op, ...payload }) + '\n', err => {
          if (err && conn.pending.has(id)) {
            conn.pending.delete(id);
            clearTimeout(timer);
            if (conn.pending.size === 0) conn.sock.unref();
            reject(new TransportError(err.message, conn));
          }
        });
      } catch (err: any) {
        if (conn.pending.has(id)) {
          conn.pending.delete(id);
          clearTimeout(timer);
          if (conn.pending.size === 0) conn.sock.unref();
          reject(new TransportError(err?.message ?? 'Socket write failed', conn));
        }
      }
    });
  }

  private async request(op: string, payload: Record<string, unknown>, localFallback: () => Promise<any>): Promise<any> {
    if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
    if (Date.now() < this.daemonDisabledUntil) return localFallback();
    try {
      return await this.rpcOnce(op, payload);
    } catch (err) {
      if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
      if (!(err instanceof TransportError)) throw err;
      if (err.conn && this.conn === err.conn) {
        this.drop(err.conn, err);
        err.conn.sock.destroy();
      } else if (!err.conn && this.conn) {
        const stale = this.conn;
        this.drop(stale, err);
        stale.sock.destroy();
      }
      try {
        return await this.rpcOnce(op, payload);
      } catch (retryErr) {
        if (this.closed) throw new MemoryError('ENCODER_CLOSED', 'Encoder closed');
        if (!(retryErr instanceof TransportError)) throw retryErr;
        this.daemonDisabledUntil = Date.now() + DAEMON_COOLDOWN_MS;
        return localFallback();
      }
    }
  }

  profile() {
    if (!this.profileCache) {
      this.profileCache = this.request('profile', {}, () => this.getFallback().profile());
      this.profileCache.catch(() => { this.profileCache = undefined; });
    }
    return this.profileCache;
  }

  async query(text: string): Promise<Float32Array> {
    const useCache = queryCacheEnabled();
    const cacheKey = useCache ? hash(text) : '';
    if (useCache) {
      const cached = lruGet(this.queryCache, cacheKey);
      if (cached) return cached;
    }
    const res = await this.request('query', { text }, () => this.getFallback().query(text));
    const vector = res instanceof Float32Array ? res : decodeVector(res?.vector);
    if (useCache) lruSet(this.queryCache, cacheKey, vector, CLIENT_QUERY_CACHE_MAX);
    return vector;
  }

  async chunks(title: string, content: string): Promise<Chunk[]> {
    const res = await this.request('chunks', { title, content }, () => this.getFallback().chunks(title, content));
    if (!Array.isArray(res)) throw new TransportError('Corrupt chunks response');
    if (res.length && res[0].vector instanceof Float32Array) return res;
    return res.map((c: any) => {
      if (!c || typeof c !== 'object' || !Number.isInteger(c.start) || !Number.isInteger(c.end) || !Number.isInteger(c.tokens) || c.start < 0 || c.end <= c.start || c.end > content.length || c.tokens <= 0) {
        throw new TransportError('Corrupt chunk span metadata');
      }
      return {
        text: content.slice(c.start, c.end),
        start: c.start,
        end: c.end,
        tokens: c.tokens,
        vector: decodeVector(c.vector),
      };
    });
  }

  close() {
    this.closed = true;
    const conn = this.conn;
    if (conn) {
      this.drop(conn, new MemoryError('ENCODER_CLOSED', 'Encoder closed'));
      conn.sock.destroy();
    }
  }
}

function lstatExists(p: string): boolean {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

export function createEncoder(config: Pick<Config, 'model_dir' | 'dtype' | 'threads'>): Encoder {
  if (
    process.platform === 'win32'
    || process.env.SHARED_MEMORY_EMBED_DAEMON === '0'
    || (Boolean(process.env.SAM_BENCH_KERNEL) && process.env.SHARED_MEMORY_EMBED_DAEMON !== '1')
  ) {
    return new BgeEncoder(config);
  }
  return new DaemonBackedEncoder(config);
}
