/* こえメモ TinyASR - recognition worker
 * TinyASR (WebAssembly, single thread) を動かすワーカー。
 * 本家 https://github.com/dkaraush/tinyasr の web/index.html（Apache License 2.0）の
 * worker 部分を単一スレッド用に整理し、ページから使うメッセージを追加したもの。
 * 音声は 16 kHz mono float32 のチャンクとして受け取る。
 */
'use strict';

let x = null;               // wasm exports
let MEM = null;             // WebAssembly.Memory
let vad = null;             // Uint8Array (silero_vad.onnx)
let para = null;            // Uint8Array (tinypar.tpar) or null
const models = {};          // file -> tinyasr_models pointer

// 本家デモと同じ greedy（beam=1）。beam=4 は wasm で約20%遅いうえ、
// 長い連続発話で文が抜けるという既知の不具合（#91）があるため使わない。
const BEAM = 1;

let M = 0;                  // current models pointer (live session / file)
let S = 0;                  // tinyasr_session pointer (live recognition)
let F = 0;                  // tinyasr_file pointer (whole-file pass)
let processedSamples = 0;   // live session に渡したサンプル数 (16 kHz)
let fileTotalSec = 0;
let sessionStalled = false;

function mem() { return new Uint8Array(MEM.buffer); }
function str(p) {
  if (!p) return null;
  const m = mem();
  let e = p;
  while (m[e]) e++;
  return new TextDecoder().decode(m.slice(p, e));
}
function put(b) { const p = x.tinyasr_alloc(b.length); mem().set(b, p); return [p, b.length]; }
function cstr(s) { return put(new TextEncoder().encode(s + '\0')); }
function free([p, n]) { x.tinyasr_dealloc(p, n); }
function withPcm(a, f) {
  const p = x.tinyasr_alloc(a.length * 4);
  new Float32Array(MEM.buffer, p, a.length).set(a);
  try { return f(p); } finally { x.tinyasr_dealloc(p, a.length * 4); }
}

function instantiate(wasm) {
  const now = () => performance.now() / 1000;
  const ex = new WebAssembly.Instance(new WebAssembly.Module(wasm), { env: { now } }).exports;
  MEM = ex.memory;
  return ex;
}

function loadModel(file, buf) {
  if (models[file]) return;
  const a = put(new Uint8Array(buf));
  const v = put(vad);
  const err = x.tinyasr_alloc(256);
  mem()[err] = 0;
  const m = x.tinyasr_load(a[0], a[1], v[0], v[1], err, 256);
  free(a); free(v);
  const e = str(err);
  x.tinyasr_dealloc(err, 256);
  if (!m) throw new Error(e || ('モデルを読み込めませんでした: ' + file));
  if (para) {
    const pb = put(para), pe = x.tinyasr_alloc(256);
    mem()[pe] = 0;
    const ok = x.tinyasr_set_para(m, pb[0], pb[1], pe, 256);
    free(pb);
    const peMsg = str(pe);
    x.tinyasr_dealloc(pe, 256);
    if (!ok) console.warn('tinypar not applied: ' + (peMsg || 'unknown'));
  }
  models[file] = m;
}

function create(make, lang) {
  const l = cstr(lang || '');
  const err = x.tinyasr_alloc(512);
  mem()[err] = 0;
  const p = make(l[0], err, 512);
  const e = str(err);
  free(l);
  x.tinyasr_dealloc(err, 512);
  if (!p) throw new Error(e || '文字起こしを開始できませんでした');
  return p;
}

function stopSession() {
  if (!S) return;
  try {
    const ev = JSON.parse(str(x.tinyasr_session_finish(S)) || '[]');
    postMessage({ type: 'events', ev });
  } finally {
    x.tinyasr_session_free(S);
    S = 0;
  }
}

function drainFile() {
  if (!F) return;
  for (let r; (r = x.tinyasr_file_next(F));) {
    postMessage({ type: 'events', ev: [{ type: 'commit', words: JSON.parse(str(r)) }] });
  }
}

onmessage = ev => {
  const m = ev.data;
  try {
    if (m.type === 'init') {
      vad = new Uint8Array(m.vad);
      para = m.para ? new Uint8Array(m.para) : null;
      x = instantiate(m.wasm);
      postMessage({ type: 'ready' });
    } else if (m.type === 'model') {
      const t = performance.now();
      loadModel(m.file, m.buf);
      postMessage({ type: 'loaded', file: m.file, ms: Math.round(performance.now() - t) });
    } else if (m.type === 'start') {
      if (S) { x.tinyasr_session_free(S); S = 0; }
      M = models[m.file];
      S = create((l, err, n) => x.tinyasr_session_new(M, l, x.tinyasr_clock(), BEAM, 0, err, n), m.lang);
      processedSamples = 0;
      sessionStalled = false;
      postMessage({ type: 'started' });
    } else if (m.type === 'audio') {
      if (!S) { postMessage({ type: 'audioack', sec: processedSamples / 16000, ms: 0, skipped: true }); return; }
      if (sessionStalled) {
        postMessage({ type: 'audioack', sec: processedSamples / 16000, ms: 0, skipped: true });
        return;
      }
      const t0 = performance.now();
      const len = m.x.length;
      const evs = JSON.parse(str(withPcm(m.x, p => x.tinyasr_session_push(S, p, len))) || '[]');
      processedSamples += len;
      const ms = Math.round(performance.now() - t0);
      if (evs.length) postMessage({ type: 'events', ev: evs });
      // 1回の push が 1.5 秒を超えたらこのセッションは追いつけないとみなし、
      // 以降の音声はセッションに渡さない（ページ側で残りを一括文字起こしする）
      if (ms > 1500) sessionStalled = true;
      postMessage({ type: 'audioack', sec: processedSamples / 16000, ms, skipped: sessionStalled });
    } else if (m.type === 'stop') {
      stopSession();
      postMessage({ type: 'stopped' });
    } else if (m.type === 'filestart') {
      if (S) { x.tinyasr_session_free(S); S = 0; }
      if (F) { x.tinyasr_file_free(F); F = 0; }
      M = models[m.file];
      fileTotalSec = m.totalSec || 0;
      F = create((l, err, n) => x.tinyasr_file_new(M, l, BEAM, err, n), m.lang);
      postMessage({ type: 'filestarted' });
    } else if (m.type === 'filechunk') {
      if (!F) { postMessage({ type: 'fileack', pos: 0 }); return; }
      const t0 = performance.now();
      const len = m.x.length;
      withPcm(m.x, p => x.tinyasr_file_push(F, p, len));
      drainFile();
      const pos = x.tinyasr_file_position(F);
      postMessage({ type: 'fileack', pos, ms: Math.round(performance.now() - t0) });
    } else if (m.type === 'fileend') {
      if (!F) { postMessage({ type: 'filedone', rtf: 0, lang: '' }); return; }
      const t0 = performance.now();
      x.tinyasr_file_finish(F);
      drainFile();
      const lang = str(x.tinyasr_file_lang(F)) || '';
      x.tinyasr_file_free(F);
      F = 0;
      const sec = performance.now() - t0;
      postMessage({ type: 'filedone', rtf: fileTotalSec > 0 ? (sec / 1000) / fileTotalSec : 0, lang });
    }
  } catch (err) {
    postMessage({ type: 'error', text: String((err && err.stack) || err) });
  }
};
