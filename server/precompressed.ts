/**
 * Sends the compressed copy (.br / .gz, written by scripts/precompress.mjs at build) of a static file to browsers that
 * accept it. Put it right before express.static on the same folder: a file without a copy goes on to it unchanged.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { NextFunction, Request, Response } from 'express';

const TYPES: Record<string, string> = {
  '.js': 'application/javascript; charset=UTF-8',
  '.mjs': 'application/javascript; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.svg': 'image/svg+xml',
  '.json': 'application/json; charset=UTF-8',
  '.wasm': 'application/wasm',
};
const COPIES = [
  ['br', '.br'],
  ['gzip', '.gz'],
] as const;

export function precompressed(dir: string, cacheControl: (urlPath: string) => string) {
  const root = path.resolve(dir);
  return (req: Request, res: Response, next: NextFunction) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return next();
    let file: string;
    try {
      file = path.resolve(root, `.${decodeURIComponent(req.path)}`);
    } catch {
      return next();
    }
    const type = TYPES[path.extname(file)];
    if (!type || !file.startsWith(root + path.sep)) return next();
    // shared caches must keep the compressed and the plain answer apart, so the plain one says it too
    res.vary('Accept-Encoding');
    const copy = COPIES.find(([encoding, ext]) => req.acceptsEncodings(encoding) && fs.existsSync(file + ext));
    if (!copy) return next();
    res.sendFile(
      file + copy[1],
      { cacheControl: false, lastModified: false, headers: { 'Content-Type': type, 'Content-Encoding': copy[0], 'Cache-Control': cacheControl(req.path) } },
      (err) => {
        if (err && !res.headersSent) next(err);
      },
    );
  };
}
