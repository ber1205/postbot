/**
 * 对外文案禁词门禁（P0-A）。
 * 扫描对象：
 *  - apps/web/public 下所有 HTML 全文
 *  - apps/web/public/console/app.js 的字符串/注释/模板文案（排除功能性本地地址配置 env.js）
 *  - apps/agent/src/ui.js 实际渲染出的页面文本
 *  - apps/agent/README.txt（下载包说明）
 * 命中任意禁词即以非零退出码失败。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const RULES = [
  ['Cloudflare', /cloudflare/i],
  ['R2', /\bR2\b/],
  ['免费额度', /免费额度/],
  ['Durable', /durable/i],
  ['Worker', /\bworker\b/i],
  ['D1', /\bD1\b/],
  ['DO', /\bDO\b/],
  ['Cron', /\bcron\b/i],
  ['WebSocket', /websocket/i],
  ['长轮询', /长轮询/],
  ['租约', /租约/],
  ['中转', /中转/],
  ['元数据', /元数据/],
  ['调度器', /调度器/],
  ['控制面', /控制面/],
  ['Agent', /\bagent\b/i],
  ['Chrome', /chrome/i],
  ['user-data-dir', /user-data-dir/i],
  ['扩展', /扩展/],
  ['端口', /端口/],
  ['127.0.0.1', /127\.0\.0\.1/],
  ['17892', /17892/],
  ['17898', /17898/],
  ['Node.js', /node\.js/i],
  ['token/令牌', /\btoken\b|令牌/i],
  ['数据库/SQL', /数据库|\bSQL\b/i],
  ['错误码 E_*', /\bE_[A-Z_]+\b/],
  ['第三方系统名', /DramaCPS|ApexSlide|GoodShort/i],
];

function scanText(label, text, hits) {
  const lines = text.split(/\r?\n/);
  lines.forEach((line, idx) => {
    for (const [name, re] of RULES) {
      if (re.test(line)) {
        hits.push({ file: label, line: idx + 1, rule: name, text: line.trim().slice(0, 140) });
      }
    }
  });
}

const targets = [];
const webPublic = path.join(root, 'apps', 'web', 'public');
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full);
    else if (entry.name.endsWith('.html')) targets.push({ label: path.relative(root, full), kind: 'text' });
  }
}
walk(webPublic);

targets.push({ label: 'apps/web/public/console/app.js', kind: 'text' });
targets.push({ label: 'apps/agent/README.txt', kind: 'text' });

const hits = [];
for (const t of targets) {
  const full = path.join(root, t.label);
  if (!fs.existsSync(full)) continue;
  const raw = fs.readFileSync(full, 'utf8');
  scanText(t.label, raw, hits);
}

// 本机助手页面：按实际渲染结果扫描
try {
  const ui = await import(pathToFileURL(path.join(root, 'apps', 'agent', 'src', 'ui.js')).href);
  scanText('apps/agent/src/ui.js#renderLocalPage', ui.renderLocalPage(), hits);
  scanText('apps/agent/src/ui.js#renderBootstrapPage', ui.renderBootstrapPage(), hits);
} catch (error) {
  hits.push({ file: 'apps/agent/src/ui.js', line: 0, rule: 'IMPORT_FAILED', text: String(error?.message || error) });
}

if (hits.length) {
  console.error(`[check-public-copy] 发现 ${hits.length} 处禁词命中：`);
  for (const h of hits) console.error(`  ${h.file}:${h.line} [${h.rule}] ${h.text}`);
  process.exit(1);
}
console.log('[check-public-copy] 通过：对外文案禁词扫描 0 命中');
