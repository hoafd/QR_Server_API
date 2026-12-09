const API_KEY_STORAGE = 'qr_server_api_key';

const $ = (id) => document.getElementById(id);

const guideState = {
  lang: 'curl',
  baseUrl: window.location.origin,
  apiKey: sessionStorage.getItem(API_KEY_STORAGE) || '',
  previewUrl: null,
};

function showToast(message, type = 'info') {
  const stack = $('toast-stack');
  if (!stack) return;
  const node = document.createElement('div');
  node.className = `toast ${type}`;
  node.textContent = message;
  stack.appendChild(node);
  setTimeout(() => node.remove(), 3200);
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(text);
    showToast('Đã sao chép đoạn code vào bộ nhớ tạm', 'success');
  } catch {
    showToast('Không thể sao chép tự động trên trình duyệt này', 'error');
  }
}

function normalizedBaseUrl() {
  const raw = ($('guide-base-url')?.value || guideState.baseUrl || window.location.origin).trim();
  return raw.replace(/\/+$/, '') || window.location.origin;
}

function currentApiKey() {
  return ($('guide-api-key')?.value || '').trim();
}

function buildSnippets() {
  const base = normalizedBaseUrl();
  const key = currentApiKey();
  const lang = guideState.lang;

  if (lang === 'curl') {
    const keyHdr = key ? ` \\\n  -H "X-API-Key: ${key}"` : '';
    const keyHdrOne = key ? ` -H "X-API-Key: ${key}"` : '';
    return {
      decodeFile: `curl -X POST "${base}/v1/qr/decode"${keyHdr} \\\n  -F "file=@qr-sample.png" \\\n  -F "multi=false" \\\n  -F "enableHardFallback=true"`,
      decodeUrl: `curl -X POST "${base}/v1/qr/decode"${keyHdr} \\\n  -H "Content-Type: application/json" \\\n  -d '{"url":"https://example.com/qr.png","multi":false}'`,
      batchDecode: `curl -X POST "${base}/v1/qr/decode/batch"${keyHdr} \\\n  -F "files=@anh-1.png" \\\n  -F "files=@anh-2.jpg" \\\n  -F "multi=false"`,
      genGet: `# Tải trực tiếp file ảnh PNG\ncurl "${base}/v1/qr/generate?data=https%3A%2F%2Fexample.com&size=320&format=png"${keyHdrOne} -o qr.png`,
      genPost: `curl -X POST "${base}/v1/qr/generate"${keyHdr} \\\n  -H "Content-Type: application/json" \\\n  -d '{"type":"wifi","payload":{"ssid":"OfficeWiFi","password":"matkhau123","encryption":"WPA"},"size":384,"format":"png"}' \\\n  -o wifi-qr.png`,
      batchGen: `curl -X POST "${base}/v1/qr/generate/batch"${keyHdr} \\\n  -H "Content-Type: application/json" \\\n  -d '{"items":[{"id":"qr-1","data":"https://example.com/1","format":"dataUrl"},{"id":"qr-2","data":"https://example.com/2","format":"svg"}]}'`,
      systemCheck: `curl "${base}/healthz"\ncurl "${base}/v1/stats"${keyHdrOne}`,
    };
  }

  if (lang === 'js') {
    const keyLine = key ? `\n  headers: { 'X-API-Key': '${key}' },` : '';
    const jsonHeaders = key
      ? `{ 'Content-Type': 'application/json', 'X-API-Key': '${key}' }`
      : `{ 'Content-Type': 'application/json' }`;
    return {
      decodeFile: `const form = new FormData();\nform.append('file', fileInput.files[0]);\nform.append('multi', 'false');\nform.append('enableHardFallback', 'true');\n\nconst res = await fetch('${base}/v1/qr/decode', {\n  method: 'POST',${keyLine}\n  body: form,\n});\nconst data = await res.json();\nconsole.log(data.codes);`,
      decodeUrl: `const res = await fetch('${base}/v1/qr/decode', {\n  method: 'POST',\n  headers: ${jsonHeaders},\n  body: JSON.stringify({\n    url: 'https://example.com/qr.png',\n    multi: false,\n  }),\n});\nconst data = await res.json();\nconsole.log(data.codes);`,
      batchDecode: `const form = new FormData();\nfor (const file of fileInput.files) {\n  form.append('files', file, file.name);\n}\n\nconst res = await fetch('${base}/v1/qr/decode/batch', {\n  method: 'POST',${keyLine}\n  body: form,\n});\nconst data = await res.json();\nconsole.log(data.succeeded, '/', data.total, data.results);`,
      genGet: `// Dùng trực tiếp trong thẻ <img> hoặc fetch Blob\nconst imgUrl = '${base}/v1/qr/generate?data=' + encodeURIComponent('https://example.com') + '&size=320&format=png';\n\nconst res = await fetch(imgUrl${key ? `, { headers: { 'X-API-Key': '${key}' } }` : ''});\nconst blob = await res.blob();\nconst objectUrl = URL.createObjectURL(blob);`,
      genPost: `const res = await fetch('${base}/v1/qr/generate', {\n  method: 'POST',\n  headers: ${jsonHeaders},\n  body: JSON.stringify({\n    type: 'wifi',\n    payload: { ssid: 'OfficeWiFi', password: 'matkhau123', encryption: 'WPA' },\n    size: 384,\n    format: 'dataUrl',\n  }),\n});\nconst { dataUrl } = await res.json();\nconsole.log(dataUrl);`,
      batchGen: `const res = await fetch('${base}/v1/qr/generate/batch', {\n  method: 'POST',\n  headers: ${jsonHeaders},\n  body: JSON.stringify({\n    items: [\n      { id: 'qr-1', data: 'https://example.com/1', format: 'dataUrl' },\n      { id: 'qr-2', data: 'https://example.com/2', format: 'svg' },\n    ],\n  }),\n});\nconst data = await res.json();\nconsole.log(data.results);`,
      systemCheck: `const health = await fetch('${base}/healthz').then((r) => r.json());\nconst stats = await fetch('${base}/v1/stats'${key ? `, { headers: { 'X-API-Key': '${key}' } }` : ''}).then((r) => r.json());\nconsole.log({ health, pool: stats.pool });`,
    };
  }

  // Python (requests)
  const pyHdr = key ? `headers = {"X-API-Key": "${key}"}\n` : 'headers = {}\n';
  return {
    decodeFile: `import requests\n\n${pyHdr}with open("qr-sample.png", "rb") as f:\n    r = requests.post(\n        "${base}/v1/qr/decode",\n        headers=headers,\n        files={"file": ("qr-sample.png", f, "image/png")},\n        data={"multi": "false", "enableHardFallback": "true"},\n        timeout=15,\n    )\nprint(r.status_code, r.json())`,
    decodeUrl: `import requests\n\n${pyHdr}r = requests.post(\n    "${base}/v1/qr/decode",\n    headers=headers,\n    json={"url": "https://example.com/qr.png", "multi": False},\n    timeout=15,\n)\nprint(r.status_code, r.json())`,
    batchDecode: `import requests\n\n${pyHdr}files = [\n    ("files", ("anh-1.png", open("anh-1.png", "rb"), "image/png")),\n    ("files", ("anh-2.jpg", open("anh-2.jpg", "rb"), "image/jpeg")),\n]\nr = requests.post("${base}/v1/qr/decode/batch", headers=headers, files=files, timeout=30)\nprint(r.json())`,
    genGet: `import requests\n\n${pyHdr}r = requests.get(\n    "${base}/v1/qr/generate",\n    headers=headers,\n    params={"data": "https://example.com", "size": 320, "format": "png"},\n    timeout=15,\n)\nwith open("qr.png", "wb") as f:\n    f.write(r.content)`,
    genPost: `import requests\n\n${pyHdr}r = requests.post(\n    "${base}/v1/qr/generate",\n    headers=headers,\n    json={\n        "type": "wifi",\n        "payload": {"ssid": "OfficeWiFi", "password": "matkhau123", "encryption": "WPA"},\n        "size": 384,\n        "format": "png",\n    },\n    timeout=15,\n)\nwith open("wifi-qr.png", "wb") as f:\n    f.write(r.content)`,
    batchGen: `import requests\n\n${pyHdr}r = requests.post(\n    "${base}/v1/qr/generate/batch",\n    headers=headers,\n    json={\n        "items": [\n            {"id": "qr-1", "data": "https://example.com/1", "format": "dataUrl"},\n            {"id": "qr-2", "data": "https://example.com/2", "format": "svg"},\n        ]\n    },\n    timeout=20,\n)\nprint(r.json())`,
    systemCheck: `import requests\n\n${pyHdr}print(requests.get("${base}/healthz", timeout=5).json())\nprint(requests.get("${base}/v1/stats", headers=headers, timeout=5).json())`,
  };
}

let renderedSnippets = {};

function renderAllSnippets() {
  renderedSnippets = buildSnippets();
  for (const [key, code] of Object.entries(renderedSnippets)) {
    const pre = $(`snippet-${key}`);
    if (pre) pre.textContent = code;
  }
}

function makeBadge(text, variant = '') {
  const span = document.createElement('span');
  span.className = variant ? `badge ${variant}` : 'badge';
  span.textContent = text;
  return span;
}

async function loadLiveServerInfo() {
  const pill = $('guide-status-pill');
  const pillTxt = $('guide-status-text');
  const limitsBox = $('guide-live-limits');

  try {
    const headers = {};
    const key = currentApiKey();
    if (key) headers['X-API-Key'] = key;

    const readyRes = await fetch('/readyz', { cache: 'no-store' });
    if (readyRes.ok) {
      pill.className = 'status-pill online';
      pillTxt.textContent = 'Server Online';
    } else if (readyRes.status === 503) {
      pill.className = 'status-pill overloaded';
      pillTxt.textContent = 'Đang quá tải (503)';
    } else {
      pill.className = 'status-pill offline';
      pillTxt.textContent = `HTTP ${readyRes.status}`;
    }

    const statsRes = await fetch('/v1/stats', { headers, cache: 'no-store' });
    if (!statsRes.ok) {
      limitsBox.textContent = '';
      limitsBox.appendChild(
        makeBadge(
          statsRes.status === 401
            ? 'Server đang bật xác thực API Key — hãy nhập API Key ở ô trên để xem thông số trực tiếp'
            : `Không thể đọc /v1/stats (HTTP ${statsRes.status})`,
          'badge-amber',
        ),
      );
      return;
    }

    const stats = await statsRes.json();
    const pool = stats.pool || {};
    const cfg = stats.config || {};

    limitsBox.textContent = '';
    limitsBox.appendChild(makeBadge(`Worker Threads: ${pool.threads ?? 1}`, 'badge-indigo'));
    limitsBox.appendChild(makeBadge(`Hàng đợi: ${pool.queueSize ?? 0} / ${pool.maxQueue ?? 6}`, 'badge-sky'));
    limitsBox.appendChild(makeBadge(`Ảnh tối đa: ${cfg.maxFileSizeMB ?? 10} MB`, 'badge-emerald'));
    limitsBox.appendChild(makeBadge(`Batch Decode: tối đa ${cfg.maxBatchDecode ?? 15} ảnh`, 'badge'));
    limitsBox.appendChild(makeBadge(`Batch Generate: tối đa ${cfg.maxBatchGenerate ?? 50} mã`, 'badge'));
    limitsBox.appendChild(
      makeBadge(cfg.authEnabled ? 'API Key: Đang bật' : 'API Key: Đang mở (không cần khóa)', cfg.authEnabled ? 'badge-amber' : 'badge-emerald'),
    );
  } catch {
    pill.className = 'status-pill offline';
    pillTxt.textContent = 'Mất kết nối';
    limitsBox.textContent = '';
    limitsBox.appendChild(makeBadge('Không kết nối được tới API Server', 'badge-rose'));
  }
}

function setTesterResult(metaList, text, imageBlob = null) {
  const metaBox = $('tester-meta');
  const out = $('tester-output');
  const imgWrap = $('tester-img-wrap');
  const img = $('tester-img');

  metaBox.textContent = '';
  for (const [label, variant] of metaList) {
    metaBox.appendChild(makeBadge(label, variant));
  }

  if (guideState.previewUrl) {
    URL.revokeObjectURL(guideState.previewUrl);
    guideState.previewUrl = null;
  }

  if (imageBlob) {
    guideState.previewUrl = URL.createObjectURL(imageBlob);
    img.src = guideState.previewUrl;
    imgWrap.classList.remove('hidden');
  } else {
    imgWrap.classList.add('hidden');
  }

  out.textContent = text;
}

function requestHeaders(extra = {}) {
  const headers = { ...extra };
  const key = currentApiKey();
  if (key) headers['X-API-Key'] = key;
  return headers;
}

async function runJsonTest(path) {
  const t0 = performance.now();
  setTesterResult([['Đang gọi ' + path + '...', 'badge-indigo']], 'Đang chờ phản hồi từ Server...');
  try {
    const res = await fetch(path, { headers: requestHeaders(), cache: 'no-store' });
    const ms = Math.round(performance.now() - t0);
    const data = await res.json().catch(() => ({}));
    setTesterResult(
      [
        [`HTTP ${res.status}`, res.ok ? 'badge-emerald' : 'badge-rose'],
        [`${ms} ms`, 'badge-sky'],
        [path, 'badge'],
      ],
      JSON.stringify(data, null, 2),
    );
  } catch (err) {
    setTesterResult([['Lỗi mạng', 'badge-rose']], String(err));
  }
}

async function runGenerateTest() {
  const text = ($('test-gen-text')?.value || '').trim() || 'https://github.com/hoafd/QR_Server_API';
  const url = `/v1/qr/generate?data=${encodeURIComponent(text)}&size=280&format=png`;
  const t0 = performance.now();
  setTesterResult([['Đang tạo mã QR...', 'badge-indigo']], 'Đang gọi ' + url);

  try {
    const res = await fetch(url, { headers: requestHeaders() });
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) {
      const errJson = await res.json().catch(() => ({}));
      setTesterResult(
        [[`HTTP ${res.status}`, 'badge-rose'], [`${ms} ms`, 'badge']],
        JSON.stringify(errJson, null, 2),
      );
      return;
    }

    const blob = await res.blob();
    const cacheHdr = res.headers.get('X-Cache') || 'MISS';
    const etag = res.headers.get('ETag') || '';
    const procMs = res.headers.get('X-Process-Time-Ms') || '';
    setTesterResult(
      [
        ['HTTP 200 OK', 'badge-emerald'],
        [`Cache: ${cacheHdr}`, cacheHdr === 'HIT' ? 'badge-emerald' : 'badge'],
        [`${ms} ms`, 'badge-sky'],
        [`${(blob.size / 1024).toFixed(1)} KB`, 'badge'],
      ],
      `GET ${normalizedBaseUrl()}${url}\nContent-Type: ${res.headers.get('Content-Type')}\nETag: ${etag}\nX-Cache: ${cacheHdr}\nX-Process-Time-Ms: ${procMs} ms`,
      blob,
    );
  } catch (err) {
    setTesterResult([['Lỗi mạng', 'badge-rose']], String(err));
  }
}

async function runDecodeFileTest(file) {
  if (!file) return;
  const t0 = performance.now();
  setTesterResult([['Đang giải mã ' + file.name + '...', 'badge-indigo']], 'Đang gửi POST /v1/qr/decode...');

  try {
    const form = new FormData();
    form.append('file', file, file.name);
    form.append('multi', 'true');
    form.append('enableHardFallback', 'true');

    const res = await fetch('/v1/qr/decode', {
      method: 'POST',
      headers: requestHeaders(),
      body: form,
    });
    const ms = Math.round(performance.now() - t0);
    const data = await res.json().catch(() => ({}));
    const cacheHdr = res.headers.get('X-Cache') || 'MISS';
    setTesterResult(
      [
        [`HTTP ${res.status}`, res.ok ? 'badge-emerald' : res.status === 422 ? 'badge-amber' : 'badge-rose'],
        [`Cache: ${cacheHdr}`, cacheHdr === 'HIT' ? 'badge-emerald' : 'badge'],
        [`${ms} ms`, 'badge-sky'],
        [file.name, 'badge'],
      ],
      JSON.stringify(data, null, 2),
    );
  } catch (err) {
    setTesterResult([['Lỗi mạng', 'badge-rose']], String(err));
  }
}

document.addEventListener('DOMContentLoaded', () => {
  const baseInput = $('guide-base-url');
  const keyInput = $('guide-api-key');

  baseInput.value = guideState.baseUrl;
  keyInput.value = guideState.apiKey;

  baseInput.addEventListener('input', () => {
    guideState.baseUrl = baseInput.value.trim();
    renderAllSnippets();
  });

  keyInput.addEventListener('input', () => {
    guideState.apiKey = keyInput.value.trim();
    if (guideState.apiKey) sessionStorage.setItem(API_KEY_STORAGE, guideState.apiKey);
    else sessionStorage.removeItem(API_KEY_STORAGE);
    renderAllSnippets();
  });

  document.querySelectorAll('.guide-lang-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      guideState.lang = btn.dataset.lang;
      document.querySelectorAll('.guide-lang-btn').forEach((b) => {
        b.classList.toggle('btn-primary', b.dataset.lang === guideState.lang);
      });
      renderAllSnippets();
    });
  });

  document.querySelectorAll('.guide-copy-btn').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = renderedSnippets[btn.dataset.snippet];
      if (code) copyText(code);
    });
  });

  $('test-health-btn').addEventListener('click', () => runJsonTest('/healthz'));
  $('test-stats-btn').addEventListener('click', () => runJsonTest('/v1/stats'));
  $('test-gen-btn').addEventListener('click', runGenerateTest);
  $('test-decode-file').addEventListener('change', (e) => {
    const file = e.target.files?.[0];
    if (file) runDecodeFileTest(file);
    e.target.value = '';
  });

  renderAllSnippets();
  loadLiveServerInfo();
});
