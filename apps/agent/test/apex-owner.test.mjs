// ApexSlide 归属/推广契约的最小回归：owner 配置传递、链接账号/主题不匹配必须拒绝。
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveApexAutomationConfig } from '../src/apexClient.js';
import { validatePromoLinks, buildCopySnapshot } from '../src/copy.js';

test('自动化配置把 subId 传给 StreamX owner', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'streamx-apex-owner-'));
  const file = path.join(dir, 'apex-automation.json');
  fs.writeFileSync(file, JSON.stringify({ token: 'test-token', baseUrl: 'https://apex.example', subId: 'op_001', id: 'runner' }));
  const old = process.env.STREAMX_APEX_AUTOMATION_FILE;
  process.env.STREAMX_APEX_AUTOMATION_FILE = file;
  try {
    const cfg = resolveApexAutomationConfig();
    assert.equal(cfg.enabled, true);
    assert.equal(cfg.subId, 'op_001');
    assert.equal(cfg.id, 'runner');
  } finally {
    if (old === undefined) delete process.env.STREAMX_APEX_AUTOMATION_FILE;
    else process.env.STREAMX_APEX_AUTOMATION_FILE = old;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('推广链接必须匹配 owner、语种主题和剧目', () => {
  const base = {
    language: 'ar',
    ownerSubId: 'op_001',
    source: 'reelshort',
    baseId: '847741',
    promoGoUrl: 'https://apexslide.cc.cd/LIKEUdrama/go/op_001/ar-dub/reelshort/847741',
    promoLandingUrl: 'https://apexslide.cc.cd/LIKEUdrama/op_001/ar-dub',
  };
  assert.equal(validatePromoLinks(base).ok, true);
  assert.equal(validatePromoLinks({ ...base, ownerSubId: 'admin' }).ok, false);
  assert.equal(validatePromoLinks({ ...base, promoGoUrl: base.promoGoUrl.replace('ar-dub', 'ar') }).ok, false);
  assert.equal(validatePromoLinks({ ...base, promoGoUrl: base.promoGoUrl.replace('847741', '999999') }).ok, false);
  assert.equal(validatePromoLinks({ ...base, promoGoUrl: '' }).ok, false);
});

test('缺推广链接的 Apex 素材不能通过发布文案校验', () => {
  const snap = buildCopySnapshot({
    source: 'apexslide',
    language: 'ar',
    title: 'Drama',
    description: 'desc',
    apexSource: 'reelshort',
    apexBaseId: '847741',
    ownerSubId: 'op_001',
  });
  assert.equal(snap.validation.ok, false);
  assert.ok(snap.validation.errors.some((e) => e.includes('推广链接')));
});
