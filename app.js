/* こえメモ TinyASR - app.js
 * オフライン日本語音声メモ。録音 → TinyASR (WebAssembly) で端末内文字起こし → 編集・コピー・保存・履歴。
 */
'use strict';
(() => {
  const $ = id => document.getElementById(id);

  const MODEL_FILE = 'ja.tzf';
  const MODEL_URL = new URL('./models/ja.tzf.gz', location.href).href;
  const MODEL_BYTES = 38764152; // models/ja.tzf.gz (gzip) のサイズ
  const MODEL_CACHE = 'koe-memo-models-v1'; // sw.js と同じ名前
  const DB_NAME = 'koe-memo-db';
  const DB_VER = 2;                       // v2: 音声保存用の 'audio' ストアを追加（既存ストアはそのまま）
  const KEEP_AUDIO_KEY = 'koe-memo.keepAudio'; // 録音した音声を保存するか（'0' で OFF、未設定は ON）
  const AUDIO_SAMPLE_RATE = 16000;        // 保存する音声は 16kHz / 16bit / mono PCM
  const CHUNK_FLUSH_SAMPLES = 16000 * 4;  // 4秒ごとに IndexedDB へ区切り保存（中断時のロスを小さく）
  const LIVE_BACKLOG_LIMIT_SEC = 30;      // live がこれ以上遅れたら残りは録音後に一括処理
  const FILE_STEP = 32000;                // 一括処理でワーカーへ渡す単位（2秒）
  const SCRIPTS = { ja: '漢字かな交じり', 'ja-Hira': 'ひらがな', 'ja-Kana': 'カタカナ' };

  // ---------------------------------------------------------------- state
  let appState = 'loading'; // loading | needs-model | downloading | idle | starting | recording | stopping | transcribing
  let worker = null;
  let workerReady = false;
  let modelLoaded = false;
  let modelCached = false;
  let waitReady = null;
  let waitLoaded = null;

  let memos = [];
  let currentMemo = null;
  let saveTimer = null;

  let audioUrl = null;        // 再生用の object URL（メモ切り替え・削除・音声削除で revoke する）
  let audioBlob = null;       // 表示中メモの WAV Blob（再生と WAV 保存に使う）
  let audioLoadSeq = 0;       // 非同期読み込みの競合対策

  let recording = null;       // 録音中の作業データ
  let pendingFinalize = null; // 停止後、ワーカーの 'stopped' を待っているデータ
  let finalizingRec = null;   // 停止後、仕上げの一括文字起こし中の録音（live プレビューを出したままにする）
  let draft = null;           // IndexedDB に残っている中断録音

  let wakeLock = null;
  let wantWake = false;
  let timerInterval = null;

  let live = { paras: [[]], openW: [], tail: [] };
  let eventMode = 'live'; // 'live' | 'file'
  let fileWords = [];
  let fileAck = null;
  let fileDone = null;

  let deferredPrompt = null;
  let toastTimer = null;

  // ---------------------------------------------------------------- utils
  const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  const pad2 = n => String(n).padStart(2, '0');

  function formatDuration(sec) {
    sec = Math.max(0, Math.round(sec || 0));
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return h ? `${h}:${pad2(m)}:${pad2(s)}` : `${pad2(m)}:${pad2(s)}`;
  }
  function formatDateTime(ts) {
    const d = new Date(ts);
    return `${d.getFullYear()}/${pad2(d.getMonth() + 1)}/${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }
  function toast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.hidden = true; }, 2000);
  }

  // ---------------------------------------------------------------- IndexedDB
  let dbPromise = null;
  function openDB() {
    if (dbPromise) return dbPromise;
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, DB_VER);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('memos')) db.createObjectStore('memos', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('chunks')) db.createObjectStore('chunks', { keyPath: ['recId', 'seq'] });
        if (!db.objectStoreNames.contains('drafts')) db.createObjectStore('drafts', { keyPath: 'id' });
        if (!db.objectStoreNames.contains('audio')) db.createObjectStore('audio', { keyPath: 'recId' });
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return dbPromise;
  }
  async function idb(store, mode, fn) {
    const db = await openDB();
    return new Promise((resolve, reject) => {
      const t = db.transaction(store, mode);
      let req;
      try { req = fn(t.objectStore(store)); } catch (e) { reject(e); return; }
      t.oncomplete = () => resolve(req && 'result' in req ? req.result : req);
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('IndexedDB transaction aborted'));
    });
  }
  const dbGet = (store, key) => idb(store, 'readonly', s => s.get(key));
  const dbGetAll = store => idb(store, 'readonly', s => s.getAll());
  const dbPut = (store, value) => idb(store, 'readwrite', s => s.put(value));
  const dbDelete = (store, key) => idb(store, 'readwrite', s => s.delete(key));

  async function deleteDraft(recId) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const t = db.transaction(['drafts', 'chunks'], 'readwrite');
      t.objectStore('drafts').delete(recId);
      t.objectStore('chunks').delete(IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]));
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('abort'));
    });
  }

  // ---------------------------------------------------------------- saved audio (WAV)
  // 録音は 'chunks' に 4 秒ごとの Int16Array（16kHz / 16bit / mono PCM）で保存されている。
  // 「音声も保存する」が ON なら、文字起こし後にそれを 1 本の WAV Blob にして 'audio' ストアへ移し、
  // メモに audioId（= 録音時の recId）を紐付ける。chunks は従来どおり下書きと一緒に消す。
  function keepAudioPref() {
    try { return localStorage.getItem(KEEP_AUDIO_KEY) !== '0'; } catch (_) { return true; }
  }

  function wavHeaderBytes(dataBytes) {
    const buf = new ArrayBuffer(44);
    const v = new DataView(buf);
    const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
    str(0, 'RIFF');
    v.setUint32(4, 36 + dataBytes, true);
    str(8, 'WAVE');
    str(12, 'fmt ');
    v.setUint32(16, 16, true);                          // fmt チャンクサイズ
    v.setUint16(20, 1, true);                           // PCM
    v.setUint16(22, 1, true);                           // mono
    v.setUint32(24, AUDIO_SAMPLE_RATE, true);
    v.setUint32(28, AUDIO_SAMPLE_RATE * 2, true);       // byte rate（16bit mono）
    v.setUint16(32, 2, true);                           // block align
    v.setUint16(34, 16, true);                          // bits per sample
    str(36, 'data');
    v.setUint32(40, dataBytes, true);
    return buf;
  }

  // recId のチャンクを seq 順に 1 つずつ読む（長時間録音でも一括でメモリに載せない）
  function forEachChunk(recId, fn) {
    return openDB().then(db => new Promise((resolve, reject) => {
      const t = db.transaction('chunks', 'readonly');
      const range = IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]);
      const req = t.objectStore('chunks').openCursor(range);
      req.onsuccess = () => {
        const cur = req.result;
        if (!cur) { resolve(); return; }
        try { fn(cur.value); } catch (e) { reject(e); return; }
        cur.continue();
      };
      req.onerror = () => reject(req.error);
    }));
  }

  // チャンクごとに小さい Blob を作ってから 1 本の WAV Blob にまとめる（大きな連続バッファを作らない）
  async function buildWavFromChunks(recId) {
    const parts = [];
    let dataBytes = 0;
    await forEachChunk(recId, rec => {
      const pcm = rec && rec.pcm;
      if (!pcm || !pcm.length) return;
      parts.push(new Blob([new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength)]));
      dataBytes += pcm.byteLength;
    });
    if (!dataBytes) return null;
    return new Blob([wavHeaderBytes(dataBytes), ...parts], { type: 'audio/wav' });
  }

  async function saveAudioForRec(recId, durationSec) {
    const blob = await buildWavFromChunks(recId);
    if (!blob) return null;
    const rec = { recId, blob, bytes: blob.size, durationSec, createdAt: Date.now() };
    await dbPut('audio', rec);
    return rec;
  }

  // 音声レコードが見つからないメモの audioId を外し、どのメモからも参照されない音声レコードを片付ける
  async function reconcileAudio() {
    try {
      const keys = await idb('audio', 'readonly', s => s.getAllKeys());
      const have = new Set(keys);
      const used = new Set();
      let changed = false;
      for (const m of memos) {
        if (!m.audioId) continue;
        if (have.has(m.audioId)) { used.add(m.audioId); continue; }
        delete m.audioId; changed = true;
        try { await dbPut('memos', m); } catch (e) { console.warn(e); }
      }
      for (const k of keys) if (!used.has(k)) { try { await dbDelete('audio', k); } catch (e) { console.warn(e); } }
      if (changed) renderHistory();
    } catch (e) { console.warn('audio reconcile failed', e); }
  }

  async function deleteMemoRecord(m) {
    const db = await openDB();
    await new Promise((resolve, reject) => {
      const t = db.transaction(['memos', 'audio'], 'readwrite');
      t.objectStore('memos').delete(m.id);
      if (m.audioId) t.objectStore('audio').delete(m.audioId);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error);
      t.onabort = () => reject(t.error || new Error('abort'));
    });
  }

  // ---------------------------------------------------------------- text helpers
  function wordsHTML(ws) {
    return ws.map((w, i) => (w.text === '\n' || w.text === '\n\n')
      ? w.text
      : (i && !w.join ? ' ' : '') + esc(w.text)).join('');
  }
  function wordsText(ws) {
    return ws.map((w, i) => (w.text === '\n' || w.text === '\n\n')
      ? w.text
      : (i && !w.join ? ' ' : '') + w.text).join('');
  }
  function paragraphsText(paras) {
    return paras.map(p => wordsText(p)).filter(s => s.length).join('\n\n');
  }

  // ---------------------------------------------------------------- live view (mic)
  function resetLive() {
    live = { paras: [[]], openW: [], tail: [] };
    renderLive();
  }
  function renderLive() {
    const v = $('liveView');
    if (!v || v.hidden) return;
    const frozen = live.paras.map(p => wordsHTML(p)).filter(s => s.length).join('\n\n');
    const hasFrozen = live.paras.some(p => p.length);
    const open = wordsHTML(live.openW);
    const tail = wordsHTML(live.tail);
    if (!frozen && !open && !tail) {
      v.innerHTML = '<span class="placeholder">話しかけてください。聞き取った内容がここに表示されます…</span>';
      return;
    }
    const sepO = (hasFrozen && live.openW.length && !live.openW[0].join) ? ' ' : '';
    const sepT = ((hasFrozen || live.openW.length) && live.tail.length && !live.tail[0].join) ? ' ' : '';
    v.innerHTML = frozen + sepO
      + `<span class="pending">${open}</span>` + sepT
      + `<span class="tail">${tail}</span>`;
  }
  function onEvents(evs) {
    if (!Array.isArray(evs)) return;
    if (eventMode === 'file') {
      for (const e of evs) if (e && e.type === 'commit' && Array.isArray(e.words)) fileWords.push(...e.words);
      return;
    }
    const cur = live.paras[live.paras.length - 1];
    for (const e of evs) {
      if (!e) continue;
      if (e.type === 'commit') { cur.push(...e.words); live.openW = []; live.tail = []; }
      else if (e.type === 'replace') { cur.splice(0, cur.length, ...e.words); live.openW = []; live.tail = []; }
      else if (e.type === 'partial') { live.openW = e.open || []; live.tail = e.tail || []; }
    }
    renderLive();
  }

  // ---------------------------------------------------------------- worker
  function onWorkerMessage(ev) {
    const m = ev.data;
    if (m.type === 'ready') {
      workerReady = true;
      if (waitReady) { waitReady.resolve(); waitReady = null; }
    } else if (m.type === 'loaded') {
      if (waitLoaded) { waitLoaded.resolve(m); waitLoaded = null; }
    } else if (m.type === 'error') {
      onWorkerError(m.text);
    } else if (m.type === 'events') {
      onEvents(m.ev);
    } else if (m.type === 'audioack') {
      onAudioAck(m);
    } else if (m.type === 'stopped') {
      onStopped();
    } else if (m.type === 'fileack') {
      const a = fileAck; fileAck = null;
      if (a) a.resolve(m);
    } else if (m.type === 'filedone') {
      const d = fileDone; fileDone = null;
      if (d) d.resolve(m);
    }
  }

  function onWorkerError(text) {
    console.error('worker error:', text);
    const msg = String(text || 'worker error').split('\n')[0];
    const e = new Error(msg);
    if (waitReady) { waitReady.reject(e); waitReady = null; }
    if (waitLoaded) { waitLoaded.reject(e); waitLoaded = null; }
    if (fileAck) { const a = fileAck; fileAck = null; a.reject(e); }
    if (fileDone) { const d = fileDone; fileDone = null; d.reject(e); }
    if (appState === 'recording' || appState === 'stopping') {
      if (recording) { try { closeMic(recording); } catch (_) { } recording = null; }
      pendingFinalize = null;
      finalizingRec = null;
      wantWake = false; releaseWakeLock(); stopTimer(); setMeterToZero();
      resetLive();
      setState('idle');
      $('recStatus').textContent = '文字起こし中にエラーが発生しました: ' + msg;
    } else if (appState === 'transcribing') {
      $('fileStatus').textContent = 'エラー: ' + msg;
      $('recoverStatus').textContent = 'エラー: ' + msg;
      $('recStatus').textContent = '文字起こし中にエラーが発生しました: ' + msg;
    } else {
      $('recStatus').textContent = 'エラー: ' + msg;
    }
  }

  function onAudioAck(m) {
    const r = recording || pendingFinalize;
    if (!r) return;
    if (typeof m.sec === 'number') r.liveCoveredSec = m.sec;
    if (!r.stalled && m.skipped) {
      r.stalled = true;
      if (appState === 'recording') $('recStatus').textContent = 'この端末では追いつくのが難しいため、録音後にまとめて文字起こしします。録音は続けています。';
    }
    if (!r.stalled && r.samples / 16000 - m.sec > LIVE_BACKLOG_LIMIT_SEC) {
      r.stalled = true;
      r.stopSending = true;
      if (appState === 'recording') $('recStatus').textContent = 'この端末では追いつくのが難しいため、録音後にまとめて文字起こしします。録音は続けています。';
    }
  }

  function onStopped() {
    if (appState !== 'stopping' || !pendingFinalize) return;
    const r = pendingFinalize;
    pendingFinalize = null;
    finalizeRecording(r).catch(err => {
      console.error(err);
      setState('idle');
      $('recStatus').textContent = '保存に失敗しました: ' + (err && err.message ? err.message : err);
    });
  }

  // ---------------------------------------------------------------- audio helpers
  function gunzip(buf) {
    const b = new Uint8Array(buf, 0, Math.min(2, buf.byteLength));
    if (b[0] !== 0x1f || b[1] !== 0x8b) return Promise.resolve(buf);
    return new Response(new Blob([buf]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer();
  }
  async function fetchBytes(url) {
    const r = await fetch(url);
    if (!r.ok) throw new Error(`${url}: ${r.status}`);
    return r.arrayBuffer();
  }
  async function pickWasm() {
    try {
      const b = await fetchBytes('./wasm/tinyasr-relaxed.wasm');
      if (WebAssembly.validate(b)) return b;
    } catch (e) { console.warn('relaxed wasm unavailable', e); }
    return fetchBytes('./wasm/tinyasr.wasm');
  }

  // マイク: 端末のサンプルレートのまま取り、worklet で 16 kHz に線形補間リサンプリングして 40ms(640) ずつ渡す。
  // 本家デモと同じ方式（16k の AudioContext を直接開くと無音になる環境があるため）。
  async function openMic(raw, onChunk) {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: raw ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false } : true,
    });
    const AC = window.AudioContext || window.webkitAudioContext;
    const ctx = new AC();
    const proc = `class P extends AudioWorkletProcessor{constructor(){super();this.r=sampleRate/16000;this.t=0;this.p=0;this.q=0;this.o=[]}
process(i){const c=i[0][0];if(!c)return true;const r=this.r,n=c.length,x=new Float32Array(n);
for(let j=0;j<n;j++){const a=j>0?c[j-1]:this.p,b=c[j],d=j+1<n?c[j+1]:c[j];x[j]=r>=2?(a+b+d)/3:b}
let t=this.t;while(t<n-1){const k=Math.floor(t),f=t-k,a=k<0?this.q:x[k];this.o.push(a+(x[k+1]-a)*f);t+=r}
this.t=t-n;this.p=c[n-1];this.q=x[n-1];
if(this.o.length>=640){const o=Float32Array.from(this.o);this.o=[];this.port.postMessage(o,[o.buffer])}return true}}
registerProcessor("p",P)`;
    const url = URL.createObjectURL(new Blob([proc], { type: 'text/javascript' }));
    await ctx.audioWorklet.addModule(url);
    URL.revokeObjectURL(url);
    const src = ctx.createMediaStreamSource(stream);
    const node = new AudioWorkletNode(ctx, 'p');
    node.port.onmessage = ev => onChunk(ev.data);
    src.connect(node);
    if (ctx.state === 'suspended') await ctx.resume();
    return { stream, ctx, node, src };
  }
  function closeMic(m) {
    if (!m) return;
    try { m.node && m.node.disconnect(); } catch (_) { }
    try { m.src && m.src.disconnect(); } catch (_) { }
    try { m.stream && m.stream.getTracks().forEach(t => t.stop()); } catch (_) { }
    try { m.ctx && m.ctx.close(); } catch (_) { }
  }

  // 録音した 16k PCM を 16 秒ごとに Int16 で IndexedDB へ区切り保存
  class ChunkWriter {
    constructor(recId) {
      this.recId = recId;
      this.seq = 0;
      this.pos = 0;
      this.buf = new Int16Array(CHUNK_FLUSH_SAMPLES);
      this.chain = Promise.resolve();
    }
    add(f32) {
      let i = 0;
      while (i < f32.length) {
        const buf = this.buf, pos = this.pos;
        const n = Math.min(f32.length - i, buf.length - pos);
        for (let k = 0; k < n; k++) {
          let v = f32[i + k];
          v = v < -1 ? -1 : (v > 1 ? 1 : v);
          buf[pos + k] = v < 0 ? v * 0x8000 : v * 0x7fff;
        }
        i += n;
        this.pos = pos + n;
        if (this.pos >= this.buf.length) this.flush();
      }
    }
    flush() {
      if (!this.pos) return this.chain;
      const pcm = this.buf.slice(0, this.pos);
      this.buf = new Int16Array(CHUNK_FLUSH_SAMPLES);
      this.pos = 0;
      const seq = this.seq++;
      const recId = this.recId;
      this.chain = this.chain
        .then(() => dbPut('chunks', { recId, seq, pcm }))
        .catch(e => console.warn('chunk save failed', e));
      return this.chain;
    }
    async close() {
      this.flush();
      await this.chain;
    }
  }

  // ---------------------------------------------------------------- level meter & timer
  let meterBars = [];
  const METER_PATTERN = [0.35, 0.55, 0.75, 0.95, 0.8, 1, 0.85, 0.65, 0.95, 0.75, 1, 0.6, 0.8, 0.55, 0.7, 0.4];
  let meterLevel = 0;
  function buildMeter() {
    const m = $('meter');
    for (let i = 0; i < METER_PATTERN.length; i++) {
      const b = document.createElement('span');
      b.className = 'meter-bar';
      m.append(b);
      meterBars.push(b);
    }
  }
  function drawMeter() {
    for (let i = 0; i < meterBars.length; i++) {
      meterBars[i].style.transform = `scaleY(${Math.max(0.12, Math.min(1, meterLevel * METER_PATTERN[i])).toFixed(3)})`;
    }
  }
  function setMeterLevel(level) {
    meterLevel = Math.max(level, meterLevel * 0.82);
    drawMeter();
  }
  function setMeterToZero() {
    meterLevel = 0;
    drawMeter();
  }
  function computeLevel(x) {
    let s = 0;
    for (let i = 0; i < x.length; i++) s += x[i] * x[i];
    const rms = Math.sqrt(s / x.length);
    const db = 20 * Math.log10(rms + 1e-9); // -∞..0 dBFS
    return Math.min(1, Math.max(0, (db + 55) / 50)); // -55..-5 dBFS → 0..1
  }
  function startTimer() {
    stopTimer();
    timerInterval = setInterval(() => {
      const r = recording;
      if (!r) return;
      $('timer').textContent = formatDuration(r.samples / 16000);
      if (Date.now() - r.lastDraftSave > 5000) {
        r.lastDraftSave = Date.now();
        const d = { id: r.recId, createdAt: r.startedAt, script: r.script, samples: r.samples, updatedAt: Date.now(), status: 'recording' };
        dbPut('drafts', d).then(() => { if (draft && draft.id === r.recId) draft.samples = r.samples; }).catch(() => { });
      }
    }, 200);
  }
  function stopTimer() {
    if (timerInterval) clearInterval(timerInterval);
    timerInterval = null;
  }

  // ---------------------------------------------------------------- wake lock
  async function acquireWakeLock() {
    if (!wantWake || wakeLock || !('wakeLock' in navigator)) return;
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } catch (err) {
      wakeLock = null;
      console.warn('wake lock:', err);
    }
  }
  async function releaseWakeLock() {
    wantWake = false;
    try { if (wakeLock) await wakeLock.release(); } catch (_) { }
    wakeLock = null;
  }
  function onVisibility() {
    if (document.visibilityState === 'visible') {
      if (wantWake) acquireWakeLock();
    } else {
      // 画面が隠れる前に編集中の内容を確定保存
      if (currentMemo) { clearTimeout(saveTimer); saveCurrentMemo(); }
    }
  }

  // ---------------------------------------------------------------- state → UI
  function setState(s) {
    appState = s;
    const btn = $('recBtn');
    btn.disabled = !(s === 'idle' || s === 'recording');
    btn.classList.toggle('on', s === 'recording');
    const labels = {
      loading: '読み込み中…', 'needs-model': 'モデル未準備', downloading: 'ダウンロード中…',
      idle: '● 録音する', starting: '準備中…', recording: '■ 停止', stopping: '保存中…', transcribing: '文字起こし中…',
    };
    $('recLabel').textContent = labels[s] || '…';
    $('setupCard').hidden = !(s === 'needs-model' || s === 'downloading');
    if (s === 'needs-model') { $('dlBox').hidden = true; $('dlBtn').hidden = false; }
    $('dlBtn').disabled = s !== 'needs-model';
    $('script').disabled = s !== 'idle';
    $('keepAudio').disabled = s !== 'idle';
    $('fileInput').disabled = s !== 'idle';
    $('fileLabel').classList.toggle('disabled', s !== 'idle');
    updateResultVisibility();
    updateNetChip();
  }

  function updateResultVisibility() {
    const liveMode = appState === 'recording' || appState === 'stopping' || appState === 'starting'
      || (appState === 'transcribing' && !!finalizingRec);
    const showMemo = !liveMode && !!currentMemo;
    $('resultCard').hidden = !(liveMode || showMemo);
    $('liveView').hidden = !liveMode;
    $('result').hidden = !showMemo;
    $('resultActions').hidden = !showMemo;
    $('memoMeta').hidden = !showMemo;
    $('saveNote').hidden = !showMemo;
    if (liveMode) renderLive();
  }

  function updateNetChip() {
    const chip = $('netChip');
    let label = '起動中…', cls = '';
    if (appState !== 'loading' && appState !== 'downloading' && !navigator.onLine) {
      if (modelLoaded) { label = 'オフライン動作中'; cls = 'ok'; }
      else { label = 'オフライン（通信が必要）'; cls = 'warn'; }
    } else if (modelLoaded) {
      label = 'オフラインOK'; cls = 'ok';
    } else if (appState !== 'loading' && appState !== 'downloading') {
      label = '初回は通信が必要'; cls = 'warn';
    }
    chip.textContent = label;
    chip.className = 'chip ' + cls;
  }

  // ---------------------------------------------------------------- history & editor
  function memoTitle(m) {
    const first = (m.text || '').split('\n').map(s => s.trim()).find(Boolean) || '(無題)';
    return first.length > 34 ? first.slice(0, 34) + '…' : first;
  }
  function metaLine(m) {
    return `${formatDateTime(m.createdAt)}${m.durationSec ? ' ・ ' + formatDuration(m.durationSec) : ''}${(m.source === 'file' || m.source === 'recovery') ? ' ・ ファイル' : ''}`;
  }
  function renderHistory() {
    const ul = $('historyList');
    ul.innerHTML = '';
    $('historyEmpty').hidden = memos.length > 0;
    $('historyCount').textContent = memos.length ? `${memos.length}件` : '';
    for (const m of memos) {
      const li = document.createElement('li');
      li.className = 'history-item' + (currentMemo && currentMemo.id === m.id ? ' current' : '');
      li.dataset.id = m.id;
      const openBtn = document.createElement('button');
      openBtn.type = 'button';
      openBtn.className = 'history-open';
      const title = document.createElement('span');
      title.className = 'history-title';
      title.textContent = memoTitle(m);
      const meta = document.createElement('span');
      meta.className = 'history-meta';
      meta.textContent = metaLine(m);
      if (m.audioId) {
        meta.append(' ・ ');
        const tag = document.createElement('span');
        tag.className = 'audio-tag';
        tag.textContent = '音声あり';
        meta.append(tag);
      }
      openBtn.append(title, meta);
      openBtn.addEventListener('click', () => openFromHistory(m.id));
      const del = document.createElement('button');
      del.type = 'button';
      del.className = 'history-del';
      del.textContent = '削除';
      del.setAttribute('aria-label', 'このメモを削除');
      del.addEventListener('click', () => deleteMemo(m));
      li.append(openBtn, del);
      ul.append(li);
    }
  }
  function openFromHistory(id) {
    const m = memos.find(x => x.id === id);
    if (!m) return;
    if (appState !== 'idle') return;
    openMemo(m);
  }
  function autoGrow(ta) {
    ta.style.height = 'auto';
    const maxH = Math.max(200, Math.round(window.innerHeight * 0.55));
    ta.style.height = Math.min(Math.max(160, ta.scrollHeight + 4), maxH) + 'px';
  }
  function openMemo(memo) {
    currentMemo = memo;
    const ta = $('result');
    ta.value = memo.text;
    $('saveNote').textContent = '保存済み';
    $('memoMeta').textContent = `${formatDateTime(memo.createdAt)} ・ ${formatDuration(memo.durationSec || 0)} ・ ${SCRIPTS[memo.script] || '漢字かな交じり'}${memo.source === 'file' ? ' ・ ファイル' : memo.source === 'recovery' ? ' ・ 復元' : ''}`;
    showAudioForMemo(memo);
    renderHistory();
    updateResultVisibility();
    autoGrow(ta);
    const card = $('resultCard');
    const rect = card.getBoundingClientRect();
    if (rect.top > window.innerHeight - 140) card.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
  function onEditorInput() {
    const ta = $('result');
    autoGrow(ta);
    if (!currentMemo) return;
    $('saveNote').textContent = '保存中…';
    clearTimeout(saveTimer);
    saveTimer = setTimeout(saveCurrentMemo, 500);
  }
  function saveCurrentMemo() {
    if (!currentMemo) return;
    const memo = currentMemo;
    memo.text = $('result').value;
    memo.updatedAt = Date.now();
    dbPut('memos', memo).then(() => {
      if (currentMemo === memo) $('saveNote').textContent = '保存済み';
      const i = memos.findIndex(m => m.id === memo.id);
      if (i >= 0) { memos[i] = memo; renderHistory(); }
    }).catch(err => {
      console.warn('save failed', err);
      if (currentMemo === memo) $('saveNote').textContent = '保存できませんでした';
    });
  }
  async function deleteMemo(m) {
    if (!m) return;
    if (appState !== 'idle') { toast('録音中・文字起こし中は削除できません'); return; }
    if (!confirm(`このメモを削除しますか？\n「${memoTitle(m)}」`)) return;
    try { await deleteMemoRecord(m); } catch (e) { console.warn(e); toast('削除に失敗しました'); return; }
    memos = memos.filter(x => x.id !== m.id);
    if (currentMemo && currentMemo.id === m.id) { clearAudioPlayer(); currentMemo = null; $('result').value = ''; }
    renderHistory();
    updateResultVisibility();
    toast('削除しました');
  }
  async function copyResult() {
    const text = $('result').value;
    if (!text) { toast('コピーする文字がありません'); return; }
    try {
      await navigator.clipboard.writeText(text);
      toast('コピーしました');
    } catch (err) {
      const ta = $('result');
      ta.focus(); ta.select();
      try { document.execCommand('copy'); toast('コピーしました'); }
      catch (e) { toast('コピーできませんでした'); }
    }
  }
  function downloadResult() {
    const text = $('result').value;
    if (!text) { toast('保存する文字がありません'); return; }
    const d = new Date();
    const name = `koe-memo-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}.txt`;
    const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 2000);
    toast('.txt を保存しました');
  }

  // ---------------------------------------------------------------- audio player (memo)
  function clearAudioPlayer() {
    audioLoadSeq++;
    const player = $('audioPlayer');
    if (player) {
      try { player.pause(); } catch (_) { }
      try { player.removeAttribute('src'); } catch (_) { }
    }
    if (audioUrl) { try { URL.revokeObjectURL(audioUrl); } catch (_) { } }
    audioUrl = null;
    audioBlob = null;
    if (player) player.hidden = true;
    $('audioPanel').hidden = true;
    $('noAudioNote').hidden = true;
  }

  async function showAudioForMemo(memo) {
    clearAudioPlayer();
    const seq = audioLoadSeq;
    if (!memo) return;
    if (!memo.audioId) { $('noAudioNote').hidden = false; return; }
    let rec = null;
    try { rec = await dbGet('audio', memo.audioId); } catch (e) { console.warn('audio load failed', e); }
    if (seq !== audioLoadSeq || currentMemo !== memo) return;
    if (!rec || !rec.blob) {
      delete memo.audioId;
      try { await dbPut('memos', memo); } catch (_) { }
      if (seq === audioLoadSeq && currentMemo === memo) $('noAudioNote').hidden = false;
      renderHistory();
      return;
    }
    audioBlob = rec.blob;
    audioUrl = URL.createObjectURL(audioBlob);
    const player = $('audioPlayer');
    player.src = audioUrl;
    player.hidden = false;
    $('audioPanel').hidden = false;
    $('noAudioNote').hidden = true;
  }

  function saveWav() {
    const m = currentMemo;
    if (!m || !audioBlob) { toast('保存できる音声がありません'); return; }
    const d = new Date(m.createdAt);
    const name = `koe-memo-${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}.wav`;
    const url = URL.createObjectURL(audioBlob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    toast('.wav を保存しました');
  }

  async function deleteAudioOnly() {
    const m = currentMemo;
    if (!m || !m.audioId) return;
    if (appState !== 'idle') { toast('録音中・文字起こし中は削除できません'); return; }
    if (!confirm('このメモの音声だけを削除しますか？\n文字起こしは残ります。')) return;
    const audioId = m.audioId;
    try { await dbDelete('audio', audioId); } catch (e) { console.warn(e); toast('削除に失敗しました'); return; }
    delete m.audioId;
    m.updatedAt = Date.now();
    try { await dbPut('memos', m); } catch (e) { console.warn(e); }
    clearAudioPlayer();
    if (currentMemo === m) $('noAudioNote').hidden = false;
    renderHistory();
    toast('音声を削除しました（文字は残っています）');
  }

  // ---------------------------------------------------------------- recording
  async function startRecording() {
    if (appState !== 'idle' || !workerReady || !modelLoaded) return;
    setState('starting');
    currentMemo = null;
    clearAudioPlayer();
    updateResultVisibility();
    const script = $('script').value;
    const recId = newId();
    const r = {
      recId, script, startedAt: Date.now(), samples: 0, liveCoveredSec: 0,
      stalled: false, stopSending: false, raw: true, rawHeard: 0, rawPeak: 0,
      lastDraftSave: 0, stream: null, ctx: null, node: null, src: null, closing: false,
      writer: new ChunkWriter(recId),
    };
    recording = r;
    resetLive();
    eventMode = 'live';
    $('timer').textContent = '00:00';
    setMeterToZero();
    $('recStatus').textContent = 'マイクを準備しています…';
    try {
      worker.postMessage({ type: 'start', file: MODEL_FILE, lang: script });
      const onChunk = x => {
        if (recording !== r || r.closing) return;
        r.samples += x.length;
        r.writer.add(x);
        // 2秒たってもほぼ無音なら、ブラウザの音声処理ありで開き直す（本家デモと同じ対策）
        if (r.raw) {
          let peak = 0;
          for (let i = 0; i < x.length; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
          if (peak > r.rawPeak) r.rawPeak = peak;
          r.rawHeard += x.length;
          if (r.rawHeard >= 32000 && r.rawPeak < 0.001) {
            r.raw = false; r.rawHeard = 0; r.rawPeak = 0;
            try { closeMic(r); } catch (_) { }
            r.stream = r.ctx = r.node = r.src = null;
            openMic(false, onChunk).then(m => {
              if (recording === r) { Object.assign(r, m); }
              else closeMic(m);
            }).catch(err => console.warn('mic reopen failed', err));
          }
        }
        setMeterLevel(computeLevel(x));
        if (!r.stopSending) worker.postMessage({ type: 'audio', x }, [x.buffer]);
      };
      const m = await openMic(true, onChunk);
      if (recording !== r) { closeMic(m); return; }
      Object.assign(r, m);
      try {
        await dbPut('drafts', { id: recId, createdAt: r.startedAt, script, samples: 0, updatedAt: Date.now(), status: 'recording' });
        draft = { id: recId, createdAt: r.startedAt, script, samples: 0 };
      } catch (e) { console.warn('draft save failed', e); }
      wantWake = true;
      acquireWakeLock();
      startTimer();
      setState('recording');
      $('recStatus').textContent = '録音中… 止めるときは「停止」を押してください。';
    } catch (err) {
      console.warn('start recording failed', err);
      recording = null;
      try { worker.postMessage({ type: 'stop' }); } catch (_) { }
      try { await r.writer.close(); } catch (_) { }
      try { await deleteDraft(recId); } catch (_) { }
      if (draft && draft.id === recId) draft = null;
      setState('idle');
      $('recStatus').textContent = 'マイクを使えませんでした: ' + (err && err.message ? err.message : err);
    }
  }

  function stopRecording() {
    if (appState !== 'recording' || !recording) return;
    const r = recording;
    recording = null;
    r.closing = true;
    stopTimer();
    releaseWakeLock();
    try { closeMic(r); } catch (_) { }
    setMeterToZero();
    pendingFinalize = r;
    setState('stopping');
    $('recStatus').textContent = '録音を仕上げています…';
    r.writer.close().catch(e => console.warn('final chunk flush failed', e));
    worker.postMessage({ type: 'stop' });
  }

  async function finalizeRecording(r) {
    try { await r.writer.close(); } catch (e) { console.warn(e); }
    const liveText = paragraphsText(live.paras).trim();
    const durationSec = r.samples / 16000;
    let text = liveText;
    // 仕上げ: 録音した音声を「0.32秒以上の間で区切って、各区切りの先頭に0.3秒の無音を足す」方式で
    // 一括文字起こしする（本家の既知不具合で文が抜けるのを避けるため）。live の結果は予備。
    if (r.samples > 0) {
      finalizingRec = r;
      setState('transcribing');
      $('recStatus').textContent = '文字起こしを仕上げています… 0%';
      try {
        const res = await runSegmentedTranscription(r.script, r.samples, pcmFromIdb(r.recId, 0), d => {
          $('recStatus').textContent = `文字起こしを仕上げています… ${Math.round(d * 100)}%`;
        });
        if (res.text) text = res.text;
      } catch (err) {
        console.warn('segmented transcription failed; keeping live text', err);
      }
      finalizingRec = null;
    }
    // 音声保存が ON なら、録音した音声（chunks）を WAV Blob にして 'audio' へ移してから下書きを消す
    let audioId = null;
    let audioFailed = false;
    if (text.trim() && r.samples > 0 && keepAudioPref()) {
      $('recStatus').textContent = '音声を保存しています…';
      try {
        const rec = await saveAudioForRec(r.recId, durationSec);
        if (rec) audioId = rec.recId; else audioFailed = true;
      } catch (e) { console.warn('audio save failed', e); audioFailed = true; }
    }
    try { await deleteDraft(r.recId); } catch (e) { console.warn(e); }
    if (draft && draft.id === r.recId) { draft = null; $('recoverCard').hidden = true; }
    if (!text.trim()) {
      setState('idle');
      $('recStatus').textContent = '聞き取れた言葉がありませんでした。マイクに向かって話してみてください。';
      return;
    }
    const memo = {
      id: newId(), createdAt: Date.now(), updatedAt: Date.now(),
      text: text.trim(), durationSec, script: r.script, source: 'mic',
    };
    if (audioId) memo.audioId = audioId;
    await dbPut('memos', memo);
    memos.unshift(memo);
    memos.sort((a, b) => b.createdAt - a.createdAt);
    setState('idle');
    openMemo(memo);
    $('recStatus').textContent = `保存しました（${formatDuration(durationSec)}）。文を直すこともできます。`
      + (audioFailed ? ' ※音声の保存に失敗しました（端末の空き容量を確認してください）。' : '');
  }

  // ---------------------------------------------------------------- whole-file pass (upload / recovery / finishing)
  // 1つのファイル（または 1つの区切り）を、本家の file 用ネイティブパスで文字起こしする。
  async function runFileTranscription(lang, totalSamples, chunkIter, onProgress) {
    if (!workerReady || !modelLoaded) throw new Error('モデルの準備ができていません');
    eventMode = 'file';
    fileWords = [];
    worker.postMessage({ type: 'filestart', file: MODEL_FILE, lang, totalSec: totalSamples / 16000 });
    let sent = 0;
    try {
      for await (const ch of chunkIter) {
        const n = ch.length;
        const ack = new Promise((resolve, reject) => { fileAck = { resolve, reject }; });
        worker.postMessage({ type: 'filechunk', x: ch }, [ch.buffer]);
        await ack;
        sent += n;
        if (onProgress) onProgress(totalSamples > 0 ? Math.min(1, sent / totalSamples) : 1);
      }
      const done = new Promise((resolve, reject) => { fileDone = { resolve, reject }; });
      worker.postMessage({ type: 'fileend' });
      const info = await done;
      const text = wordsText(fileWords).trim();
      return { text, rtf: info.rtf, lang: info.lang };
    } finally {
      eventMode = 'live';
      fileWords = [];
    }
  }

  // ---- 区切り直し: 本家 file パスの既知不具合（Issue #107: 間の後の発話が抜ける／先頭が途切れる）への対策 ----
  // 0.32 秒以上の無音で区切り、各区切りの先頭と末尾に 0.3 秒の無音を足して個別に file パスへ渡す。
  // 本家 Issue のコメントで有効とされている回避策。
  const FRAME_SAMPLES = 320;       // 20 ms @16k
  const SILENCE_RUN_FRAMES = 16;   // 0.32 秒の無音で区切る
  const SEG_LEAD_PAD = 4800;       // 各区切りの先頭に 0.3 秒の無音
  const SEG_TAIL_PAD = 4800;       // 末尾にも 0.3 秒の無音
  const SEG_MAX_FRAMES = 1500;     // 30 秒を超えたら区切る（間のない連続発話の保険）
  const STATS_WINDOW = 300;        // 直近 6 秒のフレーム dB からしきい値を決める

  async function* segmentPcm(source, onConsumed) {
    let pending = new Float32Array(0);
    const ring = new Float32Array(STATS_WINDOW);
    let ringN = 0, ringI = 0, sinceStats = 0;
    let thr = -50;
    let segChunks = [], segLen = 0, hasSpeech = false, silentRun = 0;
    let consumed = 0;

    const pushDb = db => {
      ring[ringI] = db;
      ringI = (ringI + 1) % STATS_WINDOW;
      if (ringN < STATS_WINDOW) ringN++;
      if (++sinceStats >= 15) {
        sinceStats = 0;
        const a = Array.from(ring.subarray(0, ringN)).sort((x, y) => x - y);
        const p10 = a[Math.floor(a.length * 0.1)];
        thr = Math.min(-32, Math.max(p10 + 12, -55)); // dBFS
      }
    };
    const makeSeg = () => {
      const out = new Float32Array(SEG_LEAD_PAD + segLen * FRAME_SAMPLES + SEG_TAIL_PAD);
      let o = SEG_LEAD_PAD;
      for (const f of segChunks) { out.set(f, o); o += FRAME_SAMPLES; }
      return out;
    };

    for await (const piece of source) {
      let buf;
      if (pending.length) {
        buf = new Float32Array(pending.length + piece.length);
        buf.set(pending, 0);
        buf.set(piece, pending.length);
        pending = new Float32Array(0);
      } else buf = piece;
      let off = 0;
      while (off + FRAME_SAMPLES <= buf.length) {
        const f = buf.subarray(off, off + FRAME_SAMPLES).slice();
        off += FRAME_SAMPLES;
        consumed += FRAME_SAMPLES;
        let e = 0;
        for (let i = 0; i < FRAME_SAMPLES; i++) e += f[i] * f[i];
        const db = 20 * Math.log10(Math.sqrt(e / FRAME_SAMPLES) + 1e-9);
        pushDb(db);
        const speech = db > thr;
        segChunks.push(f);
        segLen++;
        if (speech) { hasSpeech = true; silentRun = 0; } else silentRun++;
        let emit = false;
        if (hasSpeech && silentRun >= SILENCE_RUN_FRAMES) emit = true;
        else if (hasSpeech && segLen >= SEG_MAX_FRAMES) emit = true;
        else if (!hasSpeech && segLen >= 500) { segChunks = []; segLen = 0; silentRun = 0; } // 10秒の無音は捨てる
        if (emit) {
          if (onConsumed) onConsumed(consumed);
          yield makeSeg();
          segChunks = [];
          segLen = 0;
          hasSpeech = false;
          silentRun = 0;
        }
      }
      if (off < buf.length) pending = buf.slice(off);
    }
    if (hasSpeech && segLen > 0) {
      if (onConsumed) onConsumed(consumed);
      yield makeSeg();
    }
  }

  async function runSegmentedTranscription(lang, totalSamples, source, onProgress) {
    let consumed = 0;
    let acc = '';
    const gen = segmentPcm(source, n => { consumed = n; });
    for await (const seg of gen) {
      const res = await runFileTranscription(lang, seg.length, pcmFromFloat32(seg), null);
      const t = res.text;
      if (t) {
        if (acc && /[A-Za-z0-9]$/.test(acc) && /^[A-Za-z0-9]/.test(t)) acc += ' ';
        acc += t;
      }
      if (onProgress) onProgress(totalSamples > 0 ? Math.min(1, consumed / totalSamples) : 1);
    }
    if (onProgress) onProgress(1);
    return { text: acc.trim(), samples: consumed };
  }

  async function* pcmFromFloat32(x) {
    for (let off = 0; off < x.length; off += FILE_STEP) {
      yield x.subarray(off, Math.min(off + FILE_STEP, x.length)).slice();
    }
  }

  async function* pcmFromIdb(recId, startSample = 0) {
    const db = await openDB();
    const keys = await new Promise((resolve, reject) => {
      const t = db.transaction('chunks', 'readonly');
      const req = t.objectStore('chunks').getAllKeys(IDBKeyRange.bound([recId, 0], [recId, Number.MAX_SAFE_INTEGER]));
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
    keys.sort((a, b) => a[1] - b[1]);
    let out = new Float32Array(FILE_STEP), fill = 0, base = 0;
    for (const key of keys) {
      const rec = await dbGet('chunks', key);
      if (!rec || !rec.pcm) continue;
      const pcm = rec.pcm, len = pcm.length;
      const chunkStart = base;
      base += len;
      if (base <= startSample) continue;
      let i = chunkStart < startSample ? startSample - chunkStart : 0;
      for (; i < len; i++) {
        out[fill++] = pcm[i] / 32768;
        if (fill === FILE_STEP) { yield out; out = new Float32Array(FILE_STEP); fill = 0; }
      }
    }
    if (fill) yield out.slice(0, fill);
  }

  async function decodeTo16k(file) {
    const arr = await file.arrayBuffer();
    const AC = window.AudioContext || window.webkitAudioContext;
    const tmp = new AC();
    let dec;
    try { dec = await tmp.decodeAudioData(arr); }
    finally { try { tmp.close(); } catch (_) { } }
    const SR = 16000, LEAD = 0.5, TAIL = 1.0;
    const total = Math.ceil((dec.duration + LEAD + TAIL) * SR);
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const off = new OAC(1, total, SR);
    const src = off.createBufferSource();
    src.buffer = dec;
    src.connect(off.destination);
    src.start(LEAD); // 先頭に 0.5 秒の無音、末尾に 1 秒の無音を足す（既知の不具合への緩和）
    const rendered = await off.startRendering();
    const x = rendered.getChannelData(0).slice();
    return { x, durationSec: dec.duration };
  }

  async function transcribeFile(file) {
    if (appState !== 'idle' || !workerReady || !modelLoaded || !file) return;
    setState('transcribing');
    $('fileStatus').textContent = '音声を読み込んでいます…';
    $('recStatus').textContent = '音声ファイルを文字起こししています…';
    try {
      const { x, durationSec } = await decodeTo16k(file);
      const lang = $('script').value;
      const total = x.length;
      const res = await runSegmentedTranscription(lang, total, pcmFromFloat32(x), d => {
        const msg = `文字起こし中… ${Math.round(d * 100)}%`;
        $('fileStatus').textContent = msg;
        $('recStatus').textContent = msg;
      });
      x.fill(0);
      if (!res.text) {
        $('fileStatus').textContent = '聞き取れる言葉がありませんでした。';
        $('recStatus').textContent = '準備完了。';
        return;
      }
      const memo = {
        id: newId(), createdAt: Date.now(), updatedAt: Date.now(),
        text: res.text, durationSec, script: lang, source: 'file', fileName: file.name,
      };
      await dbPut('memos', memo);
      memos.unshift(memo);
      memos.sort((a, b) => b.createdAt - a.createdAt);
      openMemo(memo);
      $('fileStatus').textContent = `完了しました（${file.name}）`;
      $('recStatus').textContent = '保存しました。';
    } catch (err) {
      console.error(err);
      $('fileStatus').textContent = '文字起こしに失敗しました: ' + (err && err.message ? err.message : err);
    } finally {
      $('fileInput').value = '';
      if (appState === 'transcribing') setState('idle');
    }
  }

  // ---------------------------------------------------------------- draft recovery (interrupted recording)
  async function loadDrafts() {
    let list = [];
    try { list = await dbGetAll('drafts'); } catch (e) { console.warn('draft load failed', e); }
    if (!list || !list.length) return;
    list.sort((a, b) => (b.updatedAt || b.createdAt || 0) - (a.updatedAt || a.createdAt || 0));
    // 中身のない下書き（録音開始直後に落ちた等）は掃除する
    const real = [];
    for (const d of list) {
      let has = (d.samples || 0) > 0;
      if (!has) {
        try {
          const keys = await idb('chunks', 'readonly', s => s.getAllKeys(IDBKeyRange.bound([d.id, 0], [d.id, Number.MAX_SAFE_INTEGER])));
          has = !!(keys && keys.length);
        } catch (_) { }
      }
      if (has) real.push(d);
      else { try { await deleteDraft(d.id); } catch (_) { } }
    }
    if (!real.length) return;
    draft = real[0];
    for (const d of real.slice(1)) { try { await deleteDraft(d.id); } catch (_) { } }
    const sec = (draft.samples || 0) / 16000;
    $('recoverInfo').textContent = `${formatDateTime(draft.createdAt)} に録音した音声（${formatDuration(sec)}）がこの端末に残っています。文字起こしして履歴に保存できます。`;
    $('recoverCard').hidden = false;
  }

  async function transcribeRecovery() {
    if (appState !== 'idle' || !draft) return;
    if (!modelLoaded) { $('recoverStatus').textContent = '先に日本語モデルをダウンロードしてください。'; return; }
    const d = draft;
    setState('transcribing');
    $('recoverBtn').disabled = true;
    $('recoverDiscardBtn').disabled = true;
    $('recoverProgress').hidden = false;
    $('recoverProgress').value = 0;
    $('recoverStatus').textContent = '文字起こし中… 0%';
    try {
      const totalSamples = Math.max(1, d.samples || 0);
      const lang = d.script || 'ja';
      const res = await runSegmentedTranscription(lang, totalSamples, pcmFromIdb(d.id, 0), done => {
        $('recoverProgress').value = Math.round(done * 100);
        $('recoverStatus').textContent = `文字起こし中… ${Math.round(done * 100)}%`;
      });
      // 復元時も音声保存が ON なら、録音した音声をメモに紐付けて残す
      let audioId = null;
      let audioFailed = false;
      const durationSec = (res.samples || totalSamples) / 16000;
      if (res.text && keepAudioPref()) {
        try {
          const rec = await saveAudioForRec(d.id, durationSec);
          if (rec) audioId = rec.recId; else audioFailed = true;
        } catch (e) { console.warn('audio save failed', e); audioFailed = true; }
      }
      await deleteDraft(d.id);
      if (draft && draft.id === d.id) draft = null;
      $('recoverCard').hidden = true;
      $('recoverStatus').textContent = '';
      if (!res.text) {
        $('recStatus').textContent = '前回の録音からは言葉を聞き取れませんでした。';
        setState('idle');
        return;
      }
      const memo = {
        id: newId(), createdAt: d.createdAt || Date.now(), updatedAt: Date.now(),
        text: res.text, durationSec, script: lang, source: 'recovery',
      };
      if (audioId) memo.audioId = audioId;
      await dbPut('memos', memo);
      memos.unshift(memo);
      memos.sort((a, b) => b.createdAt - a.createdAt);
      setState('idle');
      openMemo(memo);
      $('recStatus').textContent = '前回の録音を復元して保存しました。'
        + (audioFailed ? ' ※音声の保存に失敗しました（端末の空き容量を確認してください）。' : '');
    } catch (err) {
      console.error(err);
      $('recoverStatus').textContent = '復元に失敗しました: ' + (err && err.message ? err.message : err);
    } finally {
      $('recoverBtn').disabled = false;
      $('recoverDiscardBtn').disabled = false;
      $('recoverProgress').hidden = true;
      if (appState === 'transcribing') setState('idle');
    }
  }

  async function discardRecovery() {
    if (!draft || appState !== 'idle') return;
    if (!confirm('前回の録音データを破棄しますか？')) return;
    try { await deleteDraft(draft.id); } catch (e) { console.warn(e); }
    draft = null;
    $('recoverCard').hidden = true;
    toast('破棄しました');
  }

  // ---------------------------------------------------------------- model setup & boot
  async function isModelCached() {
    try {
      const c = await caches.open(MODEL_CACHE);
      return !!(await c.match(MODEL_URL));
    } catch (e) { return false; }
  }

  function showDlProgress(got, total) {
    const pct = total > 0 ? Math.min(100, Math.round(got / total * 100)) : 0;
    $('dlProgress').value = pct;
    $('dlBytes').textContent = `${(got / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB（${pct}%）`;
  }

  async function loadModelIntoWorker(raw) {
    const p = new Promise((resolve, reject) => { waitLoaded = { resolve, reject }; });
    worker.postMessage({ type: 'model', file: MODEL_FILE, buf: raw }, [raw]);
    await p;
    modelLoaded = true;
  }

  async function activateModelFromCache() {
    setState('loading');
    $('recStatus').textContent = '日本語モデルを準備しています…';
    try {
      const c = await caches.open(MODEL_CACHE);
      const res = await c.match(MODEL_URL);
      if (!res) throw new Error('cached model missing');
      const gz = await res.arrayBuffer();
      const raw = await gunzip(gz);
      await loadModelIntoWorker(raw);
      modelCached = true;
      setState('idle');
      $('recStatus').textContent = '準備完了。オフラインでも使えます。「録音する」を押して話し始めてください。';
    } catch (err) {
      console.warn('model load from cache failed', err);
      try { const c = await caches.open(MODEL_CACHE); await c.delete(MODEL_URL); } catch (_) { }
      modelLoaded = false;
      modelCached = false;
      $('dlError').textContent = '保存済みのモデルを読み込めませんでした。もう一度ダウンロードしてください。';
      $('dlError').hidden = false;
      setState('needs-model');
      $('recStatus').textContent = '日本語モデルのダウンロードが必要です。';
    }
  }

  async function downloadModel() {
    if (appState !== 'needs-model') return;
    setState('downloading');
    $('dlError').hidden = true;
    $('dlLabel').textContent = 'ダウンロード中…';
    $('dlBytes').textContent = '';
    $('dlProgress').value = 0;
    try {
      const res = await fetch(MODEL_URL, { cache: 'no-store' });
      if (!res.ok) throw new Error('サーバーの応答 ' + res.status);
      const total = +res.headers.get('content-length') || MODEL_BYTES;
      const reader = res.body.getReader();
      const parts = [];
      let got = 0;
      showDlProgress(0, total);
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        got += value.length;
        showDlProgress(got, total);
      }
      $('dlLabel').textContent = '端末に保存しています…';
      const blob = new Blob(parts, { type: 'application/gzip' });
      parts.length = 0;
      try {
        const c = await caches.open(MODEL_CACHE);
        await c.put(MODEL_URL, new Response(blob, { headers: { 'Content-Type': 'application/gzip' } }));
      } catch (e) { console.warn('model cache put failed', e); }
      $('dlLabel').textContent = 'モデルを読み込んでいます…（少し時間がかかります）';
      const gz = await blob.arrayBuffer();
      const raw = await gunzip(gz);
      await loadModelIntoWorker(raw);
      modelCached = true;
      setState('idle');
      $('recStatus').textContent = '準備完了。オフラインでも使えます。「録音する」を押して話し始めてください。';
    } catch (err) {
      console.error(err);
      modelLoaded = false;
      $('dlError').textContent = 'ダウンロードに失敗しました: ' + (err && err.message ? err.message : err) + '。通信環境を確かめて、もう一度お試しください。';
      $('dlError').hidden = false;
      setState('needs-model');
      $('recStatus').textContent = '日本語モデルのダウンロードが必要です。';
    }
  }

  async function initEngine() {
    $('recStatus').textContent = '音声認識エンジンを読み込んでいます…';
    const [wasm, vadGz, paraGz] = await Promise.all([
      pickWasm(),
      fetchBytes('./models/silero_vad.onnx.gz'),
      fetchBytes('./models/tinypar.tpar.gz').catch(() => null),
    ]);
    const vad = await gunzip(vadGz);
    const para = paraGz ? await gunzip(paraGz) : null;
    worker = new Worker('./worker.js');
    worker.onmessage = onWorkerMessage;
    worker.onerror = ev => {
      console.error('worker failed', ev.message || ev);
      const err = new Error(ev.message || 'worker error');
      if (waitReady) { const w = waitReady; waitReady = null; w.reject(err); }
      if (waitLoaded) { const w = waitLoaded; waitLoaded = null; w.reject(err); }
    };
    const p = new Promise((resolve, reject) => { waitReady = { resolve, reject }; });
    worker.postMessage({ type: 'init', wasm, vad, para }, [wasm, vad].concat(para ? [para] : []));
    await p;
    workerReady = true;
  }

  function registerSW() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('./sw.js').then(() => navigator.serviceWorker.ready)
      .then(() => { updateNetChip(); })
      .catch(err => console.warn('service worker registration failed', err));
  }

  // ---------------------------------------------------------------- events binding
  function bindUI() {
    $('recBtn').addEventListener('click', () => {
      if (appState === 'idle') startRecording();
      else if (appState === 'recording') stopRecording();
    });
    $('dlBtn').addEventListener('click', downloadModel);
    $('copyBtn').addEventListener('click', copyResult);
    $('downloadBtn').addEventListener('click', downloadResult);
    $('deleteBtn').addEventListener('click', () => { if (currentMemo) deleteMemo(currentMemo); });
    $('saveWavBtn').addEventListener('click', saveWav);
    $('deleteAudioBtn').addEventListener('click', deleteAudioOnly);
    const ka = $('keepAudio');
    ka.checked = keepAudioPref();
    ka.addEventListener('change', () => {
      try { localStorage.setItem(KEEP_AUDIO_KEY, ka.checked ? '1' : '0'); } catch (_) { }
      toast(ka.checked ? '録音した音声も保存します（1分あたり約1.9MB）' : '音声は保存しません（文字だけ保存）');
    });
    $('fileInput').addEventListener('change', () => {
      const f = $('fileInput').files && $('fileInput').files[0];
      if (f) transcribeFile(f);
    });
    $('recoverBtn').addEventListener('click', transcribeRecovery);
    $('recoverDiscardBtn').addEventListener('click', discardRecovery);
    $('result').addEventListener('input', onEditorInput);
    $('result').addEventListener('blur', () => {
      if (currentMemo) { clearTimeout(saveTimer); saveCurrentMemo(); }
    });
    document.addEventListener('visibilitychange', onVisibility);
    window.addEventListener('online', updateNetChip);
    window.addEventListener('offline', updateNetChip);
    window.addEventListener('beforeinstallprompt', e => {
      e.preventDefault();
      deferredPrompt = e;
      $('installBtn').hidden = false;
    });
    window.addEventListener('appinstalled', () => {
      deferredPrompt = null;
      $('installBtn').hidden = true;
    });
    $('installBtn').addEventListener('click', async () => {
      if (!deferredPrompt) return;
      deferredPrompt.prompt();
      try { await deferredPrompt.userChoice; } catch (_) { }
      deferredPrompt = null;
      $('installBtn').hidden = true;
    });
    try {
      const s = localStorage.getItem('koe-memo.script');
      if (s && SCRIPTS[s]) $('script').value = s;
    } catch (_) { }
    $('script').addEventListener('change', () => {
      try { localStorage.setItem('koe-memo.script', $('script').value); } catch (_) { }
    });
    window.addEventListener('resize', () => { if (currentMemo) autoGrow($('result')); });
  }

  // ---------------------------------------------------------------- boot
  async function boot() {
    buildMeter();
    bindUI();
    registerSW();
    try {
      memos = (await dbGetAll('memos')).sort((a, b) => b.createdAt - a.createdAt);
    } catch (e) { console.warn('history load failed', e); memos = []; }
    renderHistory();
    await reconcileAudio();
    await loadDrafts().catch(e => console.warn('draft check failed', e));
    try {
      await initEngine();
    } catch (err) {
      console.error(err);
      $('recStatus').textContent = 'エンジンを準備できませんでした: ' + (err && err.message ? err.message : err) + '（再読み込みしてみてください）';
      updateNetChip();
      return;
    }
    modelCached = await isModelCached();
    if (modelCached) {
      await activateModelFromCache();
    } else {
      setState('needs-model');
      $('recStatus').textContent = 'はじめての準備として、日本語モデル（約37MB）のダウンロードが必要です。';
    }
  }

  boot();
})();
