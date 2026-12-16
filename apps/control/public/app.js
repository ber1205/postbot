/* PostBot Local 控制台（原生 JS，无构建依赖） */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  profiles: [],
  accounts: [],
  contents: [],
  batches: [],
  jobs: [],
  online: false,
};

const PLATFORM_LABEL = {
  youtube: 'YouTube',
  facebook: 'Facebook',
  instagram: 'Instagram',
  tiktok: 'TikTok',
};
const JOB_STATUS_LABEL = {
  PENDING: '排队中',
  ASSIGNED: '已分配',
  OPENING: '打开页面',
  UPLOADING: '上传中',
  FILLING: '填写中',
  SUBMITTING: '提交中',
  VERIFYING: '校验中',
  SUCCESS: '成功',
  FAILED: '失败',
  NEEDS_MANUAL: '待人工确认',
  NEEDS_LOGIN: '需登录',
  UNVERIFIED: '未确认',
  CANCELLED: '已取消',
};
const BATCH_STATUS_LABEL = {
  DRAFT: '草稿',
  QUEUED: '排队中',
  RUNNING: '执行中',
  PAUSED: '已暂停',
  COMPLETED: '已完成',
  PARTIAL_FAILED: '部分失败',
  FAILED: '失败',
  CANCELLED: '已取消',
};
const ACCOUNT_STATUS_LABEL = {
  UNKNOWN: '未检测',
  CHECKING: '检测中',
  ONLINE: '已登录',
  NEEDS_LOGIN: '需要登录',
  CHECK_FAILED: '检测失败',
  OFFLINE: '离线',
};
const PROFILE_STATUS_LABEL = {
  OFFLINE: '浏览器未启动',
  STARTING: '启动中',
  RUNNING: '浏览器已启动',
  DISABLED: '已禁用',
};

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '-');
const fmtSize = (bytes) => {
  if (!bytes) return '-';
  const mb = bytes / 1024 / 1024;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`;
};

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');

const platformLabel = (p) => PLATFORM_LABEL[p] || p || '-';
const jobStatusLabel = (s) => JOB_STATUS_LABEL[s] || s || '-';
const batchStatusLabel = (s) => BATCH_STATUS_LABEL[s] || s || '-';
const accountStatusLabel = (s) => ACCOUNT_STATUS_LABEL[s] || s || '-';
const profileStatusLabel = (s) => PROFILE_STATUS_LABEL[s] || s || '-';

async function api(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.body && typeof options.body === 'string') {
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(path, { ...options, headers });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data?.message || `HTTP ${res.status}`;
    throw Object.assign(new Error(message), { code: data?.code, status: res.status });
  }
  return data;
}

function setServer(online) {
  state.online = online;
  $('#server-dot').className = `dot ${online ? 'online' : 'offline'}`;
  $('#server-text').textContent = online ? '控制面已连接' : '控制面未连接';
}

function renderIfChanged(host, html) {
  if (host.__html === html) return false;
  host.__html = html;
  host.innerHTML = html;
  return true;
}

function renderEvidenceItems(evidencePathPrefix, items) {
  if (!items || !items.length) {
    return '<p class="muted">暂无截图/文件证据</p>';
  }
  return `<div class="evidence-grid">${items
    .map((ev) => {
      const raw = `/${evidencePathPrefix}/${encodeURIComponent(ev.id)}/raw`;
      const mime = ev.mime || '';
      const label = `${ev.type || '证据'} · ${fmtSize(ev.size)} · ${fmtTime(ev.created_at)}`;
      if (mime.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(ev.path || '')) {
        return `<a class="ev-item" href="${raw}" target="_blank" rel="noopener" title="${esc(label)}">
          <img src="${raw}" loading="lazy" alt="${esc(ev.type || 'evidence')}" />
          <span>${esc(label)}</span>
        </a>`;
      }
      return `<a class="ev-item file" href="${raw}" target="_blank" rel="noopener">${esc(label)}</a>`;
    })
    .join('')}</div>`;
}

// ---------------- Profiles / Accounts ----------------

async function loadProfiles() {
  const [profiles, accounts] = await Promise.all([api('/api/profiles'), api('/api/accounts')]);
  state.profiles = profiles.items || [];
  state.accounts = accounts.items || [];
  renderProfiles();
  renderProfileOptions();
}

function renderProfiles() {
  const host = $('#profiles');
  if (!state.profiles.length) {
    renderIfChanged(host, '<p class="muted">暂无 Profile，请点击右上角「新建 Profile」。</p>');
    return;
  }
  const html = state.profiles
    .map((p) => {
      const accounts = state.accounts.filter((a) => a.profile_id === p.id);
      const rows = accounts.length
        ? accounts
            .map(
              (a) => `
            <div class="account-row">
              <div class="account-left">
                <span class="platform-name">${esc(platformLabel(a.platform))}</span>
                <span class="badge ${esc(a.status)}" title="${esc(a.last_error || '')}">${esc(
                accountStatusLabel(a.status)
              )}</span>
                <span class="muted">${esc(a.display_name || a.target_name || '')}</span>
                ${
                  a.last_error
                    ? `<span class="muted small" title="${esc(a.last_error)}">${esc(
                        String(a.last_error).slice(0, 50)
                      )}</span>`
                    : ''
                }
              </div>
              <div class="row-actions">
                <button class="btn small ghost" data-act="account-evidence" data-id="${esc(a.id)}" title="查看最近一次检测结果与截图">详情</button>
                <button class="btn small" data-act="account-check" data-id="${esc(a.id)}" ${
                a.status === 'CHECKING' || p.status === 'DISABLED' ? 'disabled' : ''
              }>${a.status === 'CHECKING' ? '检测中…' : '检测登录'}</button>
              </div>
            </div>`
            )
            .join('')
        : '<p class="muted small">该 Profile 暂无账号</p>';

      const browserRunning = p.status === 'RUNNING' || p.status === 'STARTING';
      const daily = p.daily_limit > 0 ? `${p.today_sent ?? 0}/${p.daily_limit}` : `${p.today_sent ?? 0}（不限）`;
      return `
      <div class="profile-card ${p.status === 'DISABLED' ? 'disabled' : ''}">
        <div class="profile-top">
          <div class="profile-name">
            Profile ${esc(p.name)}
            <span class="badge ${esc(p.status)}">${esc(profileStatusLabel(p.status))}</span>
            <span class="badge ${p.agent_online ? 'ONLINE' : 'OFFLINE'}">Agent ${
        p.agent_online ? '在线' : '离线'
      }</span>
          </div>
          <div class="row-actions">
            <button class="btn small ghost" data-act="profile-edit" data-id="${esc(p.id)}">设置</button>
            <button class="btn small" data-act="profile-browser" data-id="${esc(p.id)}" data-op="${
        browserRunning ? 'close' : 'launch'
      }" ${p.status === 'DISABLED' ? 'disabled' : ''}>${browserRunning ? '关闭浏览器' : '启动浏览器'}</button>
          </div>
        </div>
        <div class="token-row">
          <code title="${esc(p.token || '')}">Token: ${esc(p.token || '未设置')}</code>
          <button class="btn small" data-act="copy" data-value="${esc(p.token || '')}">复制</button>
        </div>
        <div class="meta-grid">
          <span>待执行 <b>${p.pending_jobs ?? 0}</b></span>
          <span>今日已发 <b>${esc(daily)}</b></span>
          <span>并发 <b>${p.concurrency ?? 1}</b></span>
          <span>账号 <b>${p.account_count ?? accounts.length}</b></span>
        </div>
        ${
          p.agent_online
            ? `<div class="muted small">扩展 ${esc(
                p.extension_version || 'unknown'
              )} · 实例 ${esc((p.agent_instance || '').slice(0, 8))} · 最近心跳 ${esc(
                p.agent_last_seen ? new Date(p.agent_last_seen).toLocaleTimeString('zh-CN', { hour12: false }) : '-'
              )}</div>`
            : `<div class="muted small">扩展未连接：请在该 Profile 对应的浏览器中加载扩展、填写 Token 并点击「保存并连接」；若提示实例冲突，请关闭重复打开的浏览器窗口。</div>`
        }
        <div class="accounts">${rows}</div>
      </div>`;
    })
    .join('');
  renderIfChanged(host, html);
}

function renderProfileOptions() {
  const host = $('#profile-options');
  const enabled = state.profiles.filter((p) => p.status !== 'DISABLED');
  if (!enabled.length) {
    renderIfChanged(host, '<span class="muted">请先创建并启用 Profile</span>');
    return;
  }
  // 首次渲染默认全选，之后保留用户的勾选
  if (!host.dataset.initialized) {
    host.dataset.initialized = '1';
    host.__html = '';
  }
  const checked = new Set($$('input[name="profile"]:checked', host).map((el) => el.value));
  if (!host.__renderedOnce) {
    enabled.forEach((p) => checked.add(p.id));
    host.__renderedOnce = true;
  }
  const value = enabled.map((p) => `${p.id}:${p.name}`).join(',');
  if (host.dataset.value === value) return;
  host.dataset.value = value;
  const optionHtml = enabled
    .map(
      (p) =>
        `<label class="chip"><input type="checkbox" name="profile" value="${esc(p.id)}" ${
          checked.has(p.id) ? 'checked' : ''
        } /> ${esc(p.name)} (${esc(p.id)})</label>`
    )
    .join('');
  host.__html = optionHtml;
  host.innerHTML = optionHtml;
}

// ---------------- Contents ----------------

async function loadContents() {
  const data = await api('/api/contents');
  state.contents = data.items || [];
  renderContents();
  renderContentOptions();
}

function renderContents() {
  $('#content-count').textContent = `共 ${state.contents.length} 条`;
  const host = $('#contents');
  if (!state.contents.length) {
    renderIfChanged(host, '<p class="muted" style="margin-top:12px">暂无内容，请先上传视频。</p>');
    return;
  }
  const html = `
    <div class="table-wrap" style="margin-top:12px">
      <table>
        <thead><tr><th>标题</th><th>大小</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
        <tbody>
          ${state.contents
            .map(
              (c) => `<tr>
                <td title="${esc(c.description || '')}">${esc(c.title)}</td>
                <td>${fmtSize(c.video_size)}</td>
                <td><span class="badge ${c.status === 'READY' ? 'ONLINE' : 'UNKNOWN'}">${esc(
                c.status === 'READY' ? '就绪' : c.status
              )}</span></td>
                <td>${fmtTime(c.created_at)}</td>
                <td><button class="btn small danger" data-act="content-delete" data-id="${esc(
                  c.id
                )}">删除</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;
  renderIfChanged(host, html);
}

function renderContentOptions() {
  const host = $('#content-options');
  if (!state.contents.length) {
    renderIfChanged(host, '<span class="muted">请先上传内容</span>');
    return;
  }
  const checked = new Set($$('input[name="content"]:checked', host).map((el) => el.value));
  const first = !host.dataset.initialized;
  if (first) host.dataset.initialized = '1';
  const key = state.contents.map((c) => `${c.id}:${c.title}`).join('|');
  if (host.dataset.key === key) return;
  host.dataset.key = key;
  const html = state.contents
    .map(
      (c) =>
        `<label class="chip"><input type="checkbox" name="content" value="${esc(c.id)}" ${
          first || checked.has(c.id) ? 'checked' : ''
        } /> ${esc(c.title)}</label>`
    )
    .join('');
  host.__html = html;
  host.innerHTML = html;
}

function uploadWithProgress(formData, onProgress) {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/contents');
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else
        reject(
          Object.assign(new Error(data?.message || `HTTP ${xhr.status}`), {
            code: data?.code,
            status: xhr.status,
          })
        );
    };
    xhr.onerror = () => reject(new Error('网络错误，上传失败'));
    xhr.send(formData);
  });
}

// ---------------- Batch ----------------

async function loadBatches() {
  const data = await api('/api/batches');
  state.batches = data.items || [];
  renderBatches();
}

function renderBatches() {
  const host = $('#batches-body');
  $('#batch-count').textContent = `共 ${state.batches.length} 个批次`;
  if (!state.batches.length) {
    renderIfChanged(host, '<tr><td colspan="7" class="muted">暂无批次</td></tr>');
    return;
  }
  const html = state.batches
    .map((b) => {
      const active = ['DRAFT', 'QUEUED', 'RUNNING', 'PAUSED'].includes(b.status);
      const canStart = ['DRAFT', 'QUEUED', 'PAUSED'].includes(b.status);
      const canPause = ['QUEUED', 'RUNNING'].includes(b.status);
      const canCancel = active;
      return `<tr>
        <td>${fmtTime(b.created_at)}</td>
        <td>${esc(b.name)}</td>
        <td><span class="badge ${esc(b.status)}">${esc(batchStatusLabel(b.status))}</span></td>
        <td>${b.success_jobs ?? 0}/${b.total_jobs ?? 0}</td>
        <td>${b.success_jobs ?? 0}</td>
        <td>${b.failed_jobs ?? 0}</td>
        <td class="row-actions">
          ${
            canStart
              ? `<button class="btn small primary" data-act="batch-op" data-id="${esc(b.id)}" data-op="resume">${
                  b.status === 'PAUSED' ? '继续' : '启动'
                }</button>`
              : ''
          }
          ${canPause ? `<button class="btn small" data-act="batch-op" data-id="${esc(b.id)}" data-op="pause">暂停</button>` : ''}
          ${canCancel ? `<button class="btn small danger" data-act="batch-op" data-id="${esc(b.id)}" data-op="cancel">取消</button>` : ''}
          ${
            ['COMPLETED', 'PARTIAL_FAILED', 'FAILED'].includes(b.status)
              ? `<span class="muted small">已结束，可在下方重试失败任务</span>`
              : ''
          }
          ${b.status === 'CANCELLED' ? '<span class="muted small">已取消</span>' : ''}
        </td>
      </tr>`;
    })
    .join('');
  renderIfChanged(host, html);
}

// ---------------- Jobs ----------------

async function loadJobs() {
  const status = $('#job-filter').value;
  const data = await api(`/api/jobs${status ? `?status=${encodeURIComponent(status)}` : ''}`);
  state.jobs = data.items || [];
  renderJobs();
}

function renderJobs() {
  const host = $('#jobs-body');
  if (!state.jobs.length) {
    renderIfChanged(host, '<tr><td colspan="9" class="muted">暂无任务</td></tr>');
    return;
  }
  const html = state.jobs
    .map((job) => {
      const terminal = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'].includes(
        job.status
      );
      const retryable = terminal && job.status !== 'SUCCESS' && job.status !== 'CANCELLED';
      const manualResolvable = ['NEEDS_MANUAL', 'UNVERIFIED'].includes(job.status);
      const result = job.result_url
        ? `<a class="result-link" href="${esc(job.result_url)}" target="_blank" rel="noopener" title="${esc(
            job.result_url
          )}">查看发布结果</a>`
        : '';
      const error = job.error_code
        ? `<span class="err-text" title="${esc(job.error_message || '')}">${esc(job.error_code)}${
            job.error_message ? ` · ${esc(String(job.error_message).slice(0, 40))}` : ''
          }</span>`
        : '';
      return `<tr>
        <td>${fmtTime(job.created_at)}</td>
        <td title="${esc(job.content_title || '')}">${esc(job.content_title || job.content_id.slice(0, 8))}</td>
        <td>${esc(platformLabel(job.platform))}</td>
        <td>${esc(job.profile_id)}</td>
        <td>${esc(job.account_name || '-')}</td>
        <td><span class="badge ${esc(job.status)}">${esc(jobStatusLabel(job.status))}</span></td>
        <td>${job.attempts}/${job.max_attempts}</td>
        <td class="result-cell">${result}${error}</td>
        <td class="row-actions">
          <button class="btn small" data-act="job-log" data-id="${esc(job.id)}">日志${
        job.evidence_count ? `(${job.evidence_count})` : ''
      }</button>
          ${retryable ? `<button class="btn small" data-act="job-retry" data-id="${esc(job.id)}">重试</button>` : ''}
          ${
            manualResolvable
              ? `<button class="btn small" data-act="job-resolve" data-id="${esc(job.id)}" data-result="SUCCESS">人工通过</button>
                 <button class="btn small danger" data-act="job-resolve" data-id="${esc(job.id)}" data-result="FAILED">人工失败</button>`
              : ''
          }
        </td>
      </tr>`;
    })
    .join('');
  renderIfChanged(host, html);
}

async function showLogs(jobId) {
  const dialog = $('#log-dialog');
  const body = $('#log-content');
  $('#log-title').textContent = `任务日志 · ${jobId.slice(0, 8)}`;
  body.innerHTML = '<p class="muted">加载中…</p>';
  if (!dialog.open) dialog.showModal();
  try {
    const [logs, evidence, job] = await Promise.all([
      api(`/api/jobs/${jobId}/logs`),
      api(`/api/jobs/${jobId}/evidence`).catch(() => ({ items: [] })),
      api(`/api/jobs/${jobId}`).catch(() => null),
    ]);
    const lines = (logs.items || []).map((log) => {
      const level = log.level || 'INFO';
      return `<span class="log-line"><span class="t">${fmtTime(log.created_at)}</span><span class="lvl ${esc(
        level
      )}">${esc(level)}</span><span class="step">${esc(log.step || '')}</span>${esc(log.message)}</span>`;
    });
    let html = '';
    if (job) {
      html += `<div class="detail-block"><b>状态：</b>${esc(jobStatusLabel(job.status))} · <b>平台：</b>${esc(
        platformLabel(job.platform)
      )} · <b>Profile：</b>${esc(job.profile_id)}`;
      if (job.result_url) {
        html += ` · <a class="result-link" href="${esc(job.result_url)}" target="_blank" rel="noopener">查看发布结果</a>`;
      }
      if (job.error_message) {
        html += `<div class="err-text">${esc(job.error_code || '')} · ${esc(job.error_message)}</div>`;
      }
      html += '</div>';
    }
    html += lines.length ? `<div class="log-lines">${lines.join('')}</div>` : '<p class="muted">暂无日志</p>';
    html += `<h4 class="detail-title">截图 / 文件证据（${evidence.items?.length || 0}）</h4>`;
    html += renderEvidenceItems('api/evidence', evidence.items || []);
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = `<p class="err-text">加载日志失败：${esc(e.message)}</p>`;
  }
}

async function showAccountEvidence(accountId) {
  const dialog = $('#evidence-dialog');
  const body = $('#evidence-content');
  const account = state.accounts.find((a) => a.id === accountId);
  $('#evidence-title').textContent = `检测详情 · ${platformLabel(account?.platform)} · ${accountId}`;
  body.innerHTML = '<p class="muted">加载中…</p>';
  if (!dialog.open) dialog.showModal();
  try {
    const data = await api(`/api/accounts/${encodeURIComponent(accountId)}/evidence`);
    if (!data.check) {
      body.innerHTML = '<p class="muted">该账号尚未执行过登录检测。</p>';
      return;
    }
    const check = data.check;
    let html = `<div class="detail-block">
      <b>检测状态：</b>${esc(check.status)} ${check.error_code ? `· <span class="err-text">${esc(check.error_code)}</span>` : ''}
      <div><b>请求时间：</b>${fmtTime(check.requested_at)} · <b>完成时间：</b>${fmtTime(check.finished_at)} · <b>尝试：</b>${check.attempt ?? 0}/${check.max_attempts ?? '-'}</div>
      ${check.error_message ? `<div class="err-text">${esc(check.error_message)}</div>` : ''}
    </div>`;
    html += `<h4 class="detail-title">截图 / 文件证据（${data.evidences?.length || 0}）</h4>`;
    html += renderEvidenceItems('api/check-evidence', data.evidences || []);
    body.innerHTML = html;
  } catch (e) {
    body.innerHTML = `<p class="err-text">加载检测详情失败：${esc(e.message)}</p>`;
  }
}

// ---------------- Profile dialog ----------------

function field(form, name) {
  return form.elements.namedItem(name);
}

function openProfileDialog(mode, profileId) {
  const dialog = $('#profile-dialog');
  const form = $('#profile-form');
  const hint = $('#profile-hint');
  form.reset();
  hint.textContent = '';
  form.dataset.mode = mode;
  form.dataset.id = profileId || '';
  const create = mode === 'create';
  $('#profile-dialog-title').textContent = create ? '新建 Profile' : `编辑 Profile · ${profileId}`;
  $('#profile-id-row').hidden = !create;
  $('#profile-status-row').hidden = create;
  if (create) {
    field(form, 'concurrency').value = '1';
    field(form, 'daily_limit').value = '0';
  } else {
    const p = state.profiles.find((item) => item.id === profileId);
    if (!p) return;
    field(form, 'name').value = p.name || '';
    field(form, 'concurrency').value = p.concurrency ?? 1;
    field(form, 'daily_limit').value = p.daily_limit ?? 0;
    field(form, 'status').value = p.status === 'DISABLED' ? 'DISABLED' : 'OFFLINE';
    field(form, 'browser_path').value = p.browser_path || '';
  }
  if (!dialog.open) dialog.showModal();
}

// ---------------- Event delegation ----------------

document.addEventListener('click', async (event) => {
  const btn = event.target.closest('[data-act]');
  if (!btn) return;
  const act = btn.dataset.act;

  if (act === 'copy') {
    const value = btn.dataset.value || '';
    try {
      await navigator.clipboard.writeText(value);
      btn.textContent = '已复制';
      setTimeout(() => (btn.textContent = '复制'), 1200);
    } catch {
      alert(value);
    }
    return;
  }

  try {
    if (act === 'account-check') {
      btn.disabled = true;
      await api(`/api/accounts/${btn.dataset.id}/check`, { method: 'POST', body: '{}' });
      await loadProfiles();
    } else if (act === 'account-evidence') {
      await showAccountEvidence(btn.dataset.id);
    } else if (act === 'profile-browser') {
      btn.disabled = true;
      const result = await api(`/api/profiles/${btn.dataset.id}/${btn.dataset.op}`, {
        method: 'POST',
        body: '{}',
      });
      if (btn.dataset.op === 'launch' && result?.debugReady === false) {
        alert('浏览器已启动，但调试端口尚未就绪；如果窗口没有弹出，请检查浏览器路径或手动启动。');
      }
      await loadProfiles();
    } else if (act === 'profile-edit') {
      openProfileDialog('edit', btn.dataset.id);
    } else if (act === 'profile-create') {
      openProfileDialog('create');
    } else if (act === 'content-delete') {
      if (!confirm('确认删除该内容？已被任务引用的内容无法删除。')) return;
      btn.disabled = true;
      await api(`/api/contents/${btn.dataset.id}`, { method: 'DELETE' });
      await loadContents();
    } else if (act === 'batch-op') {
      btn.disabled = true;
      const op = btn.dataset.op;
      if (op === 'cancel' && !confirm('确认取消该批次？未开始的任务会被取消。')) {
        btn.disabled = false;
        return;
      }
      await api(`/api/batches/${btn.dataset.id}/${op}`, { method: 'POST', body: '{}' });
      await Promise.all([loadBatches(), loadJobs()]);
    } else if (act === 'job-log') {
      await showLogs(btn.dataset.id);
    } else if (act === 'job-retry') {
      btn.disabled = true;
      await api(`/api/jobs/${btn.dataset.id}/retry`, { method: 'POST', body: '{}' });
      await Promise.all([loadJobs(), loadBatches()]);
    } else if (act === 'job-resolve') {
      btn.disabled = true;
      await api(`/api/jobs/${btn.dataset.id}/manual-resolve`, {
        method: 'POST',
        body: JSON.stringify({ result: btn.dataset.result }),
      });
      await Promise.all([loadJobs(), loadBatches()]);
    }
  } catch (e) {
    alert(e.message || String(e));
    btn.disabled = false;
  }
});

// ---------------- Forms ----------------

$('#add-profile').addEventListener('click', () => openProfileDialog('create'));

$('#profile-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const hint = $('#profile-hint');
  const submit = form.querySelector('button[type="submit"]');
  const mode = form.dataset.mode;
  const payload = {
    name: field(form, 'name').value.trim(),
    concurrency: Number(field(form, 'concurrency').value),
    daily_limit: Number(field(form, 'daily_limit').value),
  };
  if (!payload.name) {
    hint.textContent = '请填写名称';
    return;
  }
  submit.disabled = true;
  hint.textContent = '保存中…';
  try {
    if (mode === 'create') {
      const id = field(form, 'id').value.trim();
      await api('/api/profiles', {
        method: 'POST',
        body: JSON.stringify({ ...payload, id: id || undefined }),
      });
      hint.textContent = '创建成功';
    } else {
      await api(`/api/profiles/${encodeURIComponent(form.dataset.id)}`, {
        method: 'PATCH',
        body: JSON.stringify({
          ...payload,
          status: field(form, 'status').value,
          browser_path: field(form, 'browser_path').value.trim() || null,
        }),
      });
    }
    $('#profile-dialog').close();
    await loadProfiles();
  } catch (e) {
    hint.textContent = `保存失败：${e.message}`;
  } finally {
    submit.disabled = false;
  }
});

$('#close-profile').addEventListener('click', () => $('#profile-dialog').close());
$('#cancel-profile').addEventListener('click', () => $('#profile-dialog').close());

$('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const hint = $('#upload-hint');
  const btn = form.querySelector('button[type="submit"]');
  const file = field(form, 'video').files[0];
  if (!file) return;
  if (file.size > 256 * 1024 * 1024) {
    hint.textContent = '视频超过 256MB，请先压缩。';
    return;
  }
  const body = new FormData();
  body.append('video', file);
  const title = field(form, 'title').value.trim();
  const description = field(form, 'description').value.trim();
  if (title) body.append('title', title);
  if (description) body.append('description', description);
  const cover = field(form, 'cover').files[0];
  if (cover) body.append('cover', cover);

  const progressWrap = $('#upload-progress-wrap');
  const progressBar = $('#upload-progress');
  progressWrap.hidden = false;
  progressBar.style.width = '0%';
  btn.disabled = true;
  hint.textContent = `上传中… ${fmtSize(file.size)}`;
  try {
    const result = await uploadWithProgress(body, (ratio) => {
      const pct = Math.round(ratio * 100);
      progressBar.style.width = `${pct}%`;
      hint.textContent = `上传中… ${pct}% · ${fmtSize(file.size)}`;
    });
    hint.textContent = `已上传：${result.title}`;
    progressBar.style.width = '100%';
    form.reset();
    await loadContents();
    setTimeout(() => {
      progressWrap.hidden = true;
    }, 800);
  } catch (e) {
    hint.textContent = `上传失败：${e.message}`;
    progressWrap.hidden = true;
  } finally {
    btn.disabled = false;
  }
});

$('#batch-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const hint = $('#batch-hint');
  const btn = form.querySelector('button[type="submit"]');
  const contentIds = $$('input[name="content"]:checked', form).map((el) => el.value);
  const platforms = $$('input[name="platform"]:checked', form).map((el) => el.value);
  const profileIds = $$('input[name="profile"]:checked', form).map((el) => el.value);

  if (!contentIds.length || !platforms.length || !profileIds.length) {
    hint.textContent = '请至少选择 1 个内容、1 个平台、1 个 Profile。';
    return;
  }

  btn.disabled = true;
  hint.textContent = '创建批次中…';
  try {
    const created = await api('/api/batches', {
      method: 'POST',
      body: JSON.stringify({
        name: field(form, 'name').value.trim() || undefined,
        contentIds,
        platforms,
        profileIds,
      }),
    });
    if (created.totalJobs > 0) {
      await api(`/api/batches/${created.batchId}/start`, { method: 'POST', body: '{}' });
    }
    const missing = created.missingTargets?.length
      ? `，${created.missingTargets.length} 个组合因账号缺失被跳过`
      : '';
    hint.textContent = created.totalJobs
      ? `已创建 ${created.totalJobs} 个任务${missing}，开始执行。`
      : `未创建任务${missing}。`;
    await Promise.all([loadJobs(), loadBatches(), loadProfiles()]);
  } catch (e) {
    hint.textContent = `创建失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

$('#close-log').addEventListener('click', () => $('#log-dialog').close());
$('#close-evidence').addEventListener('click', () => $('#evidence-dialog').close());
$('#job-filter').addEventListener('change', () => loadJobs().catch(() => {}));

// ---------------- 轮询 ----------------

async function refreshAll() {
  try {
    await Promise.all([loadProfiles(), loadJobs(), loadBatches()]);
    setServer(true);
  } catch {
    setServer(false);
    return;
  }
  try {
    await loadContents();
  } catch (e) {
    console.warn(e);
  }
}

$('#refresh-all').addEventListener('click', refreshAll);

refreshAll();
setInterval(async () => {
  try {
    await Promise.all([loadProfiles(), loadJobs(), loadBatches()]);
    setServer(true);
  } catch {
    setServer(false);
  }
}, 3000);
setInterval(() => {
  loadContents().catch(() => {});
}, 8000);
