#!/usr/bin/env node
'use strict';

/**
 * 校验 updates/<name>/manifest.json 是否符合统一 schema 与口径。
 *
 * 用法：
 *   node updates/verify-manifests.js            # 校验全部快照
 *   node updates/verify-manifests.js 0.3.4      # 只校验一个
 *
 * 校验内容：
 *   1. 顶层键的集合与顺序（schemaVersion 起头）与 SCHEMA 一致；
 *   2. 类型与格式：sha256 小写 64 位 hex、size 为字节数、commit 为完整 40 位 hex；
 *   3. files 里的每个文件在 files/ 下真实存在，且 size / sha256 与磁盘一致；
 *   4. files 路径不重复、统一用 `/`、是相对路径；
 *   5. tests 的四个计数自洽（passed + failed + skipped === total），或有待填的 null；
 *   6. artifact / updatePackage 结构恒定（没有的写空串 / 0 / []，不要省键）。
 *
 * 只做静态校验，不依赖 git、不联网：发版前在本机跑，CI 里也能跑。
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const updatesDir = __dirname;

const SCHEMA = [
  'schemaVersion',
  'name',
  'createdAt',
  'note',
  'packageVersion',
  'base',
  'headCommit',
  'workingTreeDirty',
  'commits',
  'releaseTag',
  'releaseCommit',
  'files',
  'deleted',
  'tests',
  'artifact',
  'updatePackage'
];

const TESTS_SCHEMA = ['command', 'total', 'passed', 'failed', 'skipped', 'environment', 'note'];
const ARTIFACT_SCHEMA = ['name', 'size', 'sha256', 'note'];
const UPDATE_SCHEMA = ['name', 'size', 'sha256', 'folder', 'contents', 'note'];

const SHA256 = /^[0-9a-f]{64}$/;
const COMMIT = /^[0-9a-f]{40}$/;

function fail(errors, where, message) {
  errors.push(`${where}: ${message}`);
}

function checkKeys(errors, where, object, expected) {
  if (object === null || typeof object !== 'object' || Array.isArray(object)) {
    fail(errors, where, '必须是对象');
    return false;
  }
  const actual = Object.keys(object);
  const missing = expected.filter((key) => !actual.includes(key));
  const extra = actual.filter((key) => !expected.includes(key));
  if (missing.length) fail(errors, where, `缺少字段 ${missing.join(', ')}`);
  if (extra.length) fail(errors, where, `多出字段 ${extra.join(', ')}`);
  const sameOrder = actual.length === expected.length && actual.every((key, i) => key === expected[i]);
  if (!missing.length && !extra.length && !sameOrder) {
    fail(errors, where, `字段顺序应为 ${expected.join(' → ')}`);
  }
  return true;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function checkManifest(version) {
  const errors = [];
  const dir = path.join(updatesDir, version);
  const manifestPath = path.join(dir, 'manifest.json');
  const where = `${version}/manifest.json`;

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    return [`${where}: 读不出来（${error.message}）`];
  }

  if (!checkKeys(errors, where, manifest, SCHEMA)) return errors;

  if (manifest.schemaVersion !== 1) fail(errors, where, `schemaVersion 应为 1，实际 ${manifest.schemaVersion}`);
  if (manifest.name !== version) fail(errors, where, `name 应等于目录名 ${version}`);
  if (typeof manifest.createdAt !== 'string' || Number.isNaN(Date.parse(manifest.createdAt))) {
    fail(errors, where, 'createdAt 必须是 ISO 时间串');
  }
  if (typeof manifest.packageVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(manifest.packageVersion)) {
    fail(errors, where, 'packageVersion 必须是 X.Y.Z');
  }

  checkKeys(errors, `${where}#base`, manifest.base, ['ref', 'commit']);
  if (manifest.base && typeof manifest.base.ref !== 'string') fail(errors, `${where}#base`, 'ref 必须是字符串');
  if (manifest.base && !COMMIT.test(String(manifest.base.commit))) {
    fail(errors, `${where}#base`, 'commit 必须是完整 40 位小写 hex');
  }
  if (!COMMIT.test(String(manifest.headCommit))) fail(errors, where, 'headCommit 必须是完整 40 位小写 hex');
  if (typeof manifest.workingTreeDirty !== 'boolean') fail(errors, where, 'workingTreeDirty 必须是布尔值');
  if (!Array.isArray(manifest.commits) || !manifest.commits.every((c) => typeof c === 'string')) {
    fail(errors, where, 'commits 必须是字符串数组');
  }
  if (typeof manifest.releaseTag !== 'string') fail(errors, where, 'releaseTag 必须是字符串（未发版写空串）');
  if (manifest.releaseCommit !== '' && !COMMIT.test(String(manifest.releaseCommit))) {
    fail(errors, where, 'releaseCommit 必须是空串或完整 40 位小写 hex');
  }

  // files：存在性 / 大小 / 哈希 / 路径格式
  if (!Array.isArray(manifest.files)) {
    fail(errors, where, 'files 必须是数组');
  } else {
    const seen = new Set();
    for (const entry of manifest.files) {
      if (!entry || typeof entry.path !== 'string') {
        fail(errors, `${where}#files`, '每项必须有字符串 path');
        continue;
      }
      const rel = entry.path;
      if (rel.includes('\\')) fail(errors, `${where}#files`, `${rel}: path 必须用 /`);
      if (path.isAbsolute(rel)) fail(errors, `${where}#files`, `${rel}: path 必须是相对路径`);
      if (seen.has(rel)) fail(errors, `${where}#files`, `${rel}: path 重复`);
      seen.add(rel);
      if (!Number.isInteger(entry.size) || entry.size < 0) {
        fail(errors, `${where}#files`, `${rel}: size 必须是非负整数（字节）`);
      }
      if (!SHA256.test(String(entry.sha256))) {
        fail(errors, `${where}#files`, `${rel}: sha256 必须是 64 位小写 hex`);
        continue;
      }
      const file = path.join(dir, 'files', rel);
      if (!fs.existsSync(file)) {
        fail(errors, `${where}#files`, `${rel}: files/ 下不存在`);
        continue;
      }
      const stat = fs.statSync(file);
      if (Number.isInteger(entry.size) && stat.size !== entry.size) {
        fail(errors, `${where}#files`, `${rel}: size 记录 ${entry.size}，磁盘 ${stat.size}`);
      }
      if (sha256File(file) !== entry.sha256) {
        fail(errors, `${where}#files`, `${rel}: sha256 与磁盘不一致`);
      }
    }
  }

  if (!Array.isArray(manifest.deleted)) fail(errors, where, 'deleted 必须是数组（没有就写 []）');

  // tests：四个计数自洽
  const tests = manifest.tests;
  if (checkKeys(errors, `${where}#tests`, tests, TESTS_SCHEMA)) {
    const counts = ['total', 'passed', 'failed', 'skipped'];
    const filled = counts.filter((key) => Number.isInteger(tests[key]));
    if (filled.length !== 0 && filled.length !== counts.length) {
      fail(errors, `${where}#tests`, 'total / passed / failed / skipped 要么都填，要么都留 null');
    }
    if (filled.length === counts.length) {
      const sum = tests.passed + tests.failed + tests.skipped;
      if (sum !== tests.total) {
        fail(errors, `${where}#tests`, `passed+failed+skipped=${sum} 与 total=${tests.total} 不一致`);
      }
      if (!tests.environment) fail(errors, `${where}#tests`, '填了计数就必须写 environment');
    }
  }

  // 产物：结构恒定
  if (checkKeys(errors, `${where}#artifact`, manifest.artifact, ARTIFACT_SCHEMA)) {
    const artifact = manifest.artifact;
    if (artifact.sha256 !== '' && !SHA256.test(String(artifact.sha256))) {
      fail(errors, `${where}#artifact`, 'sha256 必须是空串或 64 位小写 hex');
    }
    if (!Number.isInteger(artifact.size) || artifact.size < 0) {
      fail(errors, `${where}#artifact`, 'size 必须是非负整数');
    }
    if (!artifact.name && artifact.size !== 0) fail(errors, `${where}#artifact`, '没有产物名时 size 应为 0');
  }
  if (checkKeys(errors, `${where}#updatePackage`, manifest.updatePackage, UPDATE_SCHEMA)) {
    const pkg = manifest.updatePackage;
    if (pkg.sha256 !== '' && !SHA256.test(String(pkg.sha256))) {
      fail(errors, `${where}#updatePackage`, 'sha256 必须是空串或 64 位小写 hex');
    }
    if (!Number.isInteger(pkg.size) || pkg.size < 0) {
      fail(errors, `${where}#updatePackage`, 'size 必须是非负整数');
    }
    if (!Array.isArray(pkg.contents) || !pkg.contents.every((c) => typeof c === 'string')) {
      fail(errors, `${where}#updatePackage`, 'contents 必须是字符串数组');
    }
  }

  return errors;
}

const requested = process.argv.slice(2).filter((arg) => !arg.startsWith('--'));
const versions = requested.length
  ? requested
  : fs
      .readdirSync(updatesDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && fs.existsSync(path.join(updatesDir, entry.name, 'manifest.json')))
      .map((entry) => entry.name)
      .sort();

if (!versions.length) {
  console.log('没有找到任何快照（updates/<name>/manifest.json）。');
  process.exit(0);
}

let totalErrors = 0;
for (const version of versions) {
  const errors = checkManifest(version);
  if (!errors.length) {
    const manifest = JSON.parse(fs.readFileSync(path.join(updatesDir, version, 'manifest.json'), 'utf8'));
    console.log(
      `✅ ${version}  schemaVersion=${manifest.schemaVersion}  files=${manifest.files.length}` +
        `  tests=${manifest.tests.total}/${manifest.tests.passed}/${manifest.tests.failed}/${manifest.tests.skipped}` +
        `  releaseTag=${manifest.releaseTag || '(未填)'}`
    );
  } else {
    totalErrors += errors.length;
    console.log(`❌ ${version}  ${errors.length} 处问题`);
    for (const error of errors) console.log(`   - ${error}`);
  }
}

console.log(totalErrors ? `\n共 ${totalErrors} 处问题。` : '\n全部符合统一 schema。');
process.exit(totalErrors ? 1 : 0);
