/* こえメモ TinyASR - service worker
 * アプリ本体（HTML/JS/WASM/小さな補助モデル）をインストール時にキャッシュし、
 * 日本語モデル（models/ja.tzf.gz, 約37MB）はページ側でダウンロード完了後に
 * MODEL_CACHE へ保存する。どちらも cache-first でオフラインでも動く。
 */
const VERSION = 'v2';
const SHELL_CACHE = 'koe-memo-shell-' + VERSION;
const MODEL_CACHE = 'koe-memo-models-v1';

const SHELL = [
  './',
  './index.html',
  './app.js',
  './worker.js',
  './manifest.webmanifest',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './icons/icon-maskable-512.png',
  './icons/apple-touch-icon.png',
  './wasm/tinyasr.wasm',
  './wasm/tinyasr-relaxed.wasm',
  './models/silero_vad.onnx.gz',
  './models/tinypar.tpar.gz',
  './LICENSE',
  './NOTICE',
];

self.addEventListener('install', ev => {
  ev.waitUntil((async () => {
    const cache = await caches.open(SHELL_CACHE);
    // ブラウザの HTTP キャッシュに古いファイルが残っていても、サーバーから取り直して新しい版を入れる
    await Promise.all(SHELL.map(async url => {
      const res = await fetch(url, { cache: 'reload' });
      if (!res.ok) throw new Error(`${url}: ${res.status}`);
      await cache.put(url, res);
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', ev => {
  ev.waitUntil((async () => {
    const keys = await caches.keys();
    await Promise.all(keys
      .filter(k => k.startsWith('koe-memo-shell-') && k !== SHELL_CACHE)
      .map(k => caches.delete(k)));
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', ev => {
  const req = ev.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;

  // 日本語モデル: ページ側が進捗を出してダウンロードし、完了後に MODEL_CACHE へ入れる。
  // ここでは保存済みならそれを返すだけ（二重保存しない）。
  if (url.pathname.endsWith('/models/ja.tzf.gz')) {
    ev.respondWith((async () => {
      const cache = await caches.open(MODEL_CACHE);
      const hit = await cache.match(url.href);
      if (hit) return hit;
      return fetch(req);
    })());
    return;
  }

  ev.respondWith((async () => {
    const cache = await caches.open(SHELL_CACHE);
    const hit = await cache.match(req, { ignoreSearch: true });
    if (hit) return hit;
    try {
      return await fetch(req);
    } catch (err) {
      if (req.mode === 'navigate') {
        const fallback = await cache.match('./index.html');
        if (fallback) return fallback;
      }
      throw err;
    }
  })());
});
