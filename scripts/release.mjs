// 一键发布流水线：node scripts/release.mjs <patch|minor|major|x.y.z>
// 步骤：bump 版本（package.json / client.cs / index.html / app.js）→ npm test → 打包验签 →
//       git commit+tag+push → GitHub Release 上传附件 → 提示重启新 stage 客户端
// 依赖：git（凭据管理器）、curl（走系统代理 http://127.0.0.1:7897）

import { readFileSync, writeFileSync, existsSync, readdirSync } from 'node:fs';
import { execSync, execSync as run } from 'node:child_process';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const step = (msg) => console.log(`\n=== ${msg} ===`);
const sh = (cmd, opts = {}) => execSync(cmd, { cwd: repo, stdio: opts.quiet ? 'pipe' : 'inherit', encoding: 'utf8', ...opts });

// ---- 0. 参数 ----
const arg = process.argv[2] ?? '';
const pkg = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8'));
const cur = pkg.version;
const bump = (v, kind) => {
  const [a, b, c] = v.split('.').map(Number);
  if (kind === 'major') return `${a + 1}.0.0`;
  if (kind === 'minor') return `${a}.${b + 1}.0`;
  return `${a}.${b}.${c + 1}`;
};
const next = /^\d+\.\d+\.\d+$/.test(arg) ? arg : bump(cur, arg || 'patch');
if (!/^\d+\.\d+\.\d+$/.test(next)) {
  console.error('用法：node scripts/release.mjs <patch|minor|major|x.y.z>');
  process.exit(1);
}
console.log(`发布 v${cur} → v${next}`);

// ---- 1. bump 版本 ----
step('1/6 bump 版本');
const replaceAll = (file, pairs) => {
  let t = readFileSync(join(repo, file), 'utf8');
  for (const [from, to] of pairs) t = t.split(from).join(to);
  writeFileSync(join(repo, file), t);
};
pkg.version = next;
writeFileSync(join(repo, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
replaceAll('client/client.cs', [[`"${cur}"`, `"${next}"`], [`v${cur}`, `v${next}`]]);
replaceAll('apps/web/index.html', [[`v${cur}`, `v${next}`]]);
replaceAll('apps/web/app.js', [[/BugKiller v\d+\.\d+\.\d+ · /g, `BugKiller ${next} · `], [/BugKiller v\d+\.\d+\.\d+（正式版）/g, `BugKiller ${next}（正式版）`]]);
console.log(`版本字样已替换：client.cs / index.html / app.js / package.json`);

// ---- 2. 测试 ----
step('2/6 npm test');
try {
  sh('npm test', { quiet: true, stdio: ['ignore', 'pipe', 'inherit'] });
  console.log('测试全部通过');
} catch {
  console.error('测试失败 → 中止发布（版本文件已改，可 git checkout -- . 回滚）');
  process.exit(1);
}

// ---- 3. 停止运行中的客户端（打包需要释放文件锁） ----
step('3/6 停止运行中的客户端/内核');
try {
  sh(`powershell -NoProfile -Command "Get-Process | Where-Object { $_.ProcessName -match 'agent-platform|msedgewebview2' } | ForEach-Object { try { $_.Kill() } catch {} }; Get-CimInstance Win32_Process -Filter \\"Name='node.exe'\\" | Where-Object { $_.CommandLine -match 'agent-platform' } | ForEach-Object { try { Stop-Process -Id $_.ProcessId -Force } catch {} }"`);
} catch { /* 无运行中进程 */ }
await new Promise((s) => setTimeout(s, 2000));

// ---- 4. 打包 ----
step('4/6 打包（含签名与验签自检）');
sh('node scripts/package.mjs');
const zip = join(repo, 'dist', `agent-platform-${next}.zip`);
if (!existsSync(zip)) { console.error('打包产物缺失 → 中止'); process.exit(1); }

// ---- 5. git commit + tag + push ----
step('5/6 git commit + tag + push');
sh(`git add -A`);
sh(`git commit -m "chore: bump version to v${next}"`);
sh(`git tag v${next}`);
sh(`git -c http.proxy=http://127.0.0.1:7897 push`);
sh(`git -c http.proxy=http://127.0.0.1:7897 push origin v${next}`);

// ---- 6. GitHub Release + 上传 ----
step('6/6 GitHub Release + 上传附件');
const credOut = sh('git credential fill', { input: 'protocol=https\nhost=github.com\n', quiet: true, stdio: ['pipe', 'pipe', 'pipe'] });
const token = (credOut.match(/^password=(.+)$/m) || [])[1]?.trim();
if (!token) { console.error('无法获取 GitHub 凭据 → Release 请手动创建'); process.exit(1); }
const proxy = 'http://127.0.0.1:7897';
const notes = [
  `## v${next}`,
  '',
  `相对 v${cur} 的变更：见 [提交历史](https://github.com/LiuYanHong1993/BugKiller/compare/v${cur}...v${next})。`,
  '',
  '**安装**：解压后运行 `install.ps1`（自动验签）。',
  '**要求**：Windows 10+，Node.js >= 22.6，本地 OpenAI 兼容端点（如 llama-server）。',
].join('\n');
const rel = JSON.parse(sh(
  `curl -sS -x ${proxy} -H "Authorization: Bearer ${token}" -H "Content-Type: application/json" -d @- "https://api.github.com/repos/LiuYanHong1993/BugKiller/releases"`,
  { input: JSON.stringify({ tag_name: `v${next}`, name: `BugKiller v${next}`, body: notes, draft: false, prerelease: false }), quiet: true, stdio: ['pipe', 'pipe', 'pipe'] },
));
if (!rel.html_url) { console.error('Release 创建失败：', JSON.stringify(rel).slice(0, 300)); process.exit(1); }
console.log('release:', rel.html_url);
const asset = JSON.parse(sh(
  `curl -sS -x ${proxy} -H "Authorization: Bearer ${token}" -H "Content-Type: application/zip" --data-binary @"${zip}" "https://uploads.github.com/repos/LiuYanHong1993/BugKiller/releases/${rel.id}/assets?name=agent-platform-${next}.zip"`,
  { quiet: true, stdio: ['pipe', 'pipe', 'pipe'] },
));
console.log(`asset: ${asset.name} ${asset.size} ${asset.state}`);

// ---- 完成：重启新版本客户端 ----
step('完成 —— 启动新版本客户端');
const stageExe = join(repo, 'dist', `agent-platform-${next}`, 'agent-platform.exe');
if (existsSync(stageExe)) {
  const { spawn } = await import('node:child_process');
  spawn(stageExe, [], { cwd: join(repo, 'dist', `agent-platform-${next}`), detached: true, stdio: 'ignore' }).unref();
  console.log(`已启动 v${next} 客户端（stage: dist/agent-platform-${next}）`);
} else {
  console.log(`stage 缺少 exe，请手动启动 dist/agent-platform-${next}/agent-platform.exe`);
}
console.log(`\n🎉 v${next} 发布完成`);
