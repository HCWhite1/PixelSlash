/**
 * PixelSlash production entry: a bare `node:http` server (no framework overhead)
 * serving the built client with Range support, a /health probe, and the
 * authoritative WebSocket game server on /ws.
 */
import { createReadStream, existsSync, realpathSync, statSync, type Stats } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { basename, dirname, extname, resolve, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PixelSlashServer } from './gameServer.js';

export interface AppServerOptions {
  /** Directory of static client files (default: built `dist/client`). */
  staticDir?: string;
  enableBots?: boolean;
  maxPlayers?: number;
}

export interface AppServer {
  readonly httpServer: Server;
  readonly game: PixelSlashServer;
  readonly staticDir: string;
  listen(port?: number, host?: string): Promise<AddressInfo>;
  close(): Promise<void>;
}

export const MIME_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.ogg': 'audio/ogg',
  '.wav': 'audio/wav',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.txt': 'text/plain; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

const startedAt = Date.now();

function defaultStaticDir(): string {
  if (process.env.PIXELSLASH_STATIC_DIR) return resolve(process.env.PIXELSLASH_STATIC_DIR);
  const here = dirname(fileURLToPath(import.meta.url));
  // Bundled: dist/server/index.js -> dist/client. Source (tsx): server/index.ts -> ../dist/client.
  if (basename(here) === 'server' && basename(dirname(here)) === 'dist') return resolve(here, '../client');
  return resolve(here, '../dist/client');
}

/** Map a URL path to a file inside `root`, or null if it escapes / is malformed. */
export function resolveStaticPath(root: string, urlPath: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (decoded.includes('\0')) return null;
  const rel = decoded.replace(/\\/g, '/');
  const full = resolve(root, '.' + (rel.startsWith('/') ? rel : '/' + rel));
  if (full !== root && !full.startsWith(root.endsWith(sep) ? root : root + sep)) return null;
  return full;
}

export interface ByteRange {
  start: number;
  end: number;
}

/**
 * Parse a single-range `Range` header. Returns:
 *  - a range when satisfiable,
 *  - 'unsatisfiable' when syntactically valid but out of bounds,
 *  - null when absent/invalid/multi-range (serve the full entity).
 */
export function parseRange(header: string | undefined, size: number): ByteRange | 'unsatisfiable' | null {
  if (!header) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!m) return null;
  const [, a, b] = m;
  if (a === '' && b === '') return null;
  let start: number;
  let end: number;
  if (a === '') {
    const suffix = Number(b);
    if (suffix === 0) return 'unsatisfiable';
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(a);
    end = b === '' ? size - 1 : Math.min(Number(b), size - 1);
    if (b !== '' && Number(b) < start) return null;
  }
  if (size === 0 || start >= size || start > end) return 'unsatisfiable';
  return { start, end };
}

function cacheControlFor(urlPath: string, ext: string): string {
  if (ext === '.html') return 'no-cache';
  if (urlPath.startsWith('/assets/')) return 'public, max-age=31536000, immutable';
  return 'public, max-age=3600';
}

function sendText(res: ServerResponse, status: number, body: string, headOnly: boolean): void {
  res.writeHead(status, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(headOnly ? undefined : body);
}

function serveFile(
  req: IncomingMessage,
  res: ServerResponse,
  filePath: string,
  stat: Stats,
  urlPath: string,
  headOnly: boolean
): void {
  const ext = extname(filePath).toLowerCase();
  const size = stat.size;
  const etag = `W/"${size.toString(16)}-${Math.floor(stat.mtimeMs).toString(16)}"`;
  const headers: Record<string, string | number> = {
    'Content-Type': MIME_TYPES[ext] ?? 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Cache-Control': cacheControlFor(urlPath, ext),
    'Last-Modified': stat.mtime.toUTCString(),
    ETag: etag,
    'X-Content-Type-Options': 'nosniff',
  };

  if (req.headers['if-none-match'] === etag && !req.headers.range) {
    res.writeHead(304, headers);
    res.end();
    return;
  }

  // If-Range: only honour the range when the validator still matches.
  let rangeHeader = req.headers.range;
  const ifRange = req.headers['if-range'];
  if (rangeHeader && ifRange && ifRange !== etag && ifRange !== headers['Last-Modified']) rangeHeader = undefined;

  const range = parseRange(rangeHeader, size);
  if (range === 'unsatisfiable') {
    res.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
    res.end();
    return;
  }

  let status = 200;
  let start = 0;
  let end = size - 1;
  if (range) {
    status = 206;
    start = range.start;
    end = range.end;
    headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
  }
  headers['Content-Length'] = size === 0 ? 0 : end - start + 1;
  res.writeHead(status, headers);
  if (headOnly || size === 0) {
    res.end();
    return;
  }
  const stream = createReadStream(filePath, { start, end });
  stream.on('error', () => res.destroy());
  res.on('close', () => stream.destroy());
  stream.pipe(res);
}

function tryStat(p: string): Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

export function createAppServer(options: AppServerOptions = {}): AppServer {
  const staticDir = resolve(options.staticDir ?? defaultStaticDir());
  const httpServer = createServer();
  const game = new PixelSlashServer({
    server: httpServer,
    enableBots: options.enableBots ?? false,
    maxPlayers: options.maxPlayers,
  });

  httpServer.on('request', (req: IncomingMessage, res: ServerResponse) => {
    const method = req.method ?? 'GET';
    const headOnly = method === 'HEAD';
    let urlPath: string;
    try {
      urlPath = new URL(req.url ?? '/', 'http://localhost').pathname;
    } catch {
      sendText(res, 400, 'Bad Request', headOnly);
      return;
    }

    if (urlPath === '/health') {
      const s = game.getStats();
      const body = JSON.stringify({
        ok: true,
        players: s.players,
        bots: s.bots,
        tickMs: s.tickMs,
        maxTickMs: s.maxTickMs,
        uptimeS: Math.round((Date.now() - startedAt) / 1000),
      });
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': Buffer.byteLength(body),
        'Cache-Control': 'no-store',
      });
      res.end(headOnly ? undefined : body);
      return;
    }

    if (method !== 'GET' && method !== 'HEAD') {
      res.setHeader('Allow', 'GET, HEAD');
      sendText(res, 405, 'Method Not Allowed', headOnly);
      return;
    }

    const filePath = resolveStaticPath(staticDir, urlPath === '/' ? '/index.html' : urlPath);
    if (!filePath) {
      sendText(res, 400, 'Bad Request', headOnly);
      return;
    }
    let stat = tryStat(filePath);
    let servedPath = filePath;
    let servedUrl = urlPath;
    if (stat?.isDirectory()) {
      servedPath = resolve(filePath, 'index.html');
      stat = tryStat(servedPath);
    }
    if (!stat || !stat.isFile()) {
      // SPA fallback for extension-less routes; real 404 for missing assets.
      if (extname(urlPath) === '') {
        servedPath = resolve(staticDir, 'index.html');
        servedUrl = '/index.html';
        stat = tryStat(servedPath);
      }
      if (!stat || !stat.isFile()) {
        sendText(res, 404, 'Not Found', headOnly);
        return;
      }
    }
    serveFile(req, res, servedPath, stat, servedUrl, headOnly);
  });

  httpServer.on('clientError', (_err, socket) => {
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    else socket.destroy();
  });

  let closed = false;
  return {
    httpServer,
    game,
    staticDir,
    listen(port = 3000, host = '0.0.0.0'): Promise<AddressInfo> {
      return new Promise((resolveListen, reject) => {
        const onError = (err: Error) => reject(err);
        httpServer.once('error', onError);
        httpServer.listen(port, host, () => {
          httpServer.off('error', onError);
          resolveListen(httpServer.address() as AddressInfo);
        });
      });
    },
    async close(): Promise<void> {
      if (closed) return;
      closed = true;
      await game.close();
      await new Promise<void>((resolveClose) => {
        httpServer.close(() => resolveClose());
        httpServer.closeAllConnections?.();
      });
    },
  };
}

/** True when this module is the process entry (node dist/server/index.js or tsx server/index.ts). */
export function isMainModule(moduleUrl: string = import.meta.url, argv1: string | undefined = process.argv[1]): boolean {
  if (!argv1) return false;
  try {
    const entry = realpathSync(resolve(argv1));
    const self = realpathSync(fileURLToPath(moduleUrl));
    if (entry === self) return true;
    // `node dist/server/index` (extension omitted)
    if (!extname(entry) && existsSync(entry + '.js') && realpathSync(entry + '.js') === self) return true;
    return false;
  } catch {
    try {
      return pathToFileURL(resolve(argv1)).href === moduleUrl;
    } catch {
      return false;
    }
  }
}

if (isMainModule()) {
  const port = Number(process.env.PORT) || 3000;
  const app = createAppServer();
  app
    .listen(port, '0.0.0.0')
    .then((addr) => {
      console.log(
        `[pixelslash] listening on http://${addr.address}:${addr.port} (static: ${app.staticDir}${
          existsSync(app.staticDir) ? '' : ' — missing, run `npm run build:client`'
        })`
      );
    })
    .catch((err: unknown) => {
      console.error('[pixelslash] failed to start', err);
      process.exit(1);
    });

  const shutdown = (signal: string) => {
    console.log(`[pixelslash] ${signal} received, shutting down`);
    const force = setTimeout(() => process.exit(0), 3000);
    force.unref();
    app.close().then(
      () => process.exit(0),
      () => process.exit(1)
    );
  };
  process.on('SIGTERM', () => shutdown('SIGTERM'));
  process.on('SIGINT', () => shutdown('SIGINT'));
}
