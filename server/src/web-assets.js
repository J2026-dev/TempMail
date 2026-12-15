import fs from 'node:fs';
import path from 'node:path';
import express from 'express';

const HASHED_ASSET = /-[A-Za-z0-9_-]{8,}\.[A-Za-z0-9]+$/;

export function registerWebAssets(app, webRoot, { isProduction = false } = {}) {
  const root = path.resolve(webRoot);
  const indexFile = path.join(root, 'index.html');
  if (!fs.existsSync(indexFile)) {
    app.get('/', (req, res) => res.status(503).json({ ok: false, error: { code: 'web_not_built', message: '前端尚未构建，请运行 npm run build' } }));
    return;
  }

  app.use(express.static(root, {
    index: false, redirect: false, cacheControl: false,
    setHeaders(res, filename) {
      const relative = path.relative(root, filename).split(path.sep).join('/');
      // Vite changes the filename when content changes. HTML must revalidate
      // so upgrades and rollbacks immediately reference the right assets.
      const immutable = isProduction && relative.startsWith('assets/') && HASHED_ASSET.test(path.basename(filename));
      res.setHeader('Cache-Control', immutable ? 'public, max-age=31536000, immutable' : 'no-cache');
    }
  }));
  app.get('*', (req, res, next) => {
    let pathname;
    try { pathname = decodeURIComponent(req.path); }
    catch { return res.status(400).type('text/plain').send('Bad request'); }
    if (pathname === '/assets' || pathname.startsWith('/assets/') || path.posix.extname(pathname)
        || pathname.split('/').some(segment => segment.startsWith('.')) || !req.accepts('html')) {
      return res.status(404).type('text/plain').send('Not found');
    }
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(indexFile, { cacheControl: false }, error => { if (error) next(error); });
  });
}
