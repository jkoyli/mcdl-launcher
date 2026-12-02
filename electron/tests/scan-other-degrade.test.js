'use strict';

/**
 * 「扫描其他启动器」降级回归测试。
 *
 * 背景（实测事故）：
 *   mcdl 的目录识别要读其他启动器的配置。PCL2 的「启动文件夹」是 `名称>路径|名称2>路径2`
 *   字典，旧版 mcdl 直接把整条当路径交给 Paths.get() —— `>` 在 Windows 上是非法路径字符，
 *   于是 `mcdl --list-dirs` 以退出码 1 结束，界面上的「扫描实例」整页报错，连 HMCL 的目录
 *   也一起扫不到（哪怕扫描缓存里本来就有）。
 *
 * 现在锁两层：
 *   1. mcdl 侧认 `名称>路径`（Java 侧由 mcdl 自己的探针守，见 LauncherDirs.parseFolderEntry）；
 *   2. Electron 侧 `--list-dirs` 失败只降级成一条提示，不抛错 —— 缓存里的目录照样能用。
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');

const mcdl = require('../mcdl-service');

test('scanOtherGameDirs：成功时原样返回目录，error 为 null', async () => {
  const dirs = ['C:\\Games\\.minecraft', 'D:\\VMC2\\PCL\\.minecraft'];
  const result = await mcdl.scanOtherGameDirs(async () => dirs);

  assert.deepEqual(result.dirs, dirs);
  assert.equal(result.error, null);
});

test('scanOtherGameDirs：--list-dirs 失败时降级，不抛错', async () => {
  const failure = Object.assign(
    new Error('mcdl 执行失败（退出码 1）\n错误：Illegal char <>> at index 3: PCL>D:\\VMC2\\PCL\\PCL\\.minecraft'),
    { code: 1 }
  );

  const result = await mcdl.scanOtherGameDirs(async () => {
    throw failure;
  });

  assert.deepEqual(result.dirs, [], '失败时不应有任何新目录');
  assert.ok(result.error, '必须带回失败原因，界面才能提示');
  assert.equal(result.error.code, 1);
  assert.match(result.error.message, /退出码 1/);
  assert.match(result.error.message, /Illegal char/);
});

test('scanOtherGameDirs：非 Error 抛出物也能给出可读 message', async () => {
  const result = await mcdl.scanOtherGameDirs(async () => {
    throw 'boom';
  });

  assert.deepEqual(result.dirs, []);
  assert.equal(result.error.message, 'boom');
  assert.equal(result.error.code, null);
});

test('scanOtherGameDirs：默认走 findOtherGameDirs（导出仍是函数）', () => {
  assert.equal(typeof mcdl.scanOtherGameDirs, 'function');
  assert.equal(typeof mcdl.findOtherGameDirs, 'function');
});

test('parseGameDirs：mcdl 输出里带「名称>路径」前缀也不会把前缀当路径', () => {
  // 极端情况：即使将来 mcdl 又把带名字的条目打到 stdout，也只取盘符开始的真实路径。
  const output = [
    '检测到 1 个候选游戏目录：',
    '  PCL>D:\\VMC2\\PCL\\PCL\\.minecraft  ·  PCL，12 个版本',
    '默认使用：D:\\VMC2\\PCL\\PCL\\.minecraft'
  ].join('\n');

  assert.deepEqual(mcdl.parseGameDirs(output), ['D:\\VMC2\\PCL\\PCL\\.minecraft']);
});
