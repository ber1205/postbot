import { APP_NAME, AGENT_VERSION, PLATFORM_LABELS } from './constants.js';

export function renderBootstrapPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>StreamX 环境初始化</title>
<style>
  html,body{height:100%;margin:0;background:#0b1020;color:#c7d2fe;font-family:system-ui,-apple-system,"Segoe UI",sans-serif}
  .box{height:100%;display:flex;align-items:center;justify-content:center;flex-direction:column;gap:10px}
  .dot{width:34px;height:34px;border-radius:50%;border:3px solid #1e293b;border-top-color:#6366f1;animation:spin 1s linear infinite}
  @keyframes spin{to{transform:rotate(360deg)}}
  small{color:#64748b}
</style>
</head>
<body>
  <div class="box">
    <div class="dot"></div>
    <div>StreamX 环境正在初始化…</div>
    <small>该页面由本地 Agent 提供，用于向浏览器扩展注入环境凭证，可忽略。</small>
  </div>
</body>
</html>`;
}

export function renderLocalPage() {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>StreamX 本地 Agent</title>
<style>
  :root{--bg:#0b1020;--panel:#111831;--panel2:#0e1529;--border:#1e2a4a;--text:#e5e9f5;--muted:#8b96b3;--accent:#6366f1;--accent2:#818cf8;--ok:#22c55e;--warn:#f59e0b;--danger:#ef4444}
  *{box-sizing:border-box}
  body{margin:0;background:linear-gradient(180deg,#080d1c,#0b1020 30%);color:var(--text);font:14px/1.6 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;padding:28px 18px 60px}
  .wrap{max-width:980px;margin:0 auto;display:flex;flex-direction:column;gap:16px}
  header{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
  h1{font-size:22px;margin:0;letter-spacing:.3px}
  h1 span{color:var(--accent2)}
  h2{font-size:15px;margin:0 0 10px}
  .muted{color:var(--muted)}
  .card{background:var(--panel);border:1px solid var(--border);border-radius:14px;padding:16px 18px}
  .row{display:flex;gap:10px;flex-wrap:wrap;align-items:center}
  .grow{flex:1;min-width:180px}
  label{display:flex;flex-direction:column;gap:5px;font-size:12px;color:var(--muted)}
  input,textarea,select{background:var(--panel2);border:1px solid var(--border);color:var(--text);border-radius:9px;padding:9px 11px;font:inherit;outline:none}
  input:focus,textarea:focus{border-color:var(--accent)}
  textarea{min-height:64px;resize:vertical}
  button{background:var(--accent);border:none;color:#fff;border-radius:9px;padding:9px 14px;font:inherit;cursor:pointer}
  button:hover{background:var(--accent2)}
  button:disabled{opacity:.5;cursor:not-allowed}
  button.ghost{background:transparent;border:1px solid var(--border);color:var(--text)}
  button.ghost:hover{border-color:var(--accent)}
  button.danger{background:transparent;border:1px solid #7f1d1d;color:#fca5a5}
  button.small{padding:5px 10px;font-size:12px}
  .pill{display:inline-flex;align-items:center;gap:6px;border-radius:999px;padding:2px 10px;font-size:12px;border:1px solid var(--border);background:var(--panel2)}
  .pill.ok{color:#86efac;border-color:#14532d}
  .pill.warn{color:#fcd34d;border-color:#78350f}
  .pill.bad{color:#fca5a5;border-color:#7f1d1d}
  table{width:100%;border-collapse:collapse;font-size:13px}
  th,td{padding:8px 8px;border-bottom:1px solid var(--border);text-align:left;vertical-align:middle}
  th{color:var(--muted);font-weight:500;font-size:12px}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px}
  .kv{display:flex;gap:6px;flex-wrap:wrap;font-size:13px}
  .kv b{color:var(--muted);font-weight:500}
  .bar{height:6px;background:#1a2440;border-radius:999px;overflow:hidden;margin-top:8px}
  .bar i{display:block;height:100%;width:0;background:var(--accent);transition:width .2s}
  .toast{position:fixed;right:18px;bottom:18px;background:#1e293b;border:1px solid var(--border);padding:10px 14px;border-radius:10px;opacity:0;transform:translateY(8px);transition:.2s;pointer-events:none;max-width:340px}
  .toast.show{opacity:1;transform:none}
  .mono{font-family:ui-monospace,Consolas,monospace;font-size:12px}
  .empty{padding:14px;color:var(--muted);font-size:13px}
  a{color:var(--accent2)}
</style>
</head>
<body>
<div class="wrap">
  <header>
    <div>
      <h1>Stream<span>X</span> 本地 Agent</h1>
      <div class="muted">版本 v${AGENT_VERSION} · 本地地址 127.0.0.1 · 仅出站连接云端，视频默认只保存在本机</div>
    </div>
    <div class="row">
      <span id="status-pill" class="pill">加载中…</span>
      <button class="ghost small" id="refresh-btn">刷新</button>
    </div>
  </header>

  <div class="card" id="pair-card">
    <h2>设备配对</h2>
    <div id="pair-body" class="muted">加载中…</div>
  </div>

  <div class="card">
    <h2>运行环境</h2>
    <div id="runtime-body" class="grid"></div>
  </div>

  <div class="card">
    <h2>上传视频（保存到本机）</h2>
    <div class="row" style="align-items:flex-end">
      <label class="grow">标题<input id="up-title" maxlength="300" placeholder="视频标题" /></label>
      <label class="grow">文件<input id="up-file" type="file" accept="video/*" /></label>
      <button id="up-btn">上传到本机</button>
    </div>
    <label style="margin-top:10px">描述<textarea id="up-desc" maxlength="10000" placeholder="可选，用于平台描述的默认内容"></textarea></label>
    <div class="bar"><i id="up-bar"></i></div>
    <div id="up-status" class="muted" style="margin-top:6px;font-size:12px"></div>
  </div>

  <div class="card">
    <h2>本机视频内容</h2>
    <div id="contents-body" class="muted">加载中…</div>
  </div>

  <div class="card">
    <h2>账号环境（每账号独立 Chrome 用户目录）</h2>
    <div id="envs-body" class="muted">加载中…</div>
  </div>

  <div class="muted" style="font-size:12px">
    控制台：<a id="console-link" href="https://streamx.cc.cd/console/" target="_blank" rel="noreferrer">https://streamx.cc.cd/console/</a>
    · 使用指南：<a href="https://streamx.cc.cd/guide" target="_blank" rel="noreferrer">https://streamx.cc.cd/guide</a>
  </div>
</div>
<div class="toast" id="toast"></div>
<script>
const $ = (id) => document.getElementById(id);
let lastStatus = null;
let toastTimer = 0;
function toast(msg, duration) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), duration || 3200);
}
function esc(v) {
  return String(v == null ? '' : v).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
function fmtSize(n) {
  n = Number(n) || 0;
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1024 / 1024).toFixed(1) + ' MB';
  return (n / 1024 / 1024 / 1024).toFixed(2) + ' GB';
}
function fmtTime(t) {
  if (!t) return '-';
  const d = new Date(t);
  return isNaN(d.getTime()) ? '-' : d.toLocaleString('zh-CN', { hour12: false });
}
async function localFetch(path, options = {}) {
  const headers = { 'x-streamx-local': '1', ...(options.headers || {}) };
  const res = await fetch(path, { ...options, headers });
  const data = await res.json().catch(() => null);
  if (!res.ok) throw new Error((data && data.message) || ('请求失败（' + res.status + '）'));
  return data;
}
const PLATFORM_LABELS = ${JSON.stringify(PLATFORM_LABELS)};

let pairView = '';
function renderPair(status) {
  const body = $('pair-body');
  const pill = $('status-pill');
  if (status.paired) {
    pill.className = 'pill ok';
    pill.textContent = '已配对';
    if (pairView === 'paired') return;
    pairView = 'paired';
    body.innerHTML =
      '<div class="kv" style="margin-bottom:10px">' +
      '<span><b>设备：</b>' + esc(status.deviceName || status.deviceId) + '</span>' +
      '<span><b>设备 ID：</b><span class="mono">' + esc(status.deviceId) + '</span></span>' +
      '<span><b>云端：</b>' + esc(status.cloudUrl) + '</span>' +
      '</div>' +
      '<div class="row"><button class="ghost small" id="unpair-btn">解除配对</button>' +
      '<span class="muted" style="font-size:12px">在控制台「设备」页可生成配对码，或用命令行重新启动 Agent 后输入新配对码。</span></div>';
    const un = $('unpair-btn');
    if (un) un.onclick = async () => {
      if (!confirm('确定解除设备配对吗？本地视频与环境目录会保留。')) return;
      try { await localFetch('/local/unpair', { method: 'POST' }); toast('已解除配对'); refresh(); }
      catch (e) { toast(e.message); }
    };
    return;
  }
  pill.className = 'pill warn';
  pill.textContent = '未配对';
  if (pairView === 'form' && $('pair-code')) return;
  pairView = 'form';
  body.innerHTML =
    '<div class="row" style="align-items:flex-end">' +
    '<label style="flex:0 0 170px">配对码<input id="pair-code" placeholder="XXXX-XXXX" autocomplete="off" /></label>' +
    '<label class="grow">设备名称<input id="pair-name" maxlength="60" placeholder="例如：工作室电脑" /></label>' +
    '<button id="pair-btn">配对</button>' +
    '</div>' +
    '<div class="muted" style="margin-top:8px;font-size:12px">在控制台「设备」页点击「添加设备」生成一次性配对码，10 分钟内有效。</div>' +
    '<div id="pair-error" style="margin-top:8px;font-size:12px;color:var(--danger);display:none"></div>';
  const btn = $('pair-btn');
  if (btn) btn.onclick = async () => {
    const code = ($('pair-code').value || '').trim();
    const name = ($('pair-name').value || '').trim();
    const errEl = $('pair-error');
    if (!code) return toast('请输入配对码');
    if (errEl) { errEl.style.display = 'none'; errEl.textContent = ''; }
    btn.disabled = true;
    try {
      await localFetch('/local/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, name }) });
      toast('配对成功');
      refresh();
    } catch (e) {
      const message = e.message || '配对失败';
      if (errEl) { errEl.textContent = message; errEl.style.display = 'block'; }
      toast(message, 8000);
      btn.disabled = false;
    }
  };
}

function renderRuntime(status) {
  const chrome = status.chrome || {};
  const ext = status.extension || {};
  const installing = status.installing || {};
  const parts = [];
  parts.push(
    '<div class="card" style="background:var(--panel2)">' +
    '<h2>Chrome for Testing</h2>' +
    '<div class="row"><span class="pill ' + (chrome.installed ? 'ok' : 'warn') + '">' + (chrome.installed ? '已安装 v' + esc(chrome.version) : '未安装') + '</span>' +
    (chrome.installed ? '' : '<button class="small" id="install-chrome-btn"' + (installing.chrome ? ' disabled' : '') + '>' + (installing.chrome ? '下载中…' : '下载固定版本') + '</button>') +
    '</div>' +
    (installing.chrome ? '<div class="muted" style="font-size:12px;margin-top:8px">' + esc(installing.chrome.stage || '') + ' ' + (installing.chrome.percent || 0) + '%</div>' : '') +
    (chrome.path ? '<div class="mono muted" style="margin-top:8px;word-break:break-all">' + esc(chrome.path) + '</div>' : '') +
    '</div>'
  );
  parts.push(
    '<div class="card" style="background:var(--panel2)">' +
    '<h2>浏览器扩展</h2>' +
    '<div class="row"><span class="pill ' + (ext.installed ? 'ok' : 'warn') + '">' + (ext.installed ? '已就绪 v' + esc(ext.version) : '未安装') + '</span>' +
    '<button class="small ghost" id="install-ext-btn">重新获取</button></div>' +
    (ext.path ? '<div class="mono muted" style="margin-top:8px;word-break:break-all">' + esc(ext.path) + '</div>' : '') +
    '</div>'
  );
  $('runtime-body').innerHTML = parts.join('');
  const ic = $('install-chrome-btn');
  if (ic) ic.onclick = async () => {
    try { await localFetch('/local/install/chrome', { method: 'POST' }); toast('开始下载 Chrome for Testing'); refresh(); }
    catch (e) { toast(e.message); }
  };
  const ie = $('install-ext-btn');
  if (ie) ie.onclick = async () => {
    try { await localFetch('/local/install/extension', { method: 'POST' }); toast('开始获取扩展'); refresh(); }
    catch (e) { toast(e.message); }
  };
}

function renderContents(status) {
  const list = status.contents || [];
  const body = $('contents-body');
  if (!list.length) { body.innerHTML = '<div class="empty">还没有上传视频。配对后在控制台「视频内容」页或本页上传，视频只保存在本机。</div>'; return; }
  body.innerHTML =
    '<table><thead><tr><th>标题</th><th>文件</th><th>大小</th><th>中转状态</th><th>上传时间</th><th>操作</th></tr></thead><tbody>' +
    list.map((c) =>
      '<tr>' +
      '<td>' + esc(c.title) + '</td>' +
      '<td class="mono">' + esc(c.filename) + '</td>' +
      '<td>' + fmtSize(c.size) + '</td>' +
      '<td>' + esc(c.relayStatus || 'NONE') + '</td>' +
      '<td>' + fmtTime(c.createdAt) + '</td>' +
      '<td><div class="row" style="gap:6px">' +
      '<button class="small ghost" data-relay="' + esc(c.id) + '">临时中转</button>' +
      '<button class="small ghost" data-cleanup="' + esc(c.id) + '">清理中转</button>' +
      '<button class="small danger" data-del="' + esc(c.id) + '">删除</button>' +
      '</div></td>' +
      '</tr>'
    ).join('') +
    '</tbody></table>';
  body.querySelectorAll('[data-relay]').forEach((b) => {
    b.onclick = async () => {
      b.disabled = true;
      toast('正在分片上传到云端临时中转…');
      try { const r = await localFetch('/local/contents/' + encodeURIComponent(b.dataset.relay) + '/relay', { method: 'POST' }); toast(r.message || '中转已就绪'); refresh(); }
      catch (e) { toast(e.message); b.disabled = false; }
    };
  });
  body.querySelectorAll('[data-cleanup]').forEach((b) => {
    b.onclick = async () => {
      try { const r = await localFetch('/local/contents/' + encodeURIComponent(b.dataset.cleanup) + '/relay/cleanup', { method: 'POST' }); toast(r.message || '已清理'); refresh(); }
      catch (e) { toast(e.message); }
    };
  });
  body.querySelectorAll('[data-del]').forEach((b) => {
    b.onclick = async () => {
      if (!confirm('确定删除本机该视频文件吗？')) return;
      try { await localFetch('/local/contents/' + encodeURIComponent(b.dataset.del), { method: 'DELETE' }); toast('已删除'); refresh(); }
      catch (e) { toast(e.message); }
    };
  });
}

function renderEnvs(status) {
  const envs = status.environments || [];
  const body = $('envs-body');
  if (!envs.length) { body.innerHTML = '<div class="empty">还没有账号环境。在控制台绑定账号后，Agent 会自动创建独立 Chrome 环境。</div>'; return; }
  body.innerHTML =
    '<table><thead><tr><th>平台</th><th>账号 / 标签</th><th>状态</th><th>最近活动</th><th>环境 ID</th></tr></thead><tbody>' +
    envs.map((e) =>
      '<tr>' +
      '<td>' + esc(PLATFORM_LABELS[e.platform] || e.platform || '-') + '</td>' +
      '<td>' + esc(e.label || '-') + '<div class="mono muted">' + esc(e.accountId || '') + '</div></td>' +
      '<td>' + (e.running ? '<span class="pill ok">运行中</span>' : '<span class="pill">已关闭</span>') + '</td>' +
      '<td>' + fmtTime(e.lastUsedAt) + '</td>' +
      '<td class="mono">' + esc(e.envId) + '</td>' +
      '</tr>'
    ).join('') +
    '</tbody></table>';
}

async function refresh() {
  try {
    const status = await fetch('/local/status').then((r) => r.json());
    lastStatus = status;
    renderPair(status);
    renderRuntime(status);
    renderContents(status);
    renderEnvs(status);
  } catch (e) {
    $('status-pill').className = 'pill bad';
    $('status-pill').textContent = 'Agent 未连接';
  }
}

$('refresh-btn').onclick = refresh;

$('up-btn').onclick = () => {
  const file = $('up-file').files && $('up-file').files[0];
  if (!file) return toast('请选择视频文件');
  if (!lastStatus || !lastStatus.paired) return toast('请先配对设备');
  const title = ($('up-title').value || '').trim() || file.name.replace(/\\.[^.]+$/, '');
  const desc = $('up-desc').value || '';
  const params = new URLSearchParams({ title, description: desc, filename: file.name, mime: file.type || 'application/octet-stream' });
  const xhr = new XMLHttpRequest();
  const btn = $('up-btn');
  btn.disabled = true;
  $('up-bar').style.width = '0%';
  $('up-status').textContent = '正在上传到本地 Agent…';
  xhr.open('POST', '/local/contents?' + params.toString());
  xhr.setRequestHeader('x-streamx-local', '1');
  xhr.setRequestHeader('content-type', file.type || 'application/octet-stream');
  xhr.upload.onprogress = (ev) => {
    if (ev.lengthComputable) {
      const pct = Math.round((ev.loaded / ev.total) * 100);
      $('up-bar').style.width = pct + '%';
      $('up-status').textContent = '正在上传到本地 Agent… ' + pct + '%';
    }
  };
  xhr.onload = () => {
    btn.disabled = false;
    let data = null;
    try { data = JSON.parse(xhr.responseText); } catch {}
    if (xhr.status >= 200 && xhr.status < 300) {
      $('up-bar').style.width = '100%';
      $('up-status').textContent = '已上传并登记：' + (data && data.content ? data.content.title : '');
      toast('视频已上传到本机');
      $('up-file').value = '';
      $('up-title').value = '';
      $('up-desc').value = '';
      refresh();
    } else {
      $('up-status').textContent = '';
      toast((data && data.message) || ('上传失败（' + xhr.status + '）'));
    }
  };
  xhr.onerror = () => { btn.disabled = false; $('up-status').textContent = ''; toast('上传失败：无法连接本地 Agent'); };
  xhr.send(file);
};

refresh();
setInterval(refresh, 2500);
</script>
</body>
</html>`;
}
