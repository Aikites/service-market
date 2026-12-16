#!/usr/bin/env node
// scripts/release-manifest.mjs —— 发布文件清单与远程哈希核对（v38）。
//
// 为什么需要：历次部署后的核对清单只覆盖部分文件，导致线上运维脚本悄悄停在旧版（第四轮检查 P1-1）。
// 本脚本把「哪些文件属于一次发布」固化成一份清单：server.js、package.json、顶层 *.html、
// assets/、src/、scripts/ 全量（含 scripts/lib/），按路径排序输出 `<sha256>  <相对路径>`。
// 它与任务卡无关，只看发布树本身；npx vitest / site-check 等不在范围内。
//
// 用法：
//   node scripts/release-manifest.mjs > /tmp/expect.sha          # 本地生成清单
//   node scripts/release-manifest.mjs --check /tmp/expect.sha    # 在目标目录（默认当前仓库/线上 ~/app）核对
//   node scripts/release-manifest.mjs --check expect.sha --root /path/to/app
//   node scripts/release-manifest.mjs --json
//
// 退出码：0 全部一致 / 1 有缺失或不一致 / 2 用法错误。

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const SKIP_DIRS = new Set(['node_modules', '.git', 'data', 'backups', 'deploy', 'tests', 'docs', 'reports', 'scope']);

function walk(dir, accept, out = []) {
  if (!existsSync(dir)) return out;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name.startsWith('.') || SKIP_DIRS.has(entry.name)) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, accept, out);
    else if (entry.isFile() && accept(entry.name, full)) out.push(full);
  }
  return out;
}

export function collectReleaseFiles(root) {
  const files = [];
  for (const name of ['server.js', 'package.json']) {
    const full = join(root, name);
    if (existsSync(full)) files.push(full);
  }
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (entry.isFile() && entry.name.endsWith('.html')) files.push(join(root, entry.name));
  }
  // assets/ 放行全部前端静态资源；src/ 与 scripts/ 只收 .mjs（脚本与源码都是 ESM）。
  files.push(...walk(join(root, 'assets'), () => true));
  files.push(...walk(join(root, 'src'), (name) => name.endsWith('.mjs')));
  files.push(...walk(join(root, 'scripts'), (name) => name.endsWith('.mjs')));
  return files;
}

export function buildManifest(root) {
  const rootAbs = resolve(root);
  const rows = collectReleaseFiles(rootAbs)
    .map((file) => ({
      path: relative(rootAbs, file).split(sep).join('/'),
      sha256: createHash('sha256').update(readFileSync(file)).digest('hex'),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  return rows;
}

export function formatManifest(rows) {
  return `${rows.map((row) => `${row.sha256}  ${row.path}`).join('\n')}\n`;
}

export function parseManifest(text) {
  const rows = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = /^([0-9a-f]{64}) {2}(.+)$/.exec(line.trim());
    if (match) rows.push({ sha256: match[1], path: match[2] });
  }
  return rows;
}

export function checkManifest(root, rows) {
  const rootAbs = resolve(root);
  const actual = new Map(buildManifest(rootAbs).map((row) => [row.path, row.sha256]));
  const expected = new Map(rows.map((row) => [row.path, row.sha256]));
  const issues = [];
  for (const [path, sha256] of expected) {
    if (!actual.has(path)) issues.push({ code: 'missing', path, message: `缺少文件 ${path}` });
    else if (actual.get(path) !== sha256) issues.push({ code: 'mismatch', path, message: `sha256 不一致 ${path}` });
  }
  for (const path of actual.keys()) {
    if (!expected.has(path)) issues.push({ code: 'extra', path, message: `多出未登记文件 ${path}` });
  }
  return { ok: issues.length === 0, checked: expected.size, actual: actual.size, issues };
}

function main() {
  const argv = process.argv.slice(2);
  const hasFlag = (flag) => argv.includes(flag);
  const option = (name, fallback = null) => {
    const index = argv.indexOf(name);
    if (index < 0) return fallback;
    const value = argv[index + 1];
    return value && !value.startsWith('--') ? value : fallback;
  };
  if (hasFlag('--help') || hasFlag('-h')) {
    console.log('用法: node scripts/release-manifest.mjs [--root <dir>] [--check <expect.sha>] [--json]');
    process.exit(0);
  }
  const root = option('--root', fileURLToPath(new URL('..', import.meta.url)));
  const checkFile = option('--check', null);

  if (!checkFile) {
    const rows = buildManifest(root);
    if (hasFlag('--json')) console.log(JSON.stringify(rows, null, 2));
    else process.stdout.write(formatManifest(rows));
    if (rows.length === 0) {
      console.error('[release-manifest] 没有收集到任何发布文件，路径不对？');
      process.exit(2);
    }
    return;
  }

  const expectedPath = resolve(process.cwd(), checkFile);
  if (!existsSync(expectedPath)) {
    console.error(`[release-manifest] 找不到期望清单：${expectedPath}`);
    process.exit(2);
  }
  const rows = parseManifest(readFileSync(expectedPath, 'utf8'));
  if (rows.length === 0) {
    console.error(`[release-manifest] 清单为空或格式不对：${expectedPath}`);
    process.exit(2);
  }
  const result = checkManifest(root, rows);
  if (result.ok) {
    console.log(`[release-manifest] PASS ${result.checked} 个发布文件 sha256 全部与清单一致（${root}）`);
  } else {
    console.error(`[release-manifest] FAIL ${result.issues.length} 项问题（期望 ${result.checked} 个文件，实际 ${result.actual} 个）`);
    for (const issue of result.issues.slice(0, 30)) console.error(`  - [${issue.code}] ${issue.message}`);
    if (result.issues.length > 30) console.error(`  …还有 ${result.issues.length - 30} 项`);
    process.exit(1);
  }
}

const invokedDirectly = process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();
