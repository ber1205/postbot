import { request, downloadFile } from './net.js';

export class CloudError extends Error {
  constructor(message, status, code, data) {
    super(message);
    this.name = 'CloudError';
    this.status = status || 0;
    this.code = code || '';
    this.data = data;
  }
}

export class CloudClient {
  constructor(store) {
    this.store = store;
  }

  get base() {
    return this.store.cloudUrl;
  }

  get paired() {
    return this.store.paired;
  }

  async request(method, apiPath, options = {}) {
    const { body, headers = {}, timeoutMs = 30000 } = options;
    const h = { accept: 'application/json', ...headers };
    if (this.paired) {
      h['x-device-id'] = this.store.state.deviceId;
      h['x-device-token'] = this.store.state.deviceToken;
    }
    let payload;
    if (body !== undefined) {
      if (body instanceof Uint8Array || body instanceof ArrayBuffer) {
        payload = body;
        if (!h['content-type']) h['content-type'] = 'application/octet-stream';
      } else {
        h['content-type'] = 'application/json';
        payload = JSON.stringify(body);
      }
    }
    let res;
    try {
      res = await request(this.base + apiPath, { method, headers: h, body: payload, timeoutMs });
    } catch (error) {
      const message = error?.message || '网络错误';
      if (message.includes('超时')) {
        throw new CloudError('连接云端超时', 0, 'E_TIMEOUT');
      }
      throw new CloudError(`无法连接云端：${message}`, 0, 'E_NETWORK');
    }
    const ct = res.headers.get('content-type') || '';
    let data = null;
    try {
      if (ct.includes('application/json')) data = await res.json();
      else if (res.status !== 204) data = res.text();
    } catch {
      data = null;
    }
    if (!res.ok) {
      const message = (data && typeof data === 'object' && data.message) || `云端请求失败（${res.status}）`;
      throw new CloudError(message, res.status, data?.code || '', data);
    }
    return data;
  }

  async pair(code, name, extra = {}) {
    const data = await this.request('POST', '/api/agent/pair', {
      body: {
        code,
        name,
        os: `${process.platform}-${process.arch}`,
        agentVersion: extra.agentVersion || '',
        extensionVersion: extra.extensionVersion || '',
        extensionBuildHash: extra.extensionBuildHash || '',
      },
    });
    if (!data?.ok || !data.deviceId || !data.deviceToken) {
      throw new CloudError('配对响应无效', 500, 'E_PAIRING_RESPONSE');
    }
    return data;
  }

  heartbeat(payload) {
    return this.request('POST', '/api/agent/heartbeat', { body: payload, timeoutMs: 15000 });
  }

  sync(payload, timeoutMs = 40000) {
    return this.request('POST', '/api/agent/sync', { body: payload, timeoutMs });
  }

  jobStatus(jobId, payload) {
    return this.request('POST', `/api/agent/jobs/${encodeURIComponent(jobId)}/status`, { body: payload, timeoutMs: 20000 });
  }

  jobState(jobId) {
    return this.request('GET', `/api/agent/jobs/${encodeURIComponent(jobId)}/state`, { timeoutMs: 15000 });
  }

  jobLog(jobId, payload) {
    return this.request('POST', `/api/agent/jobs/${encodeURIComponent(jobId)}/log`, { body: payload, timeoutMs: 15000 });
  }

  jobEvidence(jobId, payload) {
    return this.request('POST', `/api/agent/jobs/${encodeURIComponent(jobId)}/evidence`, { body: payload, timeoutMs: 20000 });
  }

  checkResult(checkId, payload) {
    return this.request('POST', `/api/agent/checks/${encodeURIComponent(checkId)}/result`, { body: payload, timeoutMs: 15000 });
  }

  bindUpdate(sessionId, payload) {
    return this.request('POST', `/api/agent/bind-sessions/${encodeURIComponent(sessionId)}/update`, { body: payload, timeoutMs: 15000 });
  }

  bindGet(sessionId) {
    return this.request('GET', `/api/agent/bind-sessions/${encodeURIComponent(sessionId)}`, { timeoutMs: 12000 });
  }

  registerContent(payload) {
    return this.request('POST', '/api/agent/contents', { body: payload, timeoutMs: 20000 });
  }

  contentsPurgeable(contentIds) {
    return this.request('POST', '/api/agent/contents/purgeable', { body: { contentIds }, timeoutMs: 20000 });
  }

  markContentPurged(contentId, payload) {
    return this.request('POST', `/api/agent/contents/${encodeURIComponent(contentId)}/purged`, { body: payload, timeoutMs: 20000 });
  }

  relayInit(contentId, payload) {
    return this.request('POST', `/api/agent/relay/${encodeURIComponent(contentId)}/init`, { body: payload, timeoutMs: 15000 });
  }

  relayChunk(contentId, index, chunk) {
    return this.request('PUT', `/api/agent/relay/${encodeURIComponent(contentId)}/chunk?index=${index}`, {
      body: chunk,
      headers: { 'content-type': 'application/octet-stream' },
      timeoutMs: 60000,
    });
  }

  relayComplete(contentId) {
    return this.request('POST', `/api/agent/relay/${encodeURIComponent(contentId)}/complete`, { body: {}, timeoutMs: 20000 });
  }

  relayMeta(contentId) {
    return this.request('GET', `/api/agent/relay/${encodeURIComponent(contentId)}/meta`, { timeoutMs: 15000 });
  }

  async relayDownloadChunk(contentId, index, timeoutMs = 90000) {
    const h = {
      accept: 'application/octet-stream',
      'x-device-id': this.store.state.deviceId,
      'x-device-token': this.store.state.deviceToken,
    };
    try {
      const res = await request(`${this.base}/api/agent/relay/${encodeURIComponent(contentId)}/chunk?index=${index}`, {
        headers: h,
        timeoutMs,
      });
      if (!res.ok) {
        let data = null;
        try {
          data = res.json();
        } catch {
          data = null;
        }
        throw new CloudError(data?.message || `下载分片失败（${res.status}）`, res.status, data?.code || '');
      }
      return res.buffer();
    } catch (error) {
      if (error instanceof CloudError) throw error;
      throw new CloudError(`下载中转分片失败：${error?.message || '网络错误'}`, 0, 'E_NETWORK');
    }
  }

  relayCoverUpload(contentId, buffer, mime = 'image/jpeg') {
    return this.request('POST', `/api/agent/relay/${encodeURIComponent(contentId)}/cover`, {
      body: buffer,
      headers: { 'content-type': mime },
      timeoutMs: 20000,
    });
  }

  async relayCoverDownload(contentId, timeoutMs = 15000) {
    try {
      const res = await request(`${this.base}/api/agent/relay/${encodeURIComponent(contentId)}/cover`, {
        headers: {
          accept: 'image/*',
          'x-device-id': this.store.state.deviceId,
          'x-device-token': this.store.state.deviceToken,
        },
        timeoutMs,
      });
      if (!res.ok) return null;
      const buffer = res.buffer();
      if (!buffer?.length) return null;
      return { buffer, contentType: res.headers.get('content-type') || 'image/jpeg' };
    } catch {
      return null;
    }
  }

  relayCleanup(contentId) {
    return this.request('POST', `/api/agent/relay/${encodeURIComponent(contentId)}/cleanup`, { body: {}, timeoutMs: 20000 });
  }

  relayStatus(contentId) {
    return this.request('GET', `/api/agent/relay/${encodeURIComponent(contentId)}/status`, { timeoutMs: 10000 });
  }

  async downloadPublic(publicPath, destPath, timeoutMs = 120000) {
    await downloadFile(this.base + publicPath, destPath, { timeoutMs });
  }
}
