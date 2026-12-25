/**
 * 素材清单（manifest v1）读取与导入验证脚本：
 * - 实测配音（verified_langs）与平台标签（platform_langs）区分
 * - 缺 promo 标记 attribution_ready=false 且仍输出
 * - 路径越界 / 缺失文件被拒绝
 * - 导入后内容元数据、硬链接、推广链接保持原样
 * 运行：node scripts/test-apex-catalog.mjs
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const require = createRequire(path.join(root, 'extension', 'package.json'));
const esbuild = require('esbuild');
const outfile = path.join(os.tmpdir(), `streamx-apex-${Date.now()}.mjs`);
await esbuild.build({
  entryPoints: [path.join(root, 'apps', 'agent', 'src', 'apex.js')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  outfile,
  logLevel: 'silent',
});
const apex = await import(pathToFileURL(outfile).href);
fs.unlinkSync(outfile);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'streamx-apex-test-'));
const storage = path.join(tmp, 'storage');
fs.mkdirSync(path.join(storage, 'users', 'op_001', 'drama [shortmax-1]'), { recursive: true });
fs.writeFileSync(path.join(storage, 'users', 'op_001', 'drama [shortmax-1]', '001-ep.mp4'), Buffer.from('fake-video-1'));
fs.writeFileSync(path.join(storage, 'users', 'op_001', 'drama [shortmax-1]', '002-ep.mp4'), Buffer.from('fake-video-2'));
fs.writeFileSync(path.join(storage, 'users', 'op_001', 'drama [shortmax-1]', 'cover.jpg'), Buffer.from('fake-cover'));

const manifest = {
  schema: 'apexslide.handoff.v1',
  generated_at: '2026-12-25T02:00:00.000Z',
  storage_root: storage,
  owner: { sub_id: 'op_001', username: '运营一号' },
  stats: { dramas: 3, episodes: 4, missing_promo: 1 },
  dramas: [
    {
      drama_key: 'd_ja_ok',
      source: 'shortmax',
      base_id: '753992',
      name: 'The Retired War God',
      name_cn: '退役战神',
      lang: 'ja',
      theme: 'ja-dub',
      dub: { verified_langs: ['ja'], confidence: 'high', platform_langs: ['ja'], source: 'ffprobe+manual' },
      description: '日语实测配音样例',
      cover: 'users/op_001/drama [shortmax-1]/cover.jpg',
      promo: {
        link_status: 'ok',
        go_url: 'https://apexslide.cc.cd/LIKEUdrama/go/op_001/ja-dub/shortmax/753992',
        landing_url: 'https://apexslide.cc.cd/LIKEUdrama/op_001/ja-dub/',
        drama_url: 'https://shorttv.onelink.me/CKbB?pid=media&af_sub5=cps_new',
        app_url: 'https://shorttv.onelink.me/CKbB',
        attribution_ready: true,
      },
      episodes: [
        { asset_key: 'asset_ja_1', series_no: 1, file: 'users/op_001/drama [shortmax-1]/001-ep.mp4', size_bytes: 12, sha256: 'a'.repeat(64), subtitles: [] },
        { asset_key: 'asset_ja_2', series_no: 2, file: 'users/op_001/drama [shortmax-1]/002-ep.mp4', size_bytes: 12, sha256: 'b'.repeat(64), subtitles: [] },
      ],
      updated_at: '2026-12-25T01:59:00.000Z',
    },
    {
      drama_key: 'd_th_platform',
      source: 'reelshort',
      base_id: '852880',
      name: 'Thai Platform Tag Only',
      name_cn: '泰语平台标签样例',
      lang: 'th',
      theme: 'th-dub',
      dub: { verified_langs: [], confidence: 'none', platform_langs: ['th'], source: 'platform' },
      description: '平台标了泰语但没有实测证据，且尚未领到推广链接',
      cover: '',
      promo: {
        link_status: 'missing',
        go_url: 'https://apexslide.cc.cd/LIKEUdrama/go/op_001/th-dub/reelshort/852880',
        landing_url: '',
        drama_url: '',
        app_url: '',
        attribution_ready: false,
      },
      episodes: [{ asset_key: 'asset_th_1', series_no: 1, file: 'users/op_001/drama [shortmax-1]/missing-ep.mp4', size_bytes: 10, sha256: 'c'.repeat(64), subtitles: [] }],
      updated_at: '2026-12-25T01:59:30.000Z',
    },
    {
      drama_key: 'd_traversal',
      source: 'evil',
      base_id: '1',
      name: 'Bad Path',
      lang: 'ja',
      promo: { link_status: 'ok', go_url: 'https://x/go', attribution_ready: true },
      episodes: [{ asset_key: 'asset_bad', series_no: 1, file: '..\\..\\Windows\\win.ini', size_bytes: 1, sha256: 'd'.repeat(64) }],
      updated_at: '2026-12-25T01:59:40.000Z',
    },
  ],
};
const manifestPath = path.join(tmp, 'manifest.json');
fs.writeFileSync(manifestPath, JSON.stringify(manifest));
process.env.STREAMX_APEX_MANIFEST = manifestPath;

const storeDir = path.join(tmp, 'store');
fs.mkdirSync(path.join(storeDir, 'contents'), { recursive: true });
const registered = [];
const agent = {
  store: {
    state: { contents: {}, paired: true, deviceId: 'dev1' },
    dataDir: storeDir,
    tmpDir: path.join(storeDir, 'tmp'),
    contentsDir: path.join(storeDir, 'contents'),
    paired: true,
    save() {},
  },
  cloud: {
    async registerContent(payload) {
      registered.push(payload);
      return { ok: true };
    },
  },
};
fs.mkdirSync(agent.store.tmpDir, { recursive: true });

let passed = 0;
function check(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    console.error(`  FAIL  ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (error) {
    console.error(`  FAIL  ${name}: ${error.message}`);
    process.exitCode = 1;
  }
}

const catalog = apex.listApexCatalog(agent);
check('清单读取：3 部剧（含越界路径剧仍输出但分集标记不存在）', () => assert.equal(catalog.dramas.length, 3));
check('实测配音与平台标签区分：ja verified=[ja]，th verified=[] / platform=[th]', () => {
  const ja = catalog.dramas.find((d) => d.dramaKey === 'd_ja_ok');
  const th = catalog.dramas.find((d) => d.dramaKey === 'd_th_platform');
  assert.deepEqual(ja.dub.verifiedLangs, ['ja']);
  assert.deepEqual(ja.dub.platformLangs, ['ja']);
  assert.deepEqual(th.dub.verifiedLangs, []);
  assert.deepEqual(th.dub.platformLangs, ['th']);
});
check('promo 状态：ja attributionReady=true，th=false（缺链接）', () => {
  const ja = catalog.dramas.find((d) => d.dramaKey === 'd_ja_ok');
  const th = catalog.dramas.find((d) => d.dramaKey === 'd_th_platform');
  assert.equal(ja.attributionReady, true);
  assert.equal(ja.promo.goUrl, manifest.dramas[0].promo.go_url);
  assert.equal(th.attributionReady, false);
  assert.equal(th.promo.linkStatus, 'missing');
});
check('缺失文件标记 exists=false，越界路径不解析', () => {
  const th = catalog.dramas.find((d) => d.dramaKey === 'd_th_platform');
  assert.equal(th.episodes[0].exists, false);
  const bad = catalog.dramas.find((d) => d.dramaKey === 'd_traversal');
  assert.equal(bad.episodes[0].exists, false);
});

const imported = await apex.importApexAssets(agent, { assetKeys: ['asset_ja_1', 'asset_ja_2'], mode: 'hardlink' });
await checkAsync('导入 2 条日语素材成功并登记内容', async () => {
  assert.equal(imported.imported, 2);
  assert.equal(imported.errors.length, 0);
  assert.equal(registered.length, 2);
  for (const payload of registered) {
    assert.equal(payload.source, 'apexslide');
    assert.equal(payload.language, 'ja');
    assert.equal(payload.dramaKey, 'd_ja_ok');
    assert.equal(payload.attributionReady, true);
    assert.ok(payload.description.includes('https://apexslide.cc.cd/LIKEUdrama/go/op_001/ja-dub/shortmax/753992'));
    assert.ok(payload.promoGoUrl.startsWith('https://apexslide.cc.cd/LIKEUdrama/go/'));
  }
  const firstId = imported.items[0].contentId;
  const local = agent.store.state.contents[firstId];
  assert.ok(local.localPath && fs.existsSync(local.localPath));
  assert.equal(local.sourceRef, imported.items[0].assetKey);
});
await checkAsync('重复导入幂等跳过', async () => {
  const again = await apex.importApexAssets(agent, { assetKeys: ['asset_ja_1'], mode: 'hardlink' });
  assert.equal(again.skipped, 1);
  assert.equal(again.imported, 0);
});
await checkAsync('缺文件素材导入被拒绝', async () => {
  const bad = await apex.importApexAssets(agent, { assetKeys: ['asset_th_1'], mode: 'copy' });
  assert.equal(bad.imported, 0);
  assert.ok(bad.errors.length >= 1);
});
await checkAsync('越界路径素材导入被拒绝（不读取存储目录外文件）', async () => {
  const bad = await apex.importApexAssets(agent, { assetKeys: ['asset_bad'], mode: 'copy' });
  assert.equal(bad.imported, 0);
  assert.ok(bad.errors[0].error.includes('不存在或路径不安全') || bad.errors[0].error.includes('未指定'));
});
await checkAsync('导入后清单标记已导入（importedContentId）', async () => {
  const next = apex.listApexCatalog(agent);
  const ja = next.dramas.find((d) => d.dramaKey === 'd_ja_ok');
  assert.ok(ja.episodes.every((ep) => Boolean(ep.importedContentId)));
});
await checkAsync('未指定任何素材时拒绝导入', async () => {
  let failed = false;
  try {
    const res = await apex.importApexAssets(agent, {});
    failed = res.total === 0;
  } catch (error) {
    failed = true;
  }
  assert.ok(failed);
});

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n共 ${passed} 项检查通过${process.exitCode ? '（存在失败项）' : ''}`);
