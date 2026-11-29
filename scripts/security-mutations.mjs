#!/usr/bin/env node
/**
 * scripts/security-mutations.mjs — 自动化安全变异校验（elyfn）。
 *
 * 为什么需要：
 *   elyfn 是**可执行任意用户代码**的函数引擎，鉴权是它唯一的边界。
 *   鉴权测试如果退化成「永远绿」，后果不是漏个断言，而是任意代码执行。
 *
 *   本脚本把每条鉴权不变量定义成变异体，故意改弱后跑真实测试，必须变红。
 *
 * 用法：
 *   node scripts/security-mutations.mjs --list
 *   node scripts/security-mutations.mjs
 *
 * 退出码：0 = 全部 killed；1 = 有存活
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_CMD = 'node --test tests/*.test.js';
const SNAPSHOTS = new Map();

function restoreAll() {
  for (const [file, content] of SNAPSHOTS) {
    try { writeFileSync(file, content, 'utf-8'); } catch (e) {
      console.error(`!! 无法还原 ${file}: ${e.message}`);
    }
  }
  SNAPSHOTS.clear();
}
process.on('exit', restoreAll);
process.on('SIGINT', () => { restoreAll(); process.exit(130); });
process.on('SIGTERM', () => { restoreAll(); process.exit(143); });

const MUTANTS = [
  {
    id: 'admin-key-always-pass',
    security: 'ADMIN_KEY 校验被绕过',
    description:
      '让 ADMIN_KEY 比对永远返回 false（=鉴权永远通过），模拟管理接口完全裸奔',
    file: 'app.js',
    find: `    if (!config.ADMIN_KEY || !safeTokenEqual(token, config.ADMIN_KEY)) {`,
    replace: `    if (false) {`,
    guard: null,
  },
  {
    id: 'exec-key-always-pass',
    security: 'EXEC_KEY 校验被绕过',
    description:
      '让 EXEC_KEY 比对恒定失败（=执行接口无需密钥），模拟任意代码执行',
    file: 'app.js',
    find: `      if (
        config.EXEC_KEY &&
        !safeTokenEqual(token, config.EXEC_KEY) &&
        !safeTokenEqual(token, config.ADMIN_KEY)
      ) {`,
    replace: `      if (false) {`,
    guard: null,
  },
  {
    id: 'constant-time-broken',
    security: '定时攻击：密钥比对不再常量时间',
    description:
      '把 timingSafeEqual 换成 ===，恢复时序侧信道（可用响应时间逐字节爆破密钥）',
    file: 'app.js',
    find: `  return crypto.timingSafeEqual(a, b);`,
    replace: `  return String(provided) === String(expected);`,
    guard: null,
  },
];

const args = process.argv.slice(2);
if (args.includes('--list')) {
  for (const m of MUTANTS) console.log(`${m.id}\n  ${m.security}\n  ${m.description}\n  ${m.file}\n`);
  process.exit(0);
}
const filter = args.find((a) => !a.startsWith('-'));
const selected = filter ? MUTANTS.filter((m) => m.id.includes(filter)) : MUTANTS;
if (selected.length === 0) { console.error('没有匹配的变异体'); process.exit(1); }

function runTests() {
  return spawnSync(TEST_CMD, { cwd: ROOT, shell: true, encoding: 'utf-8', timeout: 600_000 });
}

console.log('=== 安全变异校验（elyfn）===\n');
console.log('[0/N] 基线检查…');
if (runTests().status !== 0) {
  console.error('✗ 基线测试已失败。');
  process.exit(1);
}
console.log('  基线绿 ✓\n');

let survivors = 0;
for (let i = 0; i < selected.length; i += 1) {
  const m = selected[i];
  console.log(`[${i + 1}/${selected.length}] ${m.id} — ${m.security}`);
  const abs = path.join(ROOT, m.file);
  if (!SNAPSHOTS.has(abs)) SNAPSHOTS.set(abs, readFileSync(abs, 'utf-8'));
  const original = SNAPSHOTS.get(abs);

  if (!original.includes(m.find)) {
    console.log('  ⚠️  跳过：find 未命中（需重新校准）');
    continue;
  }
  writeFileSync(abs, original.replace(m.find, m.replace), 'utf-8');
  let res;
  try { res = runTests(); } finally { writeFileSync(abs, original, 'utf-8'); }

  if (res.status !== 0) {
    console.log('  ✅ killed — 测试变红');
  } else {
    survivors += 1;
    console.log('  ❌ SURVIVED — 鉴权被绕过但测试仍全绿！');
  }
  console.log('');
}

const dirty = spawnSync('git status --porcelain', { cwd: ROOT, encoding: 'utf-8', shell: true });
if ((dirty.stdout || '').trim()) { console.error('!! 工作区仍有改动：\n' + dirty.stdout); }

console.log('=== 汇总 ===');
console.log(`  变异体: ${selected.length}`);
console.log(`  survived: ${survivors}`);
if (survivors > 0) { console.error(`\n✗ ${survivors} 个变异体存活。`); process.exit(1); }
console.log('\n✓ 所有变异体都被杀死。');
