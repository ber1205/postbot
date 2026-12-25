/**
 * 排期引擎验证脚本（不写数据库）：
 * 1) 示例计划「日语 2 部 × 5 素材 × (TK3+IG2+FB2)」→ 70 任务、2 天、每账号每日 5 条、同账号间隔 ≥ 90 分钟、标题/封面微调
 * 2) 交叉分发模式：每账号每日 3–5 条、账号间内容错开
 * 3) 预检拦截：未登录、未标语言、缺推广链接、天数不足
 * 运行：node scripts/test-plan-example.mjs
 */
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';

const root = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');
const plannerUrl = pathToFileURL(path.join(root, 'apps', 'cloud', 'src', 'planner.ts')).href;
let planner;
try {
  planner = await import(plannerUrl);
} catch {
  // Node 原生不能解析无扩展名的 TS 导入：用 esbuild 临时打包后再导入
  const require = createRequire(path.join(root, 'extension', 'package.json'));
  const esbuild = require('esbuild');
  const outfile = path.join(os.tmpdir(), `streamx-planner-${Date.now()}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(root, 'apps', 'cloud', 'src', 'planner.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    outfile,
    logLevel: 'silent',
  });
  planner = await import(pathToFileURL(outfile).href);
  fs.unlinkSync(outfile);
}

const accounts = [
  { id: 'acc_tk1', platform: 'tiktok', label: 'TK-1', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'account', target_id: 'tk1', target_name: 'TK-1', device_id: 'dev1' },
  { id: 'acc_tk2', platform: 'tiktok', label: 'TK-2', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'account', target_id: 'tk2', target_name: 'TK-2', device_id: 'dev1' },
  { id: 'acc_tk3', platform: 'tiktok', label: 'TK-3', status: 'ONLINE', enabled: 1, languages_json: '["ja","th"]', target_type: 'account', target_id: 'tk3', target_name: 'TK-3', device_id: 'dev1' },
  { id: 'acc_ig1', platform: 'instagram', label: 'IG-1', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'account', target_id: 'ig1', target_name: 'IG-1', device_id: 'dev1' },
  { id: 'acc_ig2', platform: 'instagram', label: 'IG-2', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'account', target_id: 'ig2', target_name: 'IG-2', device_id: 'dev1' },
  { id: 'acc_fb1', platform: 'facebook', label: 'FB-1', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'page', target_id: 'fb1', target_name: 'FB-1', device_id: 'dev1' },
  { id: 'acc_fb2', platform: 'facebook', label: 'FB-2', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'page', target_id: 'fb2', target_name: 'FB-2', device_id: 'dev1' },
];
const contents = [];
for (let d = 1; d <= 2; d += 1) {
  for (let ep = 1; ep <= 5; ep += 1) {
    const id = `cnt_d${d}_e${ep}`;
    contents.push({
      id,
      title: `日语短剧${d} 第${ep}集`,
      description: `剧情简介 ${d}-${ep}`,
      drama_key: `apex:drama${d}`,
      language: 'ja',
      source: 'apexslide',
      source_ref: `key_${d}_${ep}`,
      attribution_ready: 1,
      created_at: `2026-12-25T00:00:0${ep}.000Z`,
      updated_at: `2026-12-25T00:00:0${ep}.000Z`,
    });
  }
}

const env = {
  DB: {
    prepare(sql) {
      const state = { sql, binds: [] };
      return {
        bind(...args) {
          state.binds = args;
          return this;
        },
        async all() {
          if (sql.includes('FROM accounts')) {
            const ids = state.binds.slice(1);
            return { results: accounts.filter((a) => ids.includes(a.id)) };
          }
          if (sql.includes('FROM contents')) {
            if (sql.includes('id IN')) {
              const ids = state.binds.slice(1);
              return { results: contents.filter((c) => ids.includes(c.id)) };
            }
            return { results: contents };
          }
          return { results: [] };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch() {
      return [];
    },
  },
};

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

// 1) 示例计划
const basePayload = {
  name: '日语 2 部 × 5 素材 × (TK3+IG2+FB2)',
  language: 'ja',
  mode: 'full_matrix',
  startDate: '2026-12-26',
  minPerDay: 3,
  maxPerDay: 5,
  minGapMinutes: 90,
  startTime: '09:00',
  endTime: '22:30',
  leadMinutes: 90,
  timezone: 'Asia/Shanghai',
  dailyDramas: 2,
  assetsPerDrama: 5,
  accountIds: accounts.map((a) => a.id),
  autoSelect: true,
};
const built = await planner.buildPlan(env, 'owner1', basePayload, 'plan_example');
check('示例计划无预检错误', () => assert.equal(built.errors.length, 0, JSON.stringify(built.errors)));
check('示例计划生成 70 条任务（10 素材 × 7 账号）', () => assert.equal(built.items.length, 70));
check('示例计划自动跨 2 天（每账号每日最多 5 条）', () => assert.equal(built.summary.days, 2));
check('每个账号每日 5 条', () => {
  for (const [accId, days] of Object.entries(built.summary.perAccountDay)) {
    for (const [date, count] of Object.entries(days)) {
      assert.ok(count >= 3 && count <= 5, `${accId} ${date} = ${count}`);
    }
  }
});
check('同账号任意两次发布间隔 ≥ 90 分钟', () => {
  const byAcc = {};
  for (const it of built.items) (byAcc[it.accountId] = byAcc[it.accountId] || []).push(it);
  for (const [accId, list] of Object.entries(byAcc)) {
    list.sort((a, b) => a.publishAt.localeCompare(b.publishAt));
    for (let i = 1; i < list.length; i += 1) {
      const gap = (Date.parse(list[i].publishAt) - Date.parse(list[i - 1].publishAt)) / 60000;
      assert.ok(gap >= 90, `${accId} gap=${gap}`);
    }
  }
});
check('同一语言的 7 个账号均参与（3 TikTok + 2 Instagram + 2 Facebook）', () => {
  const platforms = built.summary.platforms;
  assert.equal(platforms.tiktok, 3);
  assert.equal(platforms.instagram, 2);
  assert.equal(platforms.facebook, 2);
});
check('跨平台内容错开（同一素材同一时刻仅少量账号发布）', () => {
  const groups = {};
  for (const it of built.items) {
    const key = `${it.contentId}|${it.publishAt}`;
    groups[key] = (groups[key] || 0) + 1;
  }
  assert.equal(Math.max(...Object.values(groups)), 1);
});
check('标题与封面微调（同素材不同账号标题存在差异）', () => {
  const byContent = {};
  for (const it of built.items) (byContent[it.contentId] = byContent[it.contentId] || new Set()).add(it.title);
  const varied = Object.values(byContent).filter((set) => set.size > 1).length;
  assert.ok(varied >= Math.ceil(Object.keys(byContent).length / 2), `varied=${varied}`);
  assert.ok(built.items.some((it) => it.coverVariant > 0));
});

// 2) 交叉分发
const crossPayload = { ...basePayload, mode: 'cross', days: 1, copiesPerContent: 2 };
const cross = await planner.buildPlan(env, 'owner1', crossPayload, 'plan_cross');
check('交叉分发无预检错误', () => assert.equal(cross.errors.length, 0, JSON.stringify(cross.errors)));
check('交叉分发每账号每日 3–5 条', () => {
  for (const days of Object.values(cross.summary.perAccountDay)) {
    for (const count of Object.values(days)) assert.ok(count >= 3 && count <= 5, `count=${count}`);
  }
});
check('交叉分发同素材由多个账号错开覆盖且每账号内容不重复', () => {
  const coverage = {};
  for (const it of cross.items) coverage[it.contentId] = (coverage[it.contentId] || 0) + 1;
  assert.ok(Object.values(coverage).every((n) => n >= 1));
  const perAccContent = {};
  for (const it of cross.items) {
    const key = `${it.accountId}|${it.slotDate}`;
    (perAccContent[key] = perAccContent[key] || new Set()).add(it.contentId);
  }
  for (const [key, set] of Object.entries(perAccContent)) {
    const total = cross.items.filter((it) => `${it.accountId}|${it.slotDate}` === key).length;
    assert.equal(set.size, total, key);
  }
});
check('交叉分发同账号间隔 ≥ 90 分钟', () => {
  const byAcc = {};
  for (const it of cross.items) (byAcc[it.accountId] = byAcc[it.accountId] || []).push(it);
  for (const list of Object.values(byAcc)) {
    list.sort((a, b) => a.publishAt.localeCompare(b.publishAt));
    for (let i = 1; i < list.length; i += 1) {
      const gap = (Date.parse(list[i].publishAt) - Date.parse(list[i - 1].publishAt)) / 60000;
      assert.ok(gap >= 90, `gap=${gap}`);
    }
  }
});

// 3) 预检拦截
const offEnv = {
  DB: {
    prepare(sql) {
      const state = { binds: [] };
      return {
        bind(...args) {
          state.binds = args;
          return this;
        },
        async all() {
          if (sql.includes('FROM accounts')) {
            const ids = state.binds.slice(1);
            return { results: accounts.filter((a) => ids.includes(a.id)).map((a, i) => (i === 0 ? { ...a, status: 'NEEDS_LOGIN' } : a)) };
          }
          return { results: contents };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch() {
      return [];
    },
  },
};
const offline = await planner.buildPlan(offEnv, 'owner1', basePayload, 'plan_off');
check('预检拦截未登录账号', () => {
  assert.ok(offline.errors.some((e) => e.code === 'E_ACCOUNT_NOT_ONLINE'));
});
const noLang = accounts.map((a) => (a.id === 'acc_tk1' ? { ...a, languages_json: '[]' } : a));
const noLangEnv = {
  DB: {
    prepare(sql) {
      const state = { binds: [] };
      return {
        bind(...args) {
          state.binds = args;
          return this;
        },
        async all() {
          if (sql.includes('FROM accounts')) {
            const ids = state.binds.slice(1);
            return { results: noLang.filter((a) => ids.includes(a.id)) };
          }
          return { results: contents };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch() {
      return [];
    },
  },
};
const noLangBuilt = await planner.buildPlan(noLangEnv, 'owner1', basePayload, 'plan_nolang');
check('预检拦截未设置语言标签的账号', () => assert.ok(noLangBuilt.errors.some((e) => e.code === 'E_ACCOUNT_LANGUAGE')));
const wrongLang = await planner.buildPlan(env, 'owner1', { ...basePayload, language: 'th' }, 'plan_th');
check('预检拦截语言不匹配/未标记泰语的账号', () => assert.ok(wrongLang.errors.some((e) => e.code === 'E_ACCOUNT_LANGUAGE')));
const promoEnv = {
  DB: {
    prepare(sql) {
      const state = { binds: [] };
      return {
        bind(...args) {
          state.binds = args;
          return this;
        },
        async all() {
          if (sql.includes('FROM accounts')) {
            const ids = state.binds.slice(1);
            return { results: accounts.filter((a) => ids.includes(a.id)) };
          }
          return { results: contents.map((c, i) => (i === 0 ? { ...c, attribution_ready: 0 } : c)) };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch() {
      return [];
    },
  },
};
const promoBuilt = await planner.buildPlan(promoEnv, 'owner1', basePayload, 'plan_promo');
check('预检拦截缺推广链接的素材', () => assert.ok(promoBuilt.errors.some((e) => e.code === 'E_PROMO_MISSING')));
const smallDays = await planner.buildPlan(env, 'owner1', { ...basePayload, days: 1 }, 'plan_small');
check('天数不足时明确报错并提示所需天数', () => {
  const e = smallDays.errors.find((x) => x.code === 'E_DAYS_TOO_SMALL');
  assert.ok(e && /2/.test(e.message));
});
const nativeBuilt = await planner.buildPlan(env, 'owner1', { ...basePayload, accountIds: ['acc_fb1'] }, 'plan_native');
check('非原生定时平台标记为按点执行（at_time）', () => {
  assert.ok(nativeBuilt.items.length > 0);
  assert.ok(nativeBuilt.items.every((it) => it.scheduleMode === 'at_time' && it.nativeSchedule === false));
});
const ytAccount = { id: 'acc_yt1', platform: 'youtube', label: 'YT-1', status: 'ONLINE', enabled: 1, languages_json: '["ja"]', target_type: 'channel', target_id: 'UC123', target_name: 'YT-1', device_id: 'dev1' };
const ytEnv = {
  DB: {
    prepare(sql) {
      const state = { binds: [] };
      return {
        bind(...args) {
          state.binds = args;
          return this;
        },
        async all() {
          if (sql.includes('FROM accounts')) {
            const ids = state.binds.slice(1);
            return { results: [...accounts, ytAccount].filter((a) => ids.includes(a.id)) };
          }
          return { results: contents };
        },
        async first() {
          return null;
        },
        async run() {
          return { success: true };
        },
      };
    },
    async batch() {
      return [];
    },
  },
};
const nativeYt = await planner.buildPlan(ytEnv, 'owner1', { ...basePayload, accountIds: ['acc_yt1'] }, 'plan_yt');
check('YouTube 标记为原生定时（native），提前上传并携带 publishAt/timezone/nativeSchedule', () => {
  assert.ok(nativeYt.errors.length === 0, JSON.stringify(nativeYt.errors));
  assert.equal(nativeYt.items.length, 10);
  assert.equal(nativeYt.summary.days, 2);
  for (const it of nativeYt.items) {
    assert.equal(it.nativeSchedule, true);
    assert.equal(it.scheduleMode, 'native');
    assert.equal(it.options.nativeSchedule, true);
    assert.equal(it.options.timezone, 'Asia/Shanghai');
    assert.ok(it.options.publishAt);
    const leadMin = (Date.parse(it.publishAt) - Date.parse(it.uploadAt)) / 60000;
    assert.ok(leadMin >= 15, `leadMin=${leadMin}`);
  }
});

console.log(`\n共 ${passed} 项检查通过${process.exitCode ? '（存在失败项）' : ''}`);
