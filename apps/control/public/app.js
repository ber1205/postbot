/* PostBot Local 控制台（Phase 0，原生 JS） */

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));

const state = {
  profiles: [],
  accounts: [],
  contents: [],
  jobs: [],
  online: false,
};

async function api(path, options = {}) {
  const res = await fetch(path, {
    headers: options.body ? { 'Content-Type': 'application/json' } : {},
    ...options,
  });
  if (res.status === 204) return null;
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const message = data?.message || `HTTP ${res.status}`;
    throw Object.assign(new Error(message), { code: data?.code, status: res.status });
  }
  return data;
}

const esc = (value) =>
  String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const fmtTime = (iso) => (iso ? new Date(iso).toLocaleString('zh-CN', { hour12: false }) : '-');
const fmtSize = (bytes) => {
  if (!bytes) return '-';
  const mb = bytes / 1024 / 1024;
  return mb >= 1 ? `${mb.toFixed(1)} MB` : `${(bytes / 1024).toFixed(0)} KB`;
};

function setServer(online) {
  state.online = online;
  $('#server-dot').className = `dot ${online ? 'online' : 'offline'}`;
  $('#server-text').textContent = online ? '控制面已连接' : '控制面未连接';
}

// ---------------- Profiles / Accounts ----------------

async function loadProfiles() {
  const [profiles, accounts] = await Promise.all([
    api('/api/profiles'),
    api('/api/accounts'),
  ]);
  state.profiles = profiles.items || [];
  state.accounts = accounts.items || [];
  renderProfiles();
}

function renderProfiles() {
  const host = $('#profiles');
  host.innerHTML = state.profiles
    .map((p) => {
      const accounts = state.accounts.filter((a) => a.profile_id === p.id);
      const rows = accounts
        .map(
          (a) => `
          <div class="account-row">
            <div class="account-left">
              <span>${esc(a.platform)}</span>
              <span class="badge ${esc(a.status)}">${esc(
                a.status === 'UNKNOWN' ? '未检测' : a.status
              )}</span>
              <span class="muted">${esc(a.display_name || a.target_name || '')}</span>
              ${
                a.last_error
                  ? `<span class="muted small" title="${esc(a.last_error)}">${esc(
                      a.last_error
                    ).slice(0, 60)}</span>`
                  : ''
              }
            </div>
            <button class="btn small" data-check="${esc(a.id)}" ${
              a.status === 'CHECKING' ? 'disabled' : ''
            }>${a.status === 'CHECKING' ? '检测中…' : '检测登录'}</button>
          </div>`
        )
        .join('');
      return `
      <div class="profile-card">
        <div class="profile-top">
          <div class="profile-name">
            Profile ${esc(p.name)}
            <span class="badge ${esc(p.status)}">${esc(p.status)}</span>
            <span class="badge ${p.agent_online ? 'ONLINE' : 'OFFLINE'}">Agent ${
              p.agent_online ? '在线' : '离线'
            }</span>
          </div>
          <div>
            <button class="btn small" data-profile="${esc(p.id)}" data-action="${
        p.status === 'OFFLINE' ? 'launch' : 'close'
      }">${p.status === 'OFFLINE' ? '启动浏览器' : '关闭浏览器'}</button>
          </div>
        </div>
        <div class="token-row">
          <code title="${esc(p.token || '')}">Token: ${esc(p.token || '未设置')}</code>
          <button class="btn small" data-copy="${esc(p.token || '')}">复制</button>
        </div>
        <div class="muted">待执行任务 ${p.pending_jobs ?? 0} · 账号 ${p.account_count ?? accounts.length}</div>
        ${
          p.agent_online
            ? `<div class="muted small">扩展 ${esc(
                p.extension_version || 'unknown'
              )} · 实例 ${esc((p.agent_instance || '').slice(0, 8))} · 心跳 ${esc(
                p.agent_last_seen ? new Date(p.agent_last_seen).toLocaleTimeString() : '-'
              )}</div>`
            : `<div class="muted small">扩展未连接：请在启动的浏览器中加载扩展，或关闭重复的浏览器实例</div>`
        }
        ${rows}
      </div>`;
    })
    .join('');

  $$('[data-check]', host).forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/accounts/${btn.dataset.check}/check`, { method: 'POST', body: '{}' });
        await loadProfiles();
      } catch (e) {
        alert(`体检请求失败：${e.message}`);
      } finally {
        btn.disabled = false;
      }
    })
  );

  $$('[data-profile]', host).forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/profiles/${btn.dataset.profile}/${btn.dataset.action}`, {
          method: 'POST',
          body: '{}',
        });
        await loadProfiles();
      } catch (e) {
        alert(e.message);
      } finally {
        btn.disabled = false;
      }
    })
  );

  $$('[data-copy]', host).forEach((btn) =>
    btn.addEventListener('click', async () => {
      try {
        await navigator.clipboard.writeText(btn.dataset.copy);
        btn.textContent = '已复制';
        setTimeout(() => (btn.textContent = '复制'), 1200);
      } catch {
        alert(btn.dataset.copy);
      }
    })
  );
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
    host.innerHTML = '<p class="muted">暂无内容，请先上传视频。</p>';
    return;
  }
  host.innerHTML = `
    <div class="table-wrap" style="margin-top:12px">
      <table>
        <thead><tr><th>标题</th><th>大小</th><th>状态</th><th>创建时间</th><th>操作</th></tr></thead>
        <tbody>
          ${state.contents
            .map(
              (c) => `<tr>
                <td title="${esc(c.description || '')}">${esc(c.title)}</td>
                <td>${fmtSize(c.video_size)}</td>
                <td><span class="badge ${esc(c.status)}">${esc(c.status)}</span></td>
                <td>${fmtTime(c.created_at)}</td>
                <td><button class="btn small danger" data-del-content="${esc(c.id)}">删除</button></td>
              </tr>`
            )
            .join('')}
        </tbody>
      </table>
    </div>`;

  $$('[data-del-content]', host).forEach((btn) =>
    btn.addEventListener('click', async () => {
      if (!confirm('删除该内容？已创建的任务不会删除。')) return;
      await api(`/api/contents/${btn.dataset.delContent}`, { method: 'DELETE' });
      await loadContents();
    })
  );
}

let lastContentKey = '';

function renderContentOptions() {
  const host = $('#content-options');
  const key = state.contents.map((c) => c.id).join(',');
  if (key === lastContentKey) return;
  lastContentKey = key;
  if (!state.contents.length) {
    host.innerHTML = '<span class="muted">请先上传内容</span>';
    return;
  }
  host.innerHTML = state.contents
    .map(
      (c) => `<label class="chip"><input type="checkbox" name="content" value="${esc(
        c.id
      )}" checked /> ${esc(c.title)}</label>`
    )
    .join('');
}

$('#upload-form').addEventListener('submit', async (event) => {
  event.preventDefault();
  const form = event.currentTarget;
  const hint = $('#upload-hint');
  const btn = form.querySelector('button[type="submit"]');
  const file = form.video.files[0];
  if (!file) return;
  if (file.size > 256 * 1024 * 1024) {
    hint.textContent = '视频超过 256MB，请先压缩。';
    return;
  }
  const body = new FormData();
  body.append('video', file);
  if (form.title.value.trim()) body.append('title', form.title.value.trim());
  if (form.description.value.trim()) body.append('description', form.description.value.trim());
  if (form.cover.files[0]) body.append('cover', form.cover.files[0]);

  btn.disabled = true;
  hint.textContent = `上传中… ${fmtSize(file.size)}`;
  try {
    const result = await fetch('/api/contents', { method: 'POST', body }).then(async (res) => {
      const data = await res.json().catch(() => null);
      if (!res.ok) throw new Error(data?.message || `HTTP ${res.status}`);
      return data;
    });
    hint.textContent = `已上传：${result.title}`;
    form.reset();
    await loadContents();
  } catch (e) {
    hint.textContent = `上传失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

// ---------------- Batch ----------------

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
        name: form.name.value.trim() || undefined,
        contentIds,
        platforms,
        profileIds,
        options: { autoPublish: form.autoPublish.checked },
      }),
    });
    await api(`/api/batches/${created.batchId}/start`, { method: 'POST', body: '{}' });
    const missing = created.missingTargets?.length
      ? `，${created.missingTargets.length} 个组合因账号缺失被跳过`
      : '';
    hint.textContent = `已创建 ${created.totalJobs} 个任务${missing}，开始执行。`;
    await Promise.all([loadJobs(), loadProfiles()]);
  } catch (e) {
    hint.textContent = `创建失败：${e.message}`;
  } finally {
    btn.disabled = false;
  }
});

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
    host.innerHTML = '<tr><td colspan="9" class="muted">暂无任务</td></tr>';
    return;
  }
  host.innerHTML = state.jobs
    .map((job) => {
      const terminal = ['SUCCESS', 'FAILED', 'NEEDS_MANUAL', 'NEEDS_LOGIN', 'UNVERIFIED', 'CANCELLED'].includes(
        job.status
      );
      return `<tr>
        <td>${fmtTime(job.created_at)}</td>
        <td>${esc(job.content_title || job.content_id.slice(0, 8))}</td>
        <td>${esc(job.platform)}</td>
        <td>${esc(job.profile_id)}</td>
        <td>${esc(job.account_name || '-')}</td>
        <td><span class="badge ${esc(job.status)}">${esc(job.status)}</span></td>
        <td>${job.attempts}/${job.max_attempts}</td>
        <td class="err" title="${esc(job.error_message || '')}">${esc(job.error_code || '')}</td>
        <td>
          <button class="btn small" data-log="${esc(job.id)}">日志</button>
          ${terminal && job.status !== 'SUCCESS' ? `<button class="btn small" data-retry="${esc(job.id)}">重试</button>` : ''}
        </td>
      </tr>`;
    })
    .join('');

  $$('[data-log]', host).forEach((btn) =>
    btn.addEventListener('click', () => showLogs(btn.dataset.log))
  );
  $$('[data-retry]', host).forEach((btn) =>
    btn.addEventListener('click', async () => {
      btn.disabled = true;
      try {
        await api(`/api/jobs/${btn.dataset.retry}/retry`, { method: 'POST', body: '{}' });
        await loadJobs();
      } catch (e) {
        alert(`重试失败：${e.message}`);
        btn.disabled = false;
      }
    })
  );
}

async function showLogs(jobId) {
  const dialog = $('#log-dialog');
  const pre = $('#log-content');
  pre.textContent = '加载中…';
  dialog.showModal();
  try {
    const [logs, evidence] = await Promise.all([
      api(`/api/jobs/${jobId}/logs`),
      api(`/api/jobs/${jobId}/evidence`).catch(() => ({ items: [] })),
    ]);
    const lines = (logs.items || []).map((log) => {
      const level = log.level || 'INFO';
      return `<span class="log-line"><span class="t">${fmtTime(log.created_at)}</span><span class="lvl ${esc(
        level
      )}">${esc(level)}</span><span class="step">${esc(log.step || '')}</span>${esc(log.message)}</span>`;
    });
    if (!lines.length) lines.push('<span class="muted">暂无日志</span>');
    if (evidence.items?.length) {
      lines.push(`<span class="muted">证据 ${evidence.items.length} 条：${esc(evidence.dir)}</span>`);
    }
    pre.innerHTML = lines.join('');
  } catch (e) {
    pre.textContent = `加载日志失败：${e.message}`;
  }
}

$('#close-log').addEventListener('click', () => $('#log-dialog').close());
$('#job-filter').addEventListener('change', loadJobs);

// ---------------- 刷新 ----------------

async function refreshAll() {
  try {
    await loadProfiles();
    setServer(true);
  } catch {
    setServer(false);
    return;
  }
  try {
    await Promise.all([loadContents(), loadJobs()]);
  } catch (e) {
    console.warn(e);
  }
}

$('#refresh-all').addEventListener('click', refreshAll);

refreshAll();
setInterval(async () => {
  try {
    await Promise.all([loadProfiles(), loadJobs()]);
    setServer(true);
  } catch {
    setServer(false);
  }
}, 3000);
setInterval(loadContents, 8000);
