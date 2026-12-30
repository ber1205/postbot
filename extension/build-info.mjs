import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve('build/chrome-mv3-prod');
const bundle = path.join(root, 'static/background/index.js');
const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
const bytes = fs.readFileSync(bundle);
const buildHash = crypto.createHash('sha256').update(bytes).digest('hex').slice(0, 32);
const info = {
  version: pkg.version,
  buildHash,
  builtAt: new Date().toISOString(),
  backgroundBytes: bytes.length,
};
fs.writeFileSync(path.join(root, 'build-info.json'), JSON.stringify(info, null, 2));
console.log(`build-info: ${info.version} ${info.buildHash} (${info.backgroundBytes} bytes)`);
