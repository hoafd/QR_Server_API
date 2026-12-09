const API_KEY_STORAGE = 'qr_server_api_key';

const $ = (id) => document.getElementById(id);

const state = {
  apiKey: sessionStorage.getItem(API_KEY_STORAGE) || '',
  activeTab: 'camera',
  worker: null,
  workerReqId: 0,
  workerPending: new Map(),
  workerReady: false,

  // Camera
  cameraStream: null,
  cameraTimer: null,
  cameraScanningBusy: false,
  cameraCanvas: document.createElement('canvas'),
  cameraLastText: '',
  cameraLastAt: 0,
  cameraHistory: [],

  // Upload
  selectedFile: null,
  selectedThumbUrl: null,

  // Batch
  batchFiles: [],
  batchResponse: null,

  // Generator
  genLastPayload: null,
  genLastPngBlob: null,
  genLastSvgText: null,
  genPreviewUrl: null,

  // Monitor
  monTimer: null,
  monPaused: false,
};

// ============================================================
// Utilities (XSS-safe DOM helpers, Toast, Error mapping)
// ============================================================
function el(tag, attrs = {}, children = []) {
  const node = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === undefined || v === null) continue;
    if (k === 'className') node.className = v;
    else if (k === 'text') node.textContent = String(v);
    else if (k.startsWith('on') && typeof v === 'function') {
      node.addEventListener(k.slice(2).toLowerCase(), v);
    } else {
      node.setAttribute(k, String(v));
    }
  }
  const list = Array.isArray(children) ? children : [children];
  for (const child of list) {
    if (child === null || child === undefined) continue;
    node.append(typeof child === 'string' ? document.createTextNode(child) : child);
  }
  return node;
}

function showToast(message, type = 'info') {
  const stack = $('toast-stack');
  if (!stack) return;
  const t = el('div', { className: `toast ${type}`, text: message });
  stack.appendChild(t);
  setTimeout(() => t.remove(), 3500);
}

function setAlert(containerId, type, message) {
  const box = $(containerId);
  if (!box) return;
  box.textContent = '';
  if (!message) return;
  box.appendChild(el('div', { className: `alert alert-${type}`, text: message }));
}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (state.apiKey) headers['X-API-Key'] = state.apiKey;
  return headers;
}

function friendlyHttpError(status, payload) {
  const serverMsg = payload && typeof payload.message === 'string' ? payload.message : '';
  switch (status) {
    case 401:
      return 'Thiếu hoặc sai API Key (401). Nhấn nút "API Key" trên thanh tiêu đề để nhập khóa.';
    case 403:
      return serverMsg || 'URL bị chặn bởi lớp bảo vệ chống SSRF (403). Chỉ cho phép ảnh từ Internet công khai.';
    case 413:
      return serverMsg || 'File ảnh quá lớn vượt giới hạn tối đa (413).';
    case 415:
      return serverMsg || 'Định dạng file không phải ảnh hợp lệ (415). Hỗ trợ PNG, JPEG, WebP, GIF, BMP.';
    case 422:
      return serverMsg || 'Không tìm thấy mã QR trong ảnh này (422).';
    case 429:
      return 'Bạn đang gửi yêu cầu quá nhanh (429 Rate Limit). Vui lòng đợi vài giây rồi thử lại.';
    case 503:
      return 'Server đang quá tải hàng đợi và tự xả tải để chống nghẽn (503). Vui lòng thử lại sau vài giây.';
    case 504:
      return 'Hết thời gian xử lý ảnh (504 Timeout). Ảnh quá phức tạp hoặc máy chủ đang bận.';
    default:
      return serverMsg || `Lỗi từ máy chủ (HTTP ${status}).`;
  }
}

function formatBytes(bytes) {
  if (!Number.isFinite(bytes)) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatUptime(sec) {
  const s = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  if (h > 0) return `${h}g ${m}p`;
  if (m > 0) return `${m}p ${r}s`;
  return `${r}s`;
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Đã sao chép vào bộ nhớ tạm', 'success');
  } catch {
    showToast('Không thể sao chép tự động trên trình duyệt này', 'error');
  }
}

// Local lightweight payload parser for client-decoded QR codes
function parseClientPayload(text) {
  const raw = String(text || '').trim();
  if (/^https?:\/\/\S+$/i.test(raw)) {
    return { type: 'url', details: { url: raw } };
  }
  if (/^WIFI:/i.test(raw)) {
    const getField = (key) => {
      const m = raw.match(new RegExp(`${key}:((?:\\\\.|[^;])*)`, 'i'));
      return m ? m[1].replace(/\\([\\;,:"])/g, '$1') : '';
    };
    return {
      type: 'wifi',
      details: {
        ssid: getField('S'),
        encryption: getField('T') || 'nopass',
        password: getField('P'),
        hidden: getField('H').toLowerCase() === 'true',
      },
    };
  }
  if (/^BEGIN:VCARD/i.test(raw)) {
    const fn = (raw.match(/^FN[^:]*:(.*)$/im) || [])[1] || '';
    const tel = (raw.match(/^TEL[^:]*:(.*)$/im) || [])[1] || '';
    const email = (raw.match(/^EMAIL[^:]*:(.*)$/im) || [])[1] || '';
    return { type: 'vcard', details: { fullName: fn.trim(), phone: tel.trim(), email: email.trim() } };
  }
  if (/^mailto:/i.test(raw)) {
    return { type: 'email', details: { to: raw.slice(7).split('?')[0] } };
  }
  if (/^tel:/i.test(raw)) {
    return { type: 'phone', details: { number: raw.slice(4) } };
  }
  if (/^geo:/i.test(raw)) {
    const [lat, lng] = raw.slice(4).split('?')[0].split(',');
    return { type: 'geo', details: { latitude: lat, longitude: lng } };
  }
  if (raw.startsWith('000201') && raw.includes('A000000727')) {
    return { type: 'vietqr', details: { standard: 'VietQR / EMVCo' } };
  }
  return { type: 'text', details: {} };
}

// ============================================================
// Web Worker Bridge (Offline Client-First Hybrid Scanner)
// ============================================================
function initClientWorker() {
  const badge = $('camera-worker-badge');
  try {
    state.worker = new Worker('/qr-client-worker.js');
    state.worker.onmessage = (ev) => {
      const msg = ev.data || {};
      const pending = state.workerPending.get(msg.id);
      if (pending) {
        state.workerPending.delete(msg.id);
        pending.resolve(msg);
      }
    };
    state.worker.onerror = (err) => {
      state.workerReady = false;
      if (badge) {
        badge.className = 'badge badge-amber';
        badge.textContent = 'Worker lỗi — dùng Server API';
      }
      for (const [, p] of state.workerPending) {
        p.resolve({ ok: false, codes: [], error: err.message || 'Worker error' });
      }
      state.workerPending.clear();
    };

    callClientWorker({ type: 'warmup' }, [], 15000).then((res) => {
      if (res && res.ok) {
        state.workerReady = true;
        if (badge) {
          badge.className = 'badge badge-emerald';
          badge.textContent = `Sẵn sàng: ${(res.engines || []).join(' + ')}`;
        }
      } else if (badge) {
        badge.className = 'badge badge-amber';
        badge.textContent = 'Chế độ Server Fallback';
      }
    });
  } catch {
    if (badge) {
      badge.className = 'badge badge-amber';
      badge.textContent = 'Trình duyệt không hỗ trợ Worker';
    }
  }
}

function callClientWorker(payload, transfer = [], timeoutMs = 8000) {
  return new Promise((resolve) => {
    if (!state.worker) {
      resolve({ ok: false, codes: [], error: 'Worker chưa khởi tạo' });
      return;
    }
    const id = ++state.workerReqId;
    const timer = setTimeout(() => {
      state.workerPending.delete(id);
      resolve({ ok: false, codes: [], error: 'Worker quá thời gian xử lý' });
    }, timeoutMs);

    state.workerPending.set(id, {
      resolve: (data) => {
        clearTimeout(timer);
        resolve(data);
      },
    });
    state.worker.postMessage({ ...payload, id }, transfer);
  });
}

async function decodeFileInBrowser(file, multi) {
  if (!state.workerReady) return { ok: false, codes: [] };
  let bitmap = null;
  try {
    bitmap = await createImageBitmap(file);
    const maxDim = 1280;
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));

    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(bitmap, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height);
    const ab = imgData.data.buffer;

    const res = await callClientWorker(
      { width, height, buffer: ab, multi, tryHarder: true },
      [ab],
      6000,
    );
    if (res && res.ok && Array.isArray(res.codes) && res.codes.length > 0) {
      return {
        ok: true,
        codes: res.codes.map((c) => ({ ...c, parsed: parseClientPayload(c.text) })),
        engine: res.engine,
        stage: 'client-worker',
        durationMs: res.durationMs,
        cached: false,
        source: 'browser',
      };
    }
    return { ok: false, codes: [] };
  } catch {
    return { ok: false, codes: [] };
  } finally {
    if (bitmap && typeof bitmap.close === 'function') bitmap.close();
  }
}

// ============================================================
// Result Renderer (Shared by Camera & Upload tabs — XSS safe)
// ============================================================
const PAYLOAD_LABELS = {
  url: 'Đường dẫn Web (URL)',
  wifi: 'Mạng Wi-Fi',
  vcard: 'Danh bạ (vCard)',
  email: 'Địa chỉ Email',
  phone: 'Số điện thoại',
  geo: 'Tọa độ địa lý',
  vietqr: 'Chuyển khoản VietQR / EMVCo',
  text: 'Văn bản thuần',
};

function renderPayloadCard(parsed) {
  if (!parsed || !parsed.type || parsed.type === 'text') return null;
  const details = parsed.details || {};
  const entries = Object.entries(details).filter(([, v]) => v !== undefined && v !== null && v !== '');
  if (entries.length === 0) return null;

  const grid = el('div', { className: 'payload-grid' });
  for (const [key, val] of entries) {
    grid.appendChild(el('span', { className: 'payload-key', text: `${key}:` }));
    if (key === 'url' && /^https?:\/\//i.test(String(val))) {
      grid.appendChild(
        el('span', { className: 'payload-val' }, [
          el('a', { href: String(val), target: '_blank', rel: 'noopener noreferrer', text: String(val) }),
        ]),
      );
    } else {
      grid.appendChild(
        el('span', { className: 'payload-val mono', text: typeof val === 'object' ? JSON.stringify(val) : String(val) }),
      );
    }
  }

  return el('div', { className: 'payload-card' }, [
    el('p', { className: 'payload-title', text: PAYLOAD_LABELS[parsed.type] || parsed.type }),
    grid,
  ]);
}

function renderDecodeResult(containerId, data) {
  const container = $(containerId);
  if (!container) return;
  container.textContent = '';

  const codes = data.codes || [];
  if (codes.length === 0) {
    container.appendChild(el('div', { className: 'result-empty', text: 'Không tìm thấy mã QR.' }));
    return;
  }

  const box = el('div', { className: 'result-box' });

  const badges = el('div', { className: 'meta-badges' });
  const isBrowser = data.source === 'browser' || data.stage === 'client-worker';
  badges.appendChild(
    el('span', {
      className: isBrowser ? 'badge badge-emerald' : 'badge badge-indigo',
      text: isBrowser ? 'Giải mã tại Trình duyệt (0 tải Server)' : `Server • ${data.stage || data.engine || 'cascade'}`,
    }),
  );
  if (data.engine) {
    badges.appendChild(el('span', { className: 'badge badge-sky', text: `Engine: ${data.engine}` }));
  }
  if (data.durationMs !== undefined) {
    badges.appendChild(el('span', { className: 'badge mono', text: `${Math.round(data.durationMs)} ms` }));
  }
  if (!isBrowser) {
    badges.appendChild(
      el('span', {
        className: data.cached ? 'badge badge-emerald' : 'badge',
        text: data.cached ? 'Cache: HIT' : 'Cache: MISS',
      }),
    );
  }
  box.appendChild(badges);

  codes.forEach((code, idx) => {
    const parsed = code.parsed || parseClientPayload(code.text);
    const headLeft = el('div', { className: 'meta-badges' }, [
      el('strong', { text: codes.length > 1 ? `Mã QR #${idx + 1}` : 'Nội dung giải mã' }),
      el('span', { className: 'badge badge-indigo', text: PAYLOAD_LABELS[parsed.type] || parsed.type }),
      code.eccLevel ? el('span', { className: 'badge', text: `ECC: ${code.eccLevel}` }) : null,
    ]);

    const actions = el('div', { className: 'btn-row' }, [
      el('button', {
        type: 'button',
        className: 'btn btn-sm',
        text: 'Sao chép',
        onClick: () => copyText(code.text),
      }),
    ]);

    if (parsed.type === 'url' && /^https?:\/\//i.test(code.text)) {
      actions.appendChild(
        el('a', {
          className: 'btn btn-sm btn-primary',
          href: code.text,
          target: '_blank',
          rel: 'noopener noreferrer',
          text: 'Mở liên kết',
        }),
      );
    }

    const card = el('div', { className: 'code-card' }, [
      el('div', { className: 'code-card-head' }, [headLeft, actions]),
      el('pre', { className: 'code-text-pre', text: code.text }),
      renderPayloadCard(parsed),
    ]);
    box.appendChild(card);
  });

  container.appendChild(box);
}

// ============================================================
// Header: Health Status & API Key
// ============================================================
async function refreshHeaderStatus() {
  const pill = $('server-status-pill');
  const txt = $('server-status-text');
  try {
    const res = await fetch('/readyz', { cache: 'no-store' });
    if (res.ok) {
      pill.className = 'status-pill online';
      txt.textContent = 'Server Online';
    } else if (res.status === 503) {
      pill.className = 'status-pill overloaded';
      txt.textContent = 'Server Đang Quá Tải (503)';
    } else {
      pill.className = 'status-pill offline';
      txt.textContent = `Lỗi Server (${res.status})`;
    }
  } catch {
    pill.className = 'status-pill offline';
    txt.textContent = 'Mất kết nối Server';
  }
}

function setupHeader() {
  const toggleBtn = $('apikey-toggle-btn');
  const bar = $('apikey-bar');
  const input = $('apikey-input');
  input.value = state.apiKey;
  if (state.apiKey) toggleBtn.textContent = 'API Key (Đã lưu)';

  toggleBtn.addEventListener('click', () => {
    const open = bar.classList.toggle('open');
    toggleBtn.setAttribute('aria-expanded', String(open));
    if (open) input.focus();
  });

  $('apikey-save-btn').addEventListener('click', () => {
    state.apiKey = input.value.trim();
    if (state.apiKey) {
      sessionStorage.setItem(API_KEY_STORAGE, state.apiKey);
      toggleBtn.textContent = 'API Key (Đã lưu)';
      showToast('Đã lưu API Key cho phiên làm việc này', 'success');
    } else {
      sessionStorage.removeItem(API_KEY_STORAGE);
      toggleBtn.textContent = 'API Key';
    }
    bar.classList.remove('open');
  });

  $('apikey-clear-btn').addEventListener('click', () => {
    state.apiKey = '';
    input.value = '';
    sessionStorage.removeItem(API_KEY_STORAGE);
    toggleBtn.textContent = 'API Key';
    showToast('Đã xóa API Key', 'info');
  });

  refreshHeaderStatus();
  setInterval(refreshHeaderStatus, 10000);
}

// ============================================================
// Tabs Navigation
// ============================================================
function setupTabs() {
  const buttons = document.querySelectorAll('.tab-btn');
  const panels = document.querySelectorAll('.tab-panel');

  buttons.forEach((btn) => {
    btn.addEventListener('click', () => {
      const target = btn.dataset.tab;
      state.activeTab = target;
      buttons.forEach((b) => {
        const active = b.dataset.tab === target;
        b.classList.toggle('active', active);
        b.setAttribute('aria-selected', String(active));
      });
      panels.forEach((p) => p.classList.toggle('active', p.id === `tab-${target}`));

      if (target !== 'camera' && state.cameraStream) {
        stopCamera();
      }
      if (target === 'monitor') {
        startMonitorPolling();
      } else {
        stopMonitorPolling();
      }
    });
  });
}

// ============================================================
// Tab 1: Camera Hybrid Scanner (iOS Safari safe, 5 FPS ROI)
// ============================================================
async function startCamera() {
  setAlert('camera-alert', '', '');
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    setAlert(
      'camera-alert',
      'error',
      'Trình duyệt không cho phép truy cập Camera (cần chạy qua localhost hoặc HTTPS).',
    );
    return;
  }

  try {
    // iOS Safari safe: never pass aspectRatio: 1, never pre-call getCameras()
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: { ideal: 'environment' },
        width: { ideal: 1280 },
        height: { ideal: 720 },
      },
    });

    state.cameraStream = stream;
    const video = $('camera-video');
    video.srcObject = stream;
    await video.play();

    // Optional continuous focus hint for modern mobile cameras
    const track = stream.getVideoTracks()[0];
    if (track && typeof track.applyConstraints === 'function') {
      track.applyConstraints({ advanced: [{ focusMode: 'continuous' }] }).catch(() => {});
    }

    video.classList.remove('hidden');
    $('camera-placeholder').classList.add('hidden');
    $('camera-viewfinder').classList.add('scanning');
    $('camera-start-btn').disabled = true;
    $('camera-stop-btn').disabled = false;
    $('camera-server-btn').disabled = false;
    $('camera-fps-badge').textContent = '5 FPS • ROI Center';

    // Throttle to 200ms (5 FPS)
    state.cameraTimer = setInterval(scanCameraFrame, 200);
  } catch (err) {
    const msg =
      err && err.name === 'NotAllowedError'
        ? 'Bạn đã từ chối quyền Camera. Hãy cấp quyền Camera cho trình duyệt và thử lại.'
        : `Không thể mở Camera: ${err instanceof Error ? err.message : String(err)}`;
    setAlert('camera-alert', 'error', msg);
  }
}

function stopCamera() {
  if (state.cameraTimer) {
    clearInterval(state.cameraTimer);
    state.cameraTimer = null;
  }
  if (state.cameraStream) {
    state.cameraStream.getTracks().forEach((t) => t.stop());
    state.cameraStream = null;
  }
  const video = $('camera-video');
  video.srcObject = null;
  video.classList.add('hidden');
  $('camera-placeholder').classList.remove('hidden');
  $('camera-viewfinder').classList.remove('scanning');
  $('camera-start-btn').disabled = false;
  $('camera-stop-btn').disabled = true;
  $('camera-server-btn').disabled = true;
  $('camera-fps-badge').textContent = 'Đã dừng camera';
  state.cameraScanningBusy = false;
}

async function scanCameraFrame() {
  if (state.cameraScanningBusy || !state.cameraStream || !state.workerReady) return;
  const video = $('camera-video');
  if (video.readyState < 2 || !video.videoWidth || !video.videoHeight) return;

  state.cameraScanningBusy = true;
  try {
    // Crop center 70% ROI and downscale to max 560px
    const vw = video.videoWidth;
    const vh = video.videoHeight;
    const roiSide = Math.floor(Math.min(vw, vh) * 0.72);
    const sx = Math.floor((vw - roiSide) / 2);
    const sy = Math.floor((vh - roiSide) / 2);
    const target = Math.min(560, roiSide);

    const canvas = state.cameraCanvas;
    canvas.width = target;
    canvas.height = target;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(video, sx, sy, roiSide, roiSide, 0, 0, target, target);
    const imgData = ctx.getImageData(0, 0, target, target);
    const ab = imgData.data.buffer;

    const res = await callClientWorker(
      { width: target, height: target, buffer: ab, multi: false, tryHarder: false },
      [ab],
      2000,
    );

    if (res && res.ok && res.codes && res.codes.length > 0) {
      const text = res.codes[0].text;
      const now = Date.now();
      if (text !== state.cameraLastText || now - state.cameraLastAt > 3000) {
        state.cameraLastText = text;
        state.cameraLastAt = now;
        const formatted = {
          codes: res.codes.map((c) => ({ ...c, parsed: parseClientPayload(c.text) })),
          engine: res.engine,
          stage: 'client-worker',
          durationMs: res.durationMs,
          source: 'browser',
        };
        renderDecodeResult('camera-result', formatted);
        pushCameraHistory(text, 'Trình duyệt');
        showToast('Đã quét thành công trên trình duyệt!', 'success');
      }
    }
  } finally {
    state.cameraScanningBusy = false;
  }
}

async function captureAndSendToServer() {
  const video = $('camera-video');
  if (!state.cameraStream || video.readyState < 2) return;

  const btn = $('camera-server-btn');
  btn.disabled = true;
  btn.textContent = 'Đang gửi Server giải mã sâu...';
  setAlert('camera-alert', 'info', 'Đang gửi khung hình lên Server chạy chuỗi giải mã 4 tầng...');

  try {
    const canvas = document.createElement('canvas');
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    canvas.getContext('2d').drawImage(video, 0, 0);

    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/jpeg', 0.92));
    if (!blob) throw new Error('Không chụp được khung hình');

    const form = new FormData();
    form.append('file', blob, 'camera-frame.jpg');
    form.append('enableHardFallback', 'true');

    const resp = await fetch('/v1/qr/decode', {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setAlert('camera-alert', resp.status === 422 ? 'warn' : 'error', friendlyHttpError(resp.status, data));
      return;
    }

    setAlert('camera-alert', 'success', `Server giải mã thành công ở tầng "${data.stage}" (${Math.round(data.durationMs)} ms).`);
    renderDecodeResult('camera-result', data);
    if (data.codes && data.codes[0]) {
      pushCameraHistory(data.codes[0].text, `Server (${data.stage})`);
    }
  } catch (err) {
    setAlert('camera-alert', 'error', `Lỗi kết nối Server: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    btn.disabled = !state.cameraStream;
    btn.textContent = 'Ảnh khó? Gửi Server giải mã sâu';
  }
}

function pushCameraHistory(text, source) {
  state.cameraHistory.unshift({ text, source, time: new Date().toLocaleTimeString('vi-VN') });
  state.cameraHistory = state.cameraHistory.slice(0, 5);
  const wrap = $('camera-history-wrap');
  const list = $('camera-history');
  wrap.classList.remove('hidden');
  list.textContent = '';

  for (const item of state.cameraHistory) {
    list.appendChild(
      el('div', { className: 'code-card' }, [
        el('div', { className: 'code-card-head' }, [
          el('span', { className: 'badge', text: `${item.time} • ${item.source}` }),
          el('button', {
            type: 'button',
            className: 'btn btn-sm',
            text: 'Chép',
            onClick: () => copyText(item.text),
          }),
        ]),
        el('div', { className: 'mono', style: 'font-size:0.82rem;word-break:break-all;', text: item.text }),
      ]),
    );
  }
}

function setupCameraTab() {
  $('camera-start-btn').addEventListener('click', startCamera);
  $('camera-stop-btn').addEventListener('click', stopCamera);
  $('camera-server-btn').addEventListener('click', captureAndSendToServer);
  $('camera-clear-btn').addEventListener('click', () => {
    state.cameraLastText = '';
    $('camera-result').textContent = '';
    $('camera-result').appendChild(
      el('div', { className: 'result-empty', text: 'Đưa mã QR vào khung ngắm để giải mã tức thì.' }),
    );
    setAlert('camera-alert', '', '');
  });
}

// ============================================================
// Tab 2: Upload Image / URL Hybrid Scanner
// ============================================================
async function processUploadedFile(file) {
  if (!file) return;
  state.selectedFile = file;

  if (state.selectedThumbUrl) URL.revokeObjectURL(state.selectedThumbUrl);
  state.selectedThumbUrl = URL.createObjectURL(file);
  $('upload-thumb-img').src = state.selectedThumbUrl;
  $('upload-thumb-name').textContent = file.name || 'image.png';
  $('upload-thumb-meta').textContent = `${formatBytes(file.size)} • ${file.type || 'image'}`;
  $('upload-thumb-wrap').classList.remove('hidden');

  const useHybrid = $('opt-hybrid').checked;
  const multi = $('opt-multi').checked;
  const enableHardFallback = $('opt-hard-fallback').checked;

  // Step 1: Client-first local decode to save Server CPU
  if (useHybrid && state.workerReady) {
    setAlert('upload-status', 'info', 'Đang thử giải mã ngay trên trình duyệt (0 tải Server)...');
    const localRes = await decodeFileInBrowser(file, multi);
    if (localRes.ok && localRes.codes.length > 0) {
      setAlert(
        'upload-status',
        'success',
        `Đã giải mã tức thì ngay trên trình duyệt trong ${localRes.durationMs} ms (không cần gửi lên Server).`,
      );
      renderDecodeResult('upload-result', localRes);
      return;
    }
    setAlert(
      'upload-status',
      'warn',
      'Trình duyệt chưa đọc được (ảnh khó/mờ/nghiêng). Đang tự động chuyển lên Server chạy chuỗi 4 tầng...',
    );
  } else {
    setAlert('upload-status', 'info', 'Đang gửi ảnh lên Server giải mã...');
  }

  // Step 2: Escalate to Server API
  try {
    const form = new FormData();
    form.append('file', file);
    form.append('multi', String(multi));
    form.append('enableHardFallback', String(enableHardFallback));

    const resp = await fetch('/v1/qr/decode', {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setAlert('upload-status', resp.status === 422 ? 'warn' : 'error', friendlyHttpError(resp.status, data));
      $('upload-result').textContent = '';
      $('upload-result').appendChild(el('div', { className: 'result-empty', text: friendlyHttpError(resp.status, data) }));
      return;
    }

    setAlert(
      'upload-status',
      'success',
      `Server giải mã thành công (${data.count} mã) qua tầng "${data.stage}" trong ${Math.round(data.durationMs)} ms.`,
    );
    renderDecodeResult('upload-result', data);
  } catch (err) {
    setAlert('upload-status', 'error', `Lỗi kết nối Server: ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function processRemoteUrl() {
  const url = $('upload-url-input').value.trim();
  if (!url) {
    setAlert('upload-status', 'warn', 'Vui lòng nhập đường dẫn URL ảnh cần quét.');
    return;
  }

  const multi = $('opt-multi').checked;
  const enableHardFallback = $('opt-hard-fallback').checked;
  setAlert('upload-status', 'info', 'Server đang tải ảnh an toàn (kiểm tra chống SSRF) và giải mã...');

  try {
    const resp = await fetch('/v1/qr/decode', {
      method: 'POST',
      headers: authHeaders({ 'Content-Type': 'application/json' }),
      body: JSON.stringify({ url, multi, enableHardFallback }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setAlert('upload-status', resp.status === 422 ? 'warn' : 'error', friendlyHttpError(resp.status, data));
      return;
    }
    setAlert('upload-status', 'success', `Quét URL thành công qua tầng "${data.stage}" (${Math.round(data.durationMs)} ms).`);
    renderDecodeResult('upload-result', data);
  } catch (err) {
    setAlert('upload-status', 'error', `Lỗi kết nối Server: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function setupDropzone(zoneId, inputId, onFiles) {
  const zone = $(zoneId);
  const input = $(inputId);
  zone.addEventListener('click', () => input.click());
  zone.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      input.click();
    }
  });
  input.addEventListener('change', () => {
    if (input.files && input.files.length > 0) onFiles(Array.from(input.files));
    input.value = '';
  });
  zone.addEventListener('dragover', (e) => {
    e.preventDefault();
    zone.classList.add('dragover');
  });
  zone.addEventListener('dragleave', () => zone.classList.remove('dragover'));
  zone.addEventListener('drop', (e) => {
    e.preventDefault();
    zone.classList.remove('dragover');
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => f.type.startsWith('image/'));
    if (files.length > 0) onFiles(files);
  });
}

function setupUploadTab() {
  setupDropzone('upload-dropzone', 'upload-file-input', (files) => processUploadedFile(files[0]));
  $('upload-rescan-btn').addEventListener('click', () => {
    if (state.selectedFile) processUploadedFile(state.selectedFile);
  });
  $('upload-url-btn').addEventListener('click', processRemoteUrl);
  $('upload-url-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') processRemoteUrl();
  });

  // Allow Ctrl+V image paste when on Upload tab
  window.addEventListener('paste', (e) => {
    if (state.activeTab !== 'upload') return;
    const items = Array.from(e.clipboardData?.items || []);
    const imgItem = items.find((i) => i.type.startsWith('image/'));
    if (imgItem) {
      const file = imgItem.getAsFile();
      if (file) processUploadedFile(file);
    }
  });
}

// ============================================================
// Tab 3: Batch Decode (up to 15 images)
// ============================================================
function renderBatchFileChips() {
  const box = $('batch-file-chips');
  box.textContent = '';
  state.batchFiles.forEach((file, idx) => {
    const chip = el('div', { className: 'file-chip' }, [
      el('span', { text: file.name, title: file.name }),
      el('button', {
        type: 'button',
        className: 'btn btn-sm',
        style: 'padding: 1px 6px; border: none; background: transparent;',
        text: '×',
        onClick: () => {
          state.batchFiles.splice(idx, 1);
          renderBatchFileChips();
        },
      }),
    ]);
    box.appendChild(chip);
  });
  $('batch-run-btn').disabled = state.batchFiles.length === 0;
  $('batch-clear-btn').disabled = state.batchFiles.length === 0;
}

async function runBatchDecode() {
  if (state.batchFiles.length === 0) return;
  setAlert('batch-alert', '', '');
  $('batch-run-btn').disabled = true;
  $('batch-progress-wrap').classList.remove('hidden');
  $('batch-progress-label').textContent = `Đang gửi ${state.batchFiles.length} ảnh lên Worker Pool...`;
  $('batch-progress-pct').textContent = '35%';
  $('batch-progress-fill').style.width = '35%';

  try {
    const form = new FormData();
    form.append('multi', String($('batch-opt-multi').checked));
    for (const f of state.batchFiles) {
      form.append('files', f, f.name);
    }

    const resp = await fetch('/v1/qr/decode/batch', {
      method: 'POST',
      headers: authHeaders(),
      body: form,
    });
    const data = await resp.json().catch(() => ({}));
    $('batch-progress-pct').textContent = '100%';
    $('batch-progress-fill').style.width = '100%';

    if (!resp.ok) {
      setAlert('batch-alert', 'error', friendlyHttpError(resp.status, data));
      return;
    }

    state.batchResponse = data;
    $('batch-progress-label').textContent = 'Hoàn thành!';
    $('batch-stat-total').textContent = String(data.total ?? 0);
    $('batch-stat-ok').textContent = String(data.succeeded ?? 0);
    $('batch-stat-fail').textContent = String(data.failed ?? 0);
    $('batch-stat-ms').textContent = `${Math.round(data.durationMs ?? 0)} ms`;
    $('batch-summary').classList.remove('hidden');
    $('batch-table-wrap').classList.remove('hidden');
    $('batch-export-json').disabled = false;
    $('batch-export-csv').disabled = false;

    const tbody = $('batch-tbody');
    tbody.textContent = '';
    (data.results || []).forEach((item, i) => {
      const texts = (item.codes || []).map((c) => c.text).join('\n');
      const tr = el('tr', {}, [
        el('td', { className: 'mono', text: String(i + 1) }),
        el('td', { text: item.filename || item.id || `Ảnh #${i + 1}` }),
        el('td', {}, [
          el('span', {
            className: item.ok ? 'badge badge-emerald' : 'badge badge-rose',
            text: item.ok ? `OK (${(item.codes || []).length})` : item.error || 'Thất bại',
          }),
        ]),
        el('td', {
          className: 'mono',
          style: 'max-width:340px;white-space:pre-wrap;word-break:break-word;',
          text: texts || item.message || '—',
        }),
        el('td', { text: item.stage ? `${item.engine || ''} / ${item.stage}` : '—' }),
        el('td', { className: 'mono', text: item.durationMs !== undefined ? `${Math.round(item.durationMs)} ms` : '—' }),
      ]);
      tbody.appendChild(tr);
    });
  } catch (err) {
    setAlert('batch-alert', 'error', `Lỗi kết nối Server: ${err instanceof Error ? err.message : String(err)}`);
  } finally {
    $('batch-run-btn').disabled = state.batchFiles.length === 0;
  }
}

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function setupBatchTab() {
  setupDropzone('batch-dropzone', 'batch-file-input', (files) => {
    const merged = [...state.batchFiles, ...files].slice(0, 15);
    if (state.batchFiles.length + files.length > 15) {
      showToast('Giới hạn tối đa 15 ảnh mỗi lượt quét hàng loạt', 'error');
    }
    state.batchFiles = merged;
    renderBatchFileChips();
  });

  $('batch-clear-btn').addEventListener('click', () => {
    state.batchFiles = [];
    state.batchResponse = null;
    renderBatchFileChips();
    $('batch-summary').classList.add('hidden');
    $('batch-table-wrap').classList.add('hidden');
    $('batch-progress-wrap').classList.add('hidden');
    $('batch-export-json').disabled = true;
    $('batch-export-csv').disabled = true;
    setAlert('batch-alert', '', '');
  });

  $('batch-run-btn').addEventListener('click', runBatchDecode);

  $('batch-export-json').addEventListener('click', () => {
    if (!state.batchResponse) return;
    downloadBlob(
      new Blob([JSON.stringify(state.batchResponse, null, 2)], { type: 'application/json' }),
      `qr-batch-${Date.now()}.json`,
    );
  });

  $('batch-export-csv').addEventListener('click', () => {
    if (!state.batchResponse) return;
    const esc = (v) => `"${String(v ?? '').replace(/"/g, '""')}"`;
    const rows = [['Index', 'Filename', 'OK', 'DecodedText', 'Stage', 'DurationMs', 'Error']];
    (state.batchResponse.results || []).forEach((r, idx) => {
      rows.push([
        idx + 1,
        r.filename || r.id || '',
        r.ok ? 'true' : 'false',
        (r.codes || []).map((c) => c.text).join(' | '),
        r.stage || '',
        r.durationMs ?? '',
        r.error || r.message || '',
      ]);
    });
    const csv = '\uFEFF' + rows.map((row) => row.map(esc).join(',')).join('\n');
    downloadBlob(new Blob([csv], { type: 'text/csv;charset=utf-8' }), `qr-batch-${Date.now()}.csv`);
  });
}

// ============================================================
// Tab 4: QR Code Generator
// ============================================================
function renderGenFields(type) {
  const host = $('gen-dynamic-fields');
  host.textContent = '';

  const field = (id, label, inputEl) =>
    el('div', { className: 'form-group' }, [el('label', { className: 'form-label', for: id, text: label }), inputEl]);

  if (type === 'text') {
    host.appendChild(
      field(
        'gf-data',
        'Nội dung văn bản hoặc đường dẫn URL',
        el('textarea', {
          id: 'gf-data',
          className: 'textarea',
          placeholder: 'Ví dụ: https://example.com hoặc bất kỳ văn bản nào...',
          required: 'true',
        }),
      ),
    );
  } else if (type === 'wifi') {
    host.appendChild(
      el('div', { className: 'form-row' }, [
        field('gf-ssid', 'Tên mạng Wi-Fi (SSID)', el('input', { id: 'gf-ssid', className: 'input', placeholder: 'MyOfficeWiFi', required: 'true' })),
        field(
          'gf-enc',
          'Bảo mật',
          el('select', { id: 'gf-enc', className: 'select' }, [
            el('option', { value: 'WPA', text: 'WPA / WPA2 / WPA3' }),
            el('option', { value: 'WEP', text: 'WEP' }),
            el('option', { value: 'nopass', text: 'Không mật khẩu' }),
          ]),
        ),
      ]),
    );
    host.appendChild(
      field('gf-pass', 'Mật khẩu Wi-Fi', el('input', { id: 'gf-pass', className: 'input', type: 'text', placeholder: 'Nhập mật khẩu Wi-Fi' })),
    );
  } else if (type === 'vcard') {
    host.appendChild(
      el('div', { className: 'form-row' }, [
        field('gf-fn', 'Họ và tên', el('input', { id: 'gf-fn', className: 'input', placeholder: 'Nguyễn Văn A', required: 'true' })),
        field('gf-org', 'Công ty / Tổ chức', el('input', { id: 'gf-org', className: 'input', placeholder: 'Công ty ABC' })),
      ]),
    );
    host.appendChild(
      el('div', { className: 'form-row' }, [
        field('gf-tel', 'Số điện thoại', el('input', { id: 'gf-tel', className: 'input', placeholder: '+84901234567' })),
        field('gf-email', 'Email', el('input', { id: 'gf-email', className: 'input', type: 'email', placeholder: 'name@example.com' })),
      ]),
    );
  } else if (type === 'email') {
    host.appendChild(
      field('gf-to', 'Người nhận (Email)', el('input', { id: 'gf-to', className: 'input', type: 'email', placeholder: 'support@example.com', required: 'true' })),
    );
    host.appendChild(
      field('gf-subject', 'Tiêu đề', el('input', { id: 'gf-subject', className: 'input', placeholder: 'Liên hệ hợp tác' })),
    );
    host.appendChild(
      field('gf-body', 'Nội dung', el('textarea', { id: 'gf-body', className: 'textarea', placeholder: 'Nội dung email...' })),
    );
  } else if (type === 'phone') {
    host.appendChild(
      field('gf-phone', 'Số điện thoại', el('input', { id: 'gf-phone', className: 'input', placeholder: '+84901234567', required: 'true' })),
    );
  } else if (type === 'geo') {
    host.appendChild(
      el('div', { className: 'form-row' }, [
        field('gf-lat', 'Vĩ độ (Latitude)', el('input', { id: 'gf-lat', className: 'input', placeholder: '10.7769', required: 'true' })),
        field('gf-lng', 'Kinh độ (Longitude)', el('input', { id: 'gf-lng', className: 'input', placeholder: '106.7009', required: 'true' })),
      ]),
    );
  }
}

function collectGenPayload() {
  const type = $('gen-type').value;
  let data = '';
  let payload = undefined;
  if (type === 'text') {
    data = ($('gf-data')?.value || '').trim();
  } else if (type === 'wifi') {
    payload = { ssid: $('gf-ssid')?.value.trim() || '', encryption: $('gf-enc')?.value || 'WPA', password: $('gf-pass')?.value || '' };
  } else if (type === 'vcard') {
    payload = {
      fullName: $('gf-fn')?.value.trim() || '',
      organization: $('gf-org')?.value.trim() || '',
      phone: $('gf-tel')?.value.trim() || '',
      email: $('gf-email')?.value.trim() || '',
    };
  } else if (type === 'email') {
    payload = { to: $('gf-to')?.value.trim() || '', subject: $('gf-subject')?.value.trim() || '', body: $('gf-body')?.value.trim() || '' };
  } else if (type === 'phone') {
    payload = { number: $('gf-phone')?.value.trim() || '' };
  } else if (type === 'geo') {
    payload = { latitude: $('gf-lat')?.value.trim() || '', longitude: $('gf-lng')?.value.trim() || '' };
  }

  return {
    type,
    data,
    payload,
    size: Number($('gen-size').value) || 384,
    ecc: $('gen-ecc').value || 'M',
    margin: Number($('gen-margin').value) || 4,
    fgColor: $('gen-fg-hex').value.trim() || '#000000',
    bgColor: $('gen-bg-hex').value.trim() || '#ffffff',
  };
}

async function callGenerateApi(format, params, logoFile) {
  if (logoFile && format !== 'svg') {
    const form = new FormData();
    form.append('format', format);
    form.append('type', params.type);
    if (params.data) form.append('data', params.data);
    if (params.payload) form.append('payload', JSON.stringify(params.payload));
    form.append('size', String(params.size));
    form.append('ecc', params.ecc);
    form.append('margin', String(params.margin));
    form.append('fgColor', params.fgColor);
    form.append('bgColor', params.bgColor);
    form.append('logo', logoFile, logoFile.name);
    return fetch('/v1/qr/generate', { method: 'POST', headers: authHeaders(), body: form });
  }

  return fetch('/v1/qr/generate', {
    method: 'POST',
    headers: authHeaders({ 'Content-Type': 'application/json' }),
    body: JSON.stringify({ ...params, format }),
  });
}

function setupGenerateTab() {
  renderGenFields('text');
  $('gen-type').addEventListener('change', (e) => renderGenFields(e.target.value));

  $('gen-size').addEventListener('input', (e) => {
    $('gen-size-val').textContent = `${e.target.value} px`;
  });

  const syncColor = (pickerId, hexId) => {
    $(pickerId).addEventListener('input', (e) => ($(hexId).value = e.target.value));
    $(hexId).addEventListener('input', (e) => {
      if (/^#[0-9a-fA-F]{6}$/.test(e.target.value)) $(pickerId).value = e.target.value;
    });
  };
  syncColor('gen-fg', 'gen-fg-hex');
  syncColor('gen-bg', 'gen-bg-hex');

  const logoInput = $('gen-logo');
  const logoClear = $('gen-logo-clear');
  logoInput.addEventListener('change', () => {
    const hasLogo = logoInput.files && logoInput.files.length > 0;
    logoClear.classList.toggle('hidden', !hasLogo);
    if (hasLogo) $('gen-ecc').value = 'H';
  });
  logoClear.addEventListener('click', () => {
    logoInput.value = '';
    logoClear.classList.add('hidden');
  });

  $('gen-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    setAlert('gen-alert', '', '');
    const params = collectGenPayload();
    const logoFile = logoInput.files?.[0] || null;
    const submitBtn = $('gen-submit-btn');
    submitBtn.disabled = true;
    submitBtn.textContent = 'Đang tạo mã QR...';

    try {
      const resp = await callGenerateApi('png', params, logoFile);
      if (!resp.ok) {
        const errData = await resp.json().catch(() => ({}));
        setAlert('gen-alert', 'error', friendlyHttpError(resp.status, errData));
        return;
      }

      const blob = await resp.blob();
      state.genLastPayload = params;
      state.genLastPngBlob = blob;
      state.genLastSvgText = null;

      if (state.genPreviewUrl) URL.revokeObjectURL(state.genPreviewUrl);
      state.genPreviewUrl = URL.createObjectURL(blob);

      const stage = $('gen-preview-stage');
      stage.textContent = '';
      stage.appendChild(el('img', { className: 'qr-preview-img', src: state.genPreviewUrl, alt: 'Mã QR vừa tạo' }));

      const badges = $('gen-meta-badges');
      badges.textContent = '';
      const cacheHdr = resp.headers.get('X-Cache') || 'MISS';
      const msHdr = resp.headers.get('X-Process-Time-Ms') || '0';
      badges.appendChild(el('span', { className: cacheHdr === 'HIT' ? 'badge badge-emerald' : 'badge', text: `Cache: ${cacheHdr}` }));
      badges.appendChild(el('span', { className: 'badge mono', text: `${msHdr} ms` }));
      badges.appendChild(el('span', { className: 'badge', text: formatBytes(blob.size) }));

      $('gen-dl-png').disabled = false;
      $('gen-dl-svg').disabled = false;
      $('gen-copy-payload').disabled = false;
      showToast('Tạo mã QR thành công!', 'success');
    } catch (err) {
      setAlert('gen-alert', 'error', `Lỗi tạo mã QR: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      submitBtn.disabled = false;
      submitBtn.textContent = 'Tạo Mã QR';
    }
  });

  $('gen-dl-png').addEventListener('click', () => {
    if (state.genLastPngBlob) downloadBlob(state.genLastPngBlob, `qrcode-${Date.now()}.png`);
  });

  $('gen-dl-svg').addEventListener('click', async () => {
    if (!state.genLastPayload) return;
    try {
      const resp = await callGenerateApi('svg', state.genLastPayload, null);
      if (!resp.ok) {
        showToast('Không thể xuất định dạng SVG', 'error');
        return;
      }
      const svgText = await resp.text();
      downloadBlob(new Blob([svgText], { type: 'image/svg+xml' }), `qrcode-${Date.now()}.svg`);
    } catch {
      showToast('Lỗi khi tải SVG', 'error');
    }
  });

  $('gen-copy-payload').addEventListener('click', () => {
    if (!state.genLastPayload) return;
    const text = state.genLastPayload.data || JSON.stringify(state.genLastPayload.payload || {});
    copyText(text);
  });
}

// ============================================================
// Tab 5: Live Server Health & Anti-Bottleneck Monitor
// ============================================================
async function fetchServerStats() {
  try {
    const resp = await fetch('/v1/stats', { headers: authHeaders(), cache: 'no-store' });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok) {
      setAlert('mon-alert', 'error', friendlyHttpError(resp.status, data));
      return;
    }
    setAlert('mon-alert', '', '');

    const pool = data.pool || {};
    const mem = data.memory || {};
    const eloop = data.eventLoop || {};

    $('mon-updated-badge').textContent = `Cập nhật: ${new Date().toLocaleTimeString('vi-VN')}`;
    $('mon-threads').textContent = String(pool.threads ?? 0);
    $('mon-completed').textContent = `Hoàn thành: ${pool.completed ?? 0} tác vụ`;

    const hits = pool.cacheHits ?? 0;
    const misses = pool.cacheMisses ?? 0;
    const hitRate = hits + misses > 0 ? Math.round((hits / (hits + misses)) * 100) : 0;
    $('mon-cache-rate').textContent = `${hitRate}%`;
    $('mon-cache-detail').textContent = `Hits: ${hits} • Misses: ${misses}`;

    const eluPct = Math.round((eloop.utilization ?? 0) * 100);
    const elDelay = Math.round((eloop.delayMs ?? 0) * 10) / 10;
    $('mon-elu').textContent = `${eluPct}%`;
    $('mon-el-delay').textContent = `Độ trễ: ${elDelay} ms`;

    $('mon-uptime').textContent = formatUptime(data.uptimeSec);
    $('mon-runtime').textContent = `Trung bình: ${Math.round(pool.runTimeMeanMs ?? 0)} ms/tác vụ`;

    const qSize = pool.queueSize ?? 0;
    const qMax = Math.max(1, pool.maxQueue ?? 1);
    const qPct = Math.min(100, Math.round((qSize / qMax) * 100));
    $('mon-queue-text').textContent = `${qSize} / ${qMax}`;
    const qBar = $('mon-queue-bar');
    qBar.style.width = `${qPct}%`;
    qBar.className = `progress-fill ${qPct > 80 ? 'danger' : qPct > 50 ? 'warn' : ''}`;

    const rss = Math.round(mem.rssMB ?? 0);
    const heap = Math.round(mem.heapUsedMB ?? 0);
    const ramPct = Math.min(100, Math.round((rss / 1536) * 100));
    $('mon-ram-text').textContent = `${rss} MB RSS / ${heap} MB Heap`;
    const rBar = $('mon-ram-bar');
    rBar.style.width = `${ramPct}%`;
    rBar.className = `progress-fill ${ramPct > 85 ? 'danger' : ramPct > 65 ? 'warn' : ''}`;

    $('mon-cache-items').textContent = `Decode Cache: ${pool.decodeCacheSize ?? 0} mục • Generate Cache: ${pool.generateCacheSize ?? 0} mục`;

    const badge = $('mon-health-badge');
    const summary = $('mon-protection-summary');
    if (qPct > 80 || elDelay > 200) {
      badge.className = 'badge badge-amber';
      badge.textContent = 'Tải cao — Đang kích hoạt xả tải';
      summary.textContent = 'Hệ thống đang chịu tải cao. Lớp bảo vệ @fastify/under-pressure và giới hạn hàng đợi Piscina sẵn sàng từ chối yêu cầu dư thừa (HTTP 503) để bảo vệ tiến trình.';
    } else {
      badge.className = 'badge badge-emerald';
      badge.textContent = 'Ổn định & Thông thoáng';
      summary.textContent = `Event Loop hoàn toàn thông thoáng (${elDelay} ms), ${pool.threads ?? 0} Worker Thread sẵn sàng phục vụ song song. Giới hạn tối đa: ${data.config?.maxFileSizeMB ?? 10} MB/ảnh, ${data.config?.maxBatchDecode ?? 15} ảnh/batch.`;
    }
  } catch (err) {
    setAlert('mon-alert', 'error', `Không thể lấy thông số Server: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function startMonitorPolling() {
  stopMonitorPolling();
  fetchServerStats();
  if (!state.monPaused) {
    state.monTimer = setInterval(fetchServerStats, 2000);
  }
}

function stopMonitorPolling() {
  if (state.monTimer) {
    clearInterval(state.monTimer);
    state.monTimer = null;
  }
}

function setupMonitorTab() {
  $('mon-refresh-btn').addEventListener('click', fetchServerStats);
  $('mon-toggle-btn').addEventListener('click', () => {
    state.monPaused = !state.monPaused;
    $('mon-toggle-btn').textContent = state.monPaused ? 'Tiếp tục' : 'Tạm dừng';
    if (state.monPaused) stopMonitorPolling();
    else startMonitorPolling();
  });
}

// ============================================================
// Bootstrap
// ============================================================
document.addEventListener('DOMContentLoaded', () => {
  setupHeader();
  setupTabs();
  setupCameraTab();
  setupUploadTab();
  setupBatchTab();
  setupGenerateTab();
  setupMonitorTab();
  initClientWorker();
});
