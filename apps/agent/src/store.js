import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export function resolveDataDir() {
  if (process.env.STREAMX_DATA_DIR) return path.resolve(process.env.STREAMX_DATA_DIR);
  const home = os.homedir();
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'StreamX');
  }
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'StreamX');
  }
  return path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'streamx');
}

export function randomId(prefix, bytes = 8) {
  return `${prefix}_${crypto.randomBytes(bytes).toString('hex')}`;
}

export function sanitizeFilename(name) {
  const base = String(name || 'video.mp4').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return base.slice(0, 120) || 'video.mp4';
}

function emptyState() {
  return {
    version: 1,
    deviceId: null,
    deviceToken: null,
    deviceName: '',
    cloudUrl: process.env.STREAMX_CLOUD_URL || '',
    pairedAt: null,
    deviceInfo: {},
    envs: {},
    accountEnvs: {},
    bindEnvs: {},
    contents: {},
    evidence: [],
    cleanupStats: { totalFiles: 0, totalBytes: 0, totalReleased: 0, lastAt: null, lastRun: null },
    cleanupRetries: {},
    linkHealth: {},
    autoPause: { paused: false, reasons: [], at: null },
    lastSelfCheck: null,
    rollingRun: null,
    usedAssets: {},
    apexSubId: 'op_001',
    storagePolicy: {
      warnFreeBytes: 15 * 1024 * 1024 * 1024,
      blockFreeBytes: 10 * 1024 * 1024 * 1024,
      emergencyFreeBytes: 8 * 1024 * 1024 * 1024,
      purgeGraceMs: 3 * 60 * 1000,
      failedRetentionMs: 72 * 3600 * 1000,
      evidenceRetentionDays: 14,
    },
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  };
}

export class Store {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.path = path.join(dataDir, 'state.json');
    this.state = emptyState();
    this.contentsDir = path.join(dataDir, 'contents');
    this.envsDir = path.join(dataDir, 'envs');
    this.chromeDir = path.join(dataDir, 'chrome');
    this.extensionDir = path.join(dataDir, 'extension');
    this.logsDir = path.join(dataDir, 'logs');
    this.tmpDir = path.join(dataDir, 'tmp');
    this.evidenceDir = path.join(dataDir, 'evidence');
    this.coversDir = path.join(dataDir, 'covers');
    this.reportsDir = path.join(dataDir, 'reports');
    for (const dir of [this.dataDir, this.contentsDir, this.envsDir, this.chromeDir, this.logsDir, this.tmpDir, this.evidenceDir, this.coversDir, this.reportsDir]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    this.load();
  }

  load() {
    try {
      if (fs.existsSync(this.path)) {
        const raw = JSON.parse(fs.readFileSync(this.path, 'utf8'));
        this.state = { ...emptyState(), ...raw };
        for (const key of ['envs', 'accountEnvs', 'bindEnvs', 'contents']) {
          if (!this.state[key] || typeof this.state[key] !== 'object') this.state[key] = {};
        }
        if (!Array.isArray(this.state.evidence)) this.state.evidence = [];
        if (!this.state.usedAssets || typeof this.state.usedAssets !== 'object') this.state.usedAssets = {};
        if (!this.state.cleanupStats || typeof this.state.cleanupStats !== 'object') {
          this.state.cleanupStats = emptyState().cleanupStats;
        }
        if (!this.state.storagePolicy || typeof this.state.storagePolicy !== 'object') {
          this.state.storagePolicy = emptyState().storagePolicy;
        }
        for (const key of ['cleanupRetries', 'linkHealth', 'autoPause']) {
          if (!this.state[key] || typeof this.state[key] !== 'object') this.state[key] = key === 'autoPause' ? { paused: false, reasons: [], at: null } : {};
        }
        this.state.apexSubId = this.state.apexSubId || 'op_001';
      }
    } catch (error) {
      const backup = `${this.path}.corrupt-${Date.now()}`;
      try {
        fs.renameSync(this.path, backup);
      } catch {
        /* ignore */
      }
      this.state = emptyState();
    }
  }

  save() {
    this.state.updatedAt = new Date().toISOString();
    const tmp = `${this.path}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.path);
  }

  get paired() {
    return Boolean(this.state.deviceId && this.state.deviceToken);
  }

  get cloudUrl() {
    return (this.state.cloudUrl || process.env.STREAMX_CLOUD_URL || DEFAULT_CLOUD_FALLBACK).replace(/\/+$/, '');
  }
}

const DEFAULT_CLOUD_FALLBACK = 'https://streamx.cc.cd';

export function contentFilePath(store, content, filename) {
  const dir = path.join(store.contentsDir, content.id);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, filename || content.filename || 'video.mp4');
}
