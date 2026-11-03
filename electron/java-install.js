'use strict';

/**
 * 「设置 → Java 管理 → 安装 Java」的实现。
 *
 * 下载 Eclipse Adoptium（Temurin）的 **JRE**（默认；也支持 jdk）到
 * <userData>/java/，校验、解压、返回 java.exe 路径，由主进程登记授权。
 *
 * 为什么优先 JRE：启动器跑 mcdl.jar、启动游戏都只需要运行时；JRE 约 47 MB，
 * JDK 约 196 MB，整整 4 倍。只有「导出运行栈」会尝试 jstack，而 main.js 已经
 * 做了缺失降级。
 *
 * 国内镜像（清华 TUNA）：**不能**用 Adoptium 最新版的文件名去拼镜像地址——
 * TUNA 的同步总是滞后几天，拼出来的 URL 会 404，然后静默回退 GitHub（国内很慢）。
 * 正确做法是：读镜像目录列表 → 取镜像上真实存在的最高版本 → 再用 Adoptium 的
 * 精确版本接口拿该版本的官方 SHA-256 / size。镜像只搬字节，校验值仍来自官方。
 *
 * 下载层：单连接 + 断点续传（Range/.part）+ 空闲超时 + 慢速自动换源。
 * 取消或断网时保留 .part，下次从断点继续，不再每次从 0 重下 200 MB。
 *
 * 完整性校验是必须的：落盘后先比对 size / SHA-256，通过才允许解压。
 * 拿不到 SHA-256 时中止安装，不下载、不解压。
 */

const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const { createHash } = require('node:crypto');
const { spawn } = require('node:child_process');

const ADOPTIUM_BIN = 'https://api.adoptium.net/v3/binary/latest';
const ADOPTIUM_ASSETS = 'https://api.adoptium.net/v3/assets/latest';
const ADOPTIUM_VERSION_ASSETS = 'https://api.adoptium.net/v3/assets/version';
// 国内镜像：清华 TUNA 对 Adoptium 的 GitHub release 资产做了同步，目录结构和
// 文件名与官方完全一致（<major>/<jdk|jre>/<arch>/windows/<同一个 zip>）。
const TUNA_ADOPTIUM = 'https://mirrors.tuna.tsinghua.edu.cn/Adoptium';
const JAVA_SOURCE_KEYS = ['auto', 'official', 'mirror'];
const IMAGE_TYPES = ['jre', 'jdk'];
// JRE 足够跑 mcdl 与游戏；只有明确要 jstack 等 JDK 工具时才用 jdk。
const DEFAULT_IMAGE_TYPE = 'jre';
const SUPPORTED_MAJORS = [8, 11, 17, 21, 25];
const MAX_DOWNLOAD_BYTES = 400 * 1024 * 1024;
const SHA256_HEX = /^[a-f0-9]{64}$/;

// 元数据请求（镜像目录 / 版本接口）最长 15 秒；卡住就换源，不能让界面无限转圈。
const METADATA_TIMEOUT_MS = 15000;
// 下载中 20 秒没有收到任何字节就认为连接已死，重试下一个源。
const IDLE_TIMEOUT_MS = 20000;
// 连续 15 秒平均速度低于 80 KB/s，且还有备用源时，主动换源。
// 180 MB 按 80 KB/s 要将近 40 分钟，换源几乎一定更快。
const SLOW_WINDOW_MS = 15000;
const SLOW_MIN_BYTES_PER_SEC = 80 * 1024;
const PROGRESS_INTERVAL_MS = 400;

function adoptiumArch() {
  if (process.arch === 'arm64') return 'aarch64';
  if (process.arch === 'ia32') return 'x86';
  return 'x64';
}

/** imageType 归一化：只认 jre / jdk，非法值回到默认 JRE。 */
function normalizeImageType(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase();
  return IMAGE_TYPES.includes(key) ? key : DEFAULT_IMAGE_TYPE;
}

function adoptiumUrl(major, imageType = DEFAULT_IMAGE_TYPE) {
  const feature = Number(major) || 21;
  return `${ADOPTIUM_BIN}/${feature}/windows/${adoptiumArch()}/${normalizeImageType(imageType)}/hotspot/normal/eclipse?project=jdk`;
}

/** assets 接口：同时给出 package.link / checksum / size。 */
function adoptiumAssetsUrl(major, imageType = DEFAULT_IMAGE_TYPE) {
  const feature = Number(major) || 21;
  return (
    `${ADOPTIUM_ASSETS}/${feature}/hotspot` +
    `?os=windows&architecture=${adoptiumArch()}&image_type=${normalizeImageType(imageType)}`
  );
}

/** 清华镜像里某个主版本 / 包类型 / 架构的目录。 */
function mirrorDirUrl(major, imageType = DEFAULT_IMAGE_TYPE, arch = adoptiumArch()) {
  const feature = Number(major) || 21;
  return `${TUNA_ADOPTIUM}/${feature}/${normalizeImageType(imageType)}/${arch || adoptiumArch()}/windows/`;
}

/** 精确版本接口：拿指定版本（如 17.0.20.1+1）的官方 checksum / size。 */
function exactVersionAssetsUrl(version, imageType = DEFAULT_IMAGE_TYPE, arch = adoptiumArch()) {
  return (
    `${ADOPTIUM_VERSION_ASSETS}/${encodeURIComponent(String(version || ''))}` +
    `?os=windows&architecture=${arch || adoptiumArch()}&image_type=${normalizeImageType(imageType)}`
  );
}

/**
 * 某个主版本的 GA 发布列表：一次返回多份 release，每份都带 package 的
 * checksum / size / name。镜像同步滞后时，用文件名在列表里精确匹配，
 * 比 /assets/version（对部分 21.x 版本会 404）可靠得多。
 */
function featureReleasesUrl(major, imageType = DEFAULT_IMAGE_TYPE, arch = adoptiumArch()) {
  const feature = Number(major) || 21;
  return (
    `https://api.adoptium.net/v3/assets/feature_releases/${feature}/ga` +
    `?os=windows&architecture=${arch || adoptiumArch()}` +
    `&image_type=${normalizeImageType(imageType)}&page_size=50&page=0`
  );
}

/**
 * 下载源：auto = 镜像优先、失败回退官方；official = 只走官方；mirror = 只走镜像。
 * 非法值一律按 auto 处理，避免坏设置把安装卡死。
 */
function normalizeJavaSource(value) {
  const key = String(value == null ? '' : value).trim().toLowerCase();
  return JAVA_SOURCE_KEYS.includes(key) ? key : 'auto';
}

/**
 * 从 Adoptium 的文件名解析出 major / imageType / arch / version。
 *
 *   OpenJDK21U-jdk_x64_windows_hotspot_21.0.13_9.zip  → 21.0.13+9
 *   OpenJDK17U-jre_x64_windows_hotspot_17.0.20.1_1.zip → 17.0.20.1+1
 *   OpenJDK8U-jre_x64_windows_hotspot_8u504b01.zip     → 8u504b01
 *
 * 官方把 build 号写成 `_9`，精确版本接口要 `+9`；Java 8 的 `8u504b01`
 * 本身就是合法版本号，不要动。
 */
function versionInfoFromFileName(fileName) {
  const match = /^OpenJDK(\d+)U-(jdk|jre)_([A-Za-z0-9]+)_windows_hotspot_(.+)\.zip$/i
    .exec(String(fileName || ''));
  if (!match) return null;

  const rawVersion = match[4];
  const version = rawVersion.includes('_')
    ? rawVersion.replace(/_([^_]*)$/, '+$1')
    : rawVersion;

  return {
    major: Number(match[1]),
    imageType: match[2].toLowerCase(),
    arch: match[3],
    version,
    file: String(fileName)
  };
}

/** 版本号比较：按数字段比，够用于 21.0.13+9 / 8u504b01。 */
function compareJavaVersions(a, b) {
  const left = (String(a || '').match(/\d+/g) || []).map(Number);
  const right = (String(b || '').match(/\d+/g) || []).map(Number);
  const length = Math.max(left.length, right.length);

  for (let i = 0; i < length; i += 1) {
    const x = left[i] === undefined ? 0 : left[i];
    const y = right[i] === undefined ? 0 : right[i];
    if (x !== y) return x - y;
  }
  return 0;
}

/**
 * 解析清华镜像的目录列表 HTML，返回镜像上真实存在的安装包（版本从高到低）。
 *
 * 只认 OpenJDK 的标准 zip 文件名，并核对 major / jdk|jre / 架构，避免把
 * `.msi`、别的架构或别的包类型选进来。
 */
function parseMirrorListing(html, { major, imageType = DEFAULT_IMAGE_TYPE, arch = adoptiumArch() } = {}) {
  const feature = Number(major) || 21;
  const type = normalizeImageType(imageType);
  const targetArch = arch || adoptiumArch();
  const dir = mirrorDirUrl(feature, type, targetArch);
  const found = new Map();
  const hrefPattern = /href=["']([^"']+\.zip)["']/gi;
  let match;

  while ((match = hrefPattern.exec(String(html || '')))) {
    let file = '';
    try {
      file = decodeURIComponent(String(match[1]).split('/').pop() || '');
    } catch {
      file = String(match[1]).split('/').pop() || '';
    }

    const info = versionInfoFromFileName(file);
    if (!info) continue;
    if (info.major !== feature || info.imageType !== type || info.arch !== targetArch) continue;

    found.set(info.file, {
      file: info.file,
      version: info.version,
      url: dir + encodeURIComponent(info.file)
    });
  }

  return Array.from(found.values()).sort((a, b) => compareJavaVersions(b.version, a.version));
}

/**
 * 从 Adoptium 的 GitHub 直链推导清华 TUNA 镜像地址。
 *
 * 注意：这个函数只服务于「官方最新版恰好已经在镜像上」的情况；真正的下载选源
 * 走 resolveMirrorSource()（读镜像目录，避免最新版 404）。保留它是因为
 * resolveDownloadSource() 还要给出一个「同版本镜像地址」供诊断 / 兼容测试。
 */
function mirrorUrlFor(link, major, arch, imageType = DEFAULT_IMAGE_TYPE) {
  let name = '';
  try {
    name = decodeURIComponent(new URL(String(link)).pathname.split('/').pop() || '');
  } catch {
    return '';
  }

  const info = versionInfoFromFileName(name);
  if (!info) return '';
  // 镜像路径里的 jdk/jre 以文件名本身为准；调用方传错也不会拼出 404 的路径。
  const feature = Number(major) || info.major || 21;
  const targetArch = arch || info.arch || adoptiumArch();
  return `${mirrorDirUrl(feature, info.imageType || imageType, targetArch)}${encodeURIComponent(name)}`;
}

/**
 * 按下载源模式给出候选地址（按顺序尝试）。保留给旧调用方 / 单测；
 * installJava 现在用 resolveDownloadCandidates()（每个候选带自己的校验值）。
 */
function downloadUrlsFor(source, mode) {
  const key = normalizeJavaSource(mode);
  const urls = [];
  if (key !== 'official' && source && source.mirrorUrl) urls.push(source.mirrorUrl);
  if (key !== 'mirror' && source && source.url) urls.push(source.url);
  if (urls.length === 0 && source && source.url) urls.push(source.url);
  return urls;
}

function stamp() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

async function exists(target) {
  try {
    await fs.access(target);
    return true;
  } catch {
    return false;
  }
}

function formatMb(bytes) {
  return (Number(bytes || 0) / (1024 * 1024)).toFixed(1) + ' MB';
}

function cancelError() {
  const error = new Error('已取消');
  error.name = 'AbortError';
  error.code = 'ABORT_ERR';
  return error;
}

function isAbortError(error) {
  return Boolean(error && (error.name === 'AbortError' || error.code === 'ABORT_ERR'));
}

// ---------------- 校验相关的纯逻辑（可单测） ----------------

function normalizeSha256(value) {
  const raw = String(value == null ? '' : value).trim().toLowerCase();
  return SHA256_HEX.test(raw) ? raw : '';
}

function sha256Matches(expected, actual) {
  const a = normalizeSha256(expected);
  const b = normalizeSha256(actual);
  if (!a || !b) return false;
  return a === b;
}

/**
 * 从 assets/latest 的响应里取出第一个可用包。
 * 正常返回 { link, checksum, size }；结构不对 / 数组为空 / 没有 package
 * 时返回 null。缺 checksum 时 checksum 为空串，调用方必须拒绝。
 */
function pickAdoptiumAsset(payload) {
  if (!Array.isArray(payload) || payload.length === 0) return null;

  const first = payload[0];
  const pkg = first && first.binary && first.binary.package;
  if (!pkg || typeof pkg !== 'object') return null;

  const link = typeof pkg.link === 'string' ? pkg.link.trim() : '';
  if (!link) return null;

  const size = Number(pkg.size);
  return {
    link,
    checksum: normalizeSha256(pkg.checksum),
    size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0
  };
}

/**
 * 从 /v3/assets/version/<version> 的响应里取出指定 imageType 的包。
 *
 * 注意结构与 assets/latest 不同：
 *   assets/latest   → [ { binary: { package } } ]
 *   assets/version  → [ { binaries: [ { image_type, package } ] } ]
 *
 * @returns {{link:string, checksum:string, size:number, version:string}|null}
 */
function pickExactVersionAsset(payload, imageType = DEFAULT_IMAGE_TYPE) {
  if (!Array.isArray(payload) || payload.length === 0) return null;
  const type = normalizeImageType(imageType);

  for (const release of payload) {
    if (!release || !Array.isArray(release.binaries)) continue;

    for (const binary of release.binaries) {
      if (!binary || binary.image_type !== type) continue;
      if (binary.os && binary.os !== 'windows') continue;

      const pkg = binary.package;
      if (!pkg || typeof pkg !== 'object') continue;
      const link = typeof pkg.link === 'string' ? pkg.link.trim() : '';
      if (!link) continue;

      const size = Number(pkg.size);
      return {
        link,
        checksum: normalizeSha256(pkg.checksum),
        size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0,
        version: (release.version_data && release.version_data.semver) || ''
      };
    }
  }

  return null;
}

/**
 * 从 /v3/assets/feature_releases 的响应里，按 package 文件名精确匹配镜像文件。
 *
 * @param {unknown} payload
 * @param {string} fileName 镜像上的文件名
 * @param {string} [imageType]
 * @returns {{link:string, checksum:string, size:number, version:string}|null}
 */
function pickFeatureReleaseAsset(payload, fileName, imageType = DEFAULT_IMAGE_TYPE) {
  if (!Array.isArray(payload) || !fileName) return null;
  const type = normalizeImageType(imageType);
  const target = String(fileName);

  for (const release of payload) {
    if (!release || !Array.isArray(release.binaries)) continue;

    for (const binary of release.binaries) {
      if (!binary || binary.image_type !== type) continue;
      if (binary.os && binary.os !== 'windows') continue;

      const pkg = binary.package;
      if (!pkg || typeof pkg !== 'object') continue;
      const link = typeof pkg.link === 'string' ? pkg.link.trim() : '';
      if (!link) continue;

      let name = '';
      try {
        name = decodeURIComponent(new URL(link).pathname.split('/').pop() || '');
      } catch {
        name = '';
      }
      if (name !== target) continue;

      const size = Number(pkg.size);
      return {
        link,
        checksum: normalizeSha256(pkg.checksum),
        size: Number.isFinite(size) && size > 0 ? Math.floor(size) : 0,
        version: (release.version_data && release.version_data.semver) || ''
      };
    }
  }

  return null;
}

function checksumMismatchMessage(expected, actual) {
  return (
    `Java 下载校验失败：期望 SHA-256 ${expected}，实际 ${actual}。` +
    '可能是网络被劫持或 CDN 返回了错误内容，请重试或改用「选择 Java…」手动指定。'
  );
}

function sizeMismatchMessage(expected, actual) {
  return (
    `Java 下载校验失败：期望大小 ${expected} 字节（${formatMb(expected)}），` +
    `实际 ${actual} 字节（${formatMb(actual)}）。` +
    '下载可能被截断或 CDN 返回了错误内容，请重试或改用「选择 Java…」手动指定。'
  );
}

function missingChecksumMessage(detail = '') {
  const reason = String(detail || '').trim();
  return (
    'Adoptium 未提供该 Java 包的校验值，为避免下载到被篡改的包，已中止安装。' +
    (reason ? `（${reason}）` : '') +
    '请稍后重试或改用系统里已有的 Java。'
  );
}

/** 流式算文件 SHA-256（不把整个 zip 读进内存）。 */
async function computeSha256(file) {
  const hash = createHash('sha256');
  const stream = fsSync.createReadStream(file);
  try {
    for await (const chunk of stream) hash.update(chunk);
  } catch (error) {
    stream.destroy();
    throw error;
  }
  return hash.digest('hex');
}

/**
 * 校验落盘的安装包。必须在解压之前调用。
 *
 * - SHA-256 是必填：缺失即拒绝（删文件后抛错）；
 * - 有 size：先比大小，不符即失败；
 * - 再流式算 SHA-256 比对。
 *
 * 校验失败时删除文件并抛出可读中文错误。
 */
async function verifyDownload(file, expected = {}) {
  const expectedSha = normalizeSha256(expected.sha256);
  const rawSize = Number(expected.size);
  const expectedSize = Number.isFinite(rawSize) && rawSize > 0 ? Math.floor(rawSize) : 0;

  if (!expectedSha) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw new Error(missingChecksumMessage('下载任务没有可用的 SHA-256 校验值'));
  }

  const stat = await fs.stat(file);
  const bytes = stat.size;

  try {
    if (expectedSize && bytes !== expectedSize) {
      throw new Error(sizeMismatchMessage(expectedSize, bytes));
    }

    const actual = await computeSha256(file);
    if (!sha256Matches(expectedSha, actual)) {
      throw new Error(checksumMismatchMessage(expectedSha, actual));
    }

    return {
      verified: true,
      sha256Checked: true,
      sizeChecked: Boolean(expectedSize),
      bytes,
      sha256: actual
    };
  } catch (error) {
    await fs.rm(file, { force: true }).catch(() => {});
    throw error;
  }
}

// ---------------- 文件 / 进程相关 ----------------

/** 在解压目录里找 bin/java.exe（zip 顶层通常是一个 jdk/jre 目录）。 */
async function findJavaExe(root) {
  const direct = path.join(root, 'bin', 'java.exe');
  if (await exists(direct)) return direct;

  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return '';
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(root, entry.name, 'bin', 'java.exe');
    if (await exists(candidate)) return candidate;
  }
  return '';
}

function runTar(zipFile, destDir) {
  return new Promise((resolve, reject) => {
    const tar = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'tar.exe');
    const bin = fsSync.existsSync(tar) ? tar : 'tar';
    const child = spawn(bin, ['-xf', zipFile, '-C', destDir], { windowsHide: true, stdio: 'ignore' });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) resolve(true);
      else reject(new Error(`解压 Java 失败（tar 退出码 ${code}）`));
    });
  });
}

/**
 * 元数据请求：带 15 秒超时；用户取消时抛 AbortError。
 * @returns {Promise<Response>}
 */
async function fetchMetadata(url, { signal, fetchImpl, headers } = {}) {
  const http = typeof fetchImpl === 'function' ? fetchImpl : fetch;
  const controller = new AbortController();
  let timedOut = false;

  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) throw cancelError();
    signal.addEventListener('abort', onAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, METADATA_TIMEOUT_MS);

  try {
    return await http(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers: headers || { accept: '*/*' }
    });
  } catch (error) {
    if (signal && signal.aborted) throw cancelError();
    if (timedOut) {
      const timeoutError = new Error(`请求超时（${METADATA_TIMEOUT_MS / 1000} 秒）：${url}`);
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
}

/**
 * 流式下载到文件（支持断点续传 / 空闲超时 / 慢速换源）。
 *
 * @param {string} url
 * @param {string} file              .part 文件；存在且非空时自动 Range 续传
 * @param {object} options
 * @param {(text:string, percent:number|null)=>void} [options.onProgress]
 * @param {AbortSignal} [options.signal]
 * @param {Function} [options.fetchImpl]
 * @param {number} [options.expectedSize] 候选包的官方大小（用于判断是否已下完）
 * @param {boolean} [options.canFallback] 是否还有备用源（决定「慢速」是否值得换源）
 * @returns {Promise<{bytes:number, resumed:boolean}>}
 */
async function downloadToFile(url, file, options = {}) {
  const fetchImpl = typeof options.fetchImpl === 'function' ? options.fetchImpl : fetch;
  const expectedSize = Number(options.expectedSize) || 0;

  let have = 0;
  try {
    const stat = await fs.stat(file);
    have = stat.size;
  } catch {
    have = 0;
  }

  if (expectedSize && have > expectedSize) {
    await fs.rm(file, { force: true }).catch(() => {});
    have = 0;
  }
  if (expectedSize && have === expectedSize) {
    return { bytes: have, resumed: true };
  }

  const controller = new AbortController();
  let userAborted = false;
  let idleTimedOut = false;
  let slowFallback = false;
  let idleTimer = null;

  const onUserAbort = () => {
    userAborted = true;
    controller.abort();
  };
  if (options.signal) {
    if (options.signal.aborted) throw cancelError();
    options.signal.addEventListener('abort', onUserAbort, { once: true });
  }

  const resetIdleTimer = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimedOut = true;
      controller.abort();
    }, IDLE_TIMEOUT_MS);
  };

  let handle = null;
  let received = have;
  let total = 0;
  const startedAt = Date.now();
  const startBytes = have;
  let lastReportAt = 0;
  let windowStart = Date.now();
  let windowBytes = have;
  let lastProgressText = '';

  const report = (force = false) => {
    if (typeof options.onProgress !== 'function') return;
    const now = Date.now();
    if (!force && now - lastReportAt < PROGRESS_INTERVAL_MS) return;
    lastReportAt = now;

    const elapsed = Math.max(0.001, (now - startedAt) / 1000);
    const speed = Math.max(0, (received - startBytes) / elapsed);
    const percent = total ? Math.min(99, Math.round((received / total) * 100)) : null;
    const remain = total && speed > 0 ? Math.max(0, (total - received) / speed) : 0;
    const remainText = remain > 0
      ? `，剩余约 ${remain >= 60 ? `${Math.ceil(remain / 60)} 分钟` : `${Math.ceil(remain)} 秒`}`
      : '';
    const text = total
      ? `正在下载 Java ${formatMb(received)} / ${formatMb(total)}（${percent}%，${formatMb(speed)}/s${remainText}）`
      : `正在下载 Java ${formatMb(received)}（${formatMb(speed)}/s）`;

    if (text !== lastProgressText) {
      lastProgressText = text;
      options.onProgress(text, percent);
    }
  };

  try {
    resetIdleTimer();
    const headers = have > 0 ? { Range: `bytes=${have}-` } : {};
    const response = await fetchImpl(url, {
      signal: controller.signal,
      redirect: 'follow',
      headers
    });

    if (response.status === 416 && have > 0) {
      // 本地 .part 已经不小于远端文件：当成本地已完整，交给校验决定。
      received = have;
      return { bytes: received, resumed: true };
    }
    if (!response.ok) {
      throw new Error(`下载 Java 失败（HTTP ${response.status}）`);
    }
    if (!response.body) {
      throw new Error('下载 Java 失败：服务器没有返回内容');
    }

    const partial = response.status === 206;
    let append = have > 0 && partial;
    if (have > 0 && !partial) {
      // 服务器不支持 Range：从头写，避免把整包拼到旧数据后面。
      append = false;
      have = 0;
      received = 0;
    }

    const contentLength = Number(response.headers.get('content-length')) || 0;
    total = contentLength ? contentLength + (append ? have : 0) : 0;
    if (total > MAX_DOWNLOAD_BYTES) {
      throw new Error(`下载包过大（${formatMb(total)}），已中止`);
    }

    handle = await fs.open(file, append ? 'a' : 'w');
    windowStart = Date.now();
    windowBytes = received;

    for await (const chunk of response.body) {
      const buffer = Buffer.from(chunk);
      received += buffer.length;
      if (received > MAX_DOWNLOAD_BYTES) throw new Error('下载包超过大小上限，已中止');
      await handle.write(buffer);
      resetIdleTimer();
      report();

      if (options.canFallback) {
        const windowElapsed = (Date.now() - windowStart) / 1000;
        if (windowElapsed >= SLOW_WINDOW_MS / 1000) {
          const speed = (received - windowBytes) / windowElapsed;
          if (speed < SLOW_MIN_BYTES_PER_SEC) {
            slowFallback = true;
            throw new Error(
              `当前下载源过慢（${formatMb(speed)}/s），换下一个源重试`
            );
          }
          windowStart = Date.now();
          windowBytes = received;
        }
      }
    }

    if (received < 1024 * 1024 && !expectedSize) {
      throw new Error('下载到的 Java 安装包异常（文件太小）');
    }
    report(true);
    return { bytes: received, resumed: have > 0 };
  } catch (error) {
    if (userAborted) throw cancelError();
    if (idleTimedOut) {
      const timeoutError = new Error(
        `下载超时（${IDLE_TIMEOUT_MS / 1000} 秒没有收到数据），已保留断点`
      );
      timeoutError.code = 'ETIMEDOUT';
      throw timeoutError;
    }
    if (slowFallback) throw error;
    throw error;
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    if (options.signal) options.signal.removeEventListener('abort', onUserAbort);
    if (handle) await handle.close().catch(() => {});
  }
}

/**
 * 清华镜像源：读目录列表，取镜像上真实存在的最高版本，再向 Adoptium 精确版本
 * 接口要该版本的官方 SHA-256 / size。
 *
 * @returns {Promise<{url:string, source:'mirror', version:string, sha256:string, size:number, file:string}>}
 */
async function resolveMirrorSource(major, options = {}) {
  const imageType = normalizeImageType(options.imageType);
  const arch = adoptiumArch();
  const feature = Number(major) || 21;
  const listUrl = mirrorDirUrl(feature, imageType, arch);

  const response = await fetchMetadata(listUrl, options);
  if (!response.ok) {
    throw new Error(`镜像目录返回 HTTP ${response.status}`);
  }

  const html = await response.text();
  const items = parseMirrorListing(html, { major: feature, imageType, arch });
  if (items.length === 0) {
    throw new Error(`镜像目录里没有 Java ${feature} 的 ${imageType} 安装包`);
  }

  const best = items[0];
  const log = typeof options.log === 'function' ? options.log : () => {};

  // 优先用 feature_releases：一次拿到该主版本多份 release 的 checksum，
  // 按镜像文件名精确匹配。比 /assets/version 可靠——21.x 的某些精确版本会 404。
  let asset = null;
  try {
    const releasesResponse = await fetchMetadata(featureReleasesUrl(feature, imageType, arch), options);
    if (releasesResponse.ok) {
      asset = pickFeatureReleaseAsset(await releasesResponse.json(), best.file, imageType);
    }
  } catch (error) {
    if (isAbortError(error)) throw error;
    log(`读取 Adoptium 发布列表失败：${error.message}`);
  }

  if (!asset) {
    // 兼容旧接口：部分镜像版本不在第一页 release 列表里时再试精确版本。
    const metaResponse = await fetchMetadata(
      exactVersionAssetsUrl(best.version, imageType, arch),
      options
    );
    if (!metaResponse.ok) {
      throw new Error(`镜像版本 ${best.version} 的官方信息返回 HTTP ${metaResponse.status}`);
    }
    asset = pickExactVersionAsset(await metaResponse.json(), imageType);
  }

  if (!asset) {
    throw new Error(`Adoptium 发布列表里没有 ${best.file} 的 ${imageType} 包`);
  }
  if (!asset.checksum) {
    throw new Error(`Adoptium 没有提供 ${best.version} 的合法 SHA-256`);
  }

  // 发布列表按文件名匹配，正常一定一致；这里再防一层，避免拿错校验值。
  let expectedName = '';
  try {
    expectedName = decodeURIComponent(new URL(asset.link).pathname.split('/').pop() || '');
  } catch {
    expectedName = '';
  }
  if (expectedName && expectedName !== best.file) {
    throw new Error(`镜像文件 ${best.file} 与官方 ${expectedName} 不一致`);
  }

  return {
    url: best.url,
    source: 'mirror',
    version: best.version,
    sha256: asset.checksum,
    size: asset.size,
    file: best.file
  };
}

/**
 * 官方最新版：查 assets/latest 拿 link / checksum / size。
 *
 * 没有降级：binary/latest 直链既给不出 SHA-256，也给不出字节数，走那条路
 * 等于下载并执行未校验的可执行文件。
 */
async function resolveDownloadSource(major, options = {}) {
  const imageType = normalizeImageType(options.imageType);
  const response = await fetchMetadata(adoptiumAssetsUrl(major, imageType), {
    ...options,
    headers: { accept: 'application/json' }
  });

  if (!response.ok) {
    throw new Error(missingChecksumMessage(`assets 接口返回 HTTP ${response.status}`));
  }

  let asset;
  try {
    asset = pickAdoptiumAsset(await response.json());
  } catch (error) {
    if (isAbortError(error)) throw error;
    throw new Error(missingChecksumMessage((error && error.message) || String(error)));
  }

  if (!asset) {
    throw new Error(missingChecksumMessage('响应里没有可用的 Java 包（binary.package 缺失）'));
  }
  if (!asset.checksum) {
    throw new Error(missingChecksumMessage('binary.package.checksum 为空或不是合法 SHA-256'));
  }

  const info = versionInfoFromFileName((() => {
    try {
      return decodeURIComponent(new URL(asset.link).pathname.split('/').pop() || '');
    } catch {
      return '';
    }
  })());

  return {
    url: asset.link,
    mirrorUrl: mirrorUrlFor(asset.link, major, adoptiumArch(), imageType),
    sha256: asset.checksum,
    size: asset.size,
    version: info ? info.version : '',
    file: info ? info.file : '',
    imageType,
    source: 'official',
    degraded: false,
    reason: ''
  };
}

/**
 * 组装候选下载源（每个候选带自己的官方校验值）。
 *
 * - auto：镜像（镜像上真实存在的最新版）→ 官方最新版；
 * - mirror：镜像，失败后仍回退官方（宁可慢也不要装不上）；
 * - official：只官方。
 *
 * @returns {Promise<Array<{url:string, source:'mirror'|'official', version:string, sha256:string, size:number, file?:string}>>}
 */
async function resolveDownloadCandidates(major, options = {}) {
  const mode = normalizeJavaSource(options.mode);
  const imageType = normalizeImageType(options.imageType);
  const log = typeof options.log === 'function' ? options.log : () => {};
  const candidates = [];
  const failures = [];

  const trySource = async (source) => {
    try {
      const item = source === 'mirror'
        ? await resolveMirrorSource(major, { ...options, imageType })
        : await resolveDownloadSource(major, { ...options, imageType });

      const url = item.url;
      if (!url || candidates.some((candidate) => candidate.url === url)) return null;
      candidates.push({
        url,
        source,
        version: item.version || '',
        sha256: item.sha256,
        size: item.size || 0,
        file: item.file || ''
      });
      log(`候选源 ${source}：Java ${item.version || major}（${formatMb(item.size || 0)}）`);
      return item;
    } catch (error) {
      if (isAbortError(error)) throw error;
      failures.push({ source, message: (error && error.message) || String(error) });
      log(`${source} 源不可用：${error && error.message ? error.message : error}`);
      return null;
    }
  };

  if (mode !== 'official') {
    await trySource('mirror');
  }
  if (mode !== 'mirror' || candidates.length === 0) {
    await trySource('official');
  }

  if (candidates.length === 0) {
    const detail = failures.map((item) => `${item.source}：${item.message}`).join('；');
    throw new Error(
      `没有可用的 Java 下载源${detail ? `（${detail}）` : ''}。` +
      '请检查网络后重试，或在「设置 → Java」里手动选择本机已有的 Java。'
    );
  }

  return candidates;
}

/** <destRoot>/java 里已经装好的同主版本（避免重复下载）。 */
async function findInstalled(root, major) {
  let entries = [];
  try {
    entries = await fs.readdir(root, { withFileTypes: true });
  } catch {
    return '';
  }

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!new RegExp(`(^|[-_])${Number(major)}([-_.]|$)`).test(entry.name)) continue;
    const found = await findJavaExe(path.join(root, entry.name));
    if (found) return found;
  }
  return '';
}

function safePartVersion(version) {
  const value = String(version || 'latest').replace(/[^A-Za-z0-9._+-]/g, '_');
  return value || 'latest';
}

/**
 * 安装一个 Java 运行时。
 *
 * 流程：镜像目录取最高可用版本（校验值来自官方精确版本接口）→ 官方最新版兜底
 * → 逐个候选下载（Range 续传 / 空闲超时 / 慢速换源）→ 校验 → 解压 → 定位 java.exe。
 *
 * @param {{major:number, destRoot:string, source?:string, imageType?:string,
 *   onProgress?:Function, signal?:AbortSignal, fetchImpl?:Function, log?:Function}} options
 */
async function installJava(options = {}) {
  const major = SUPPORTED_MAJORS.includes(Number(options.major)) ? Number(options.major) : 21;
  const imageType = normalizeImageType(options.imageType);
  const destRoot = path.resolve(String(options.destRoot || ''));
  if (!destRoot) throw new Error('缺少 Java 安装目录');
  await fs.mkdir(destRoot, { recursive: true });

  const report = typeof options.onProgress === 'function' ? options.onProgress : () => {};
  const log = typeof options.log === 'function' ? options.log : () => {};

  const existing = await findInstalled(destRoot, major);
  if (existing) {
    report(`已存在 Java ${major}：${existing}`, 100);
    return {
      javaPath: existing,
      home: path.dirname(path.dirname(existing)),
      major,
      imageType,
      url: '',
      source: '',
      version: '',
      reused: true,
      downloadedBytes: 0,
      verified: false,
      unverified: false,
      sha256: ''
    };
  }

  report(`正在查询 Java ${major}（${imageType.toUpperCase()}）下载信息…`, null);
  const mode = normalizeJavaSource(options.source);
  const candidates = await resolveDownloadCandidates(major, {
    ...options,
    mode,
    imageType,
    log
  });

  const downloadDir = path.join(destRoot, '.download');
  const work = path.join(destRoot, `.extract-${major}-${stamp()}`);
  await fs.mkdir(downloadDir, { recursive: true });
  await fs.mkdir(work, { recursive: true });

  let used = null;
  let integrity = null;
  let bytes = 0;
  let lastError = null;

  try {
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i];
      const partFile = path.join(
        downloadDir,
        `temurin-${major}-${safePartVersion(candidate.version)}.part`
      );
      const canFallback = i < candidates.length - 1;

      report(
        `正在从${candidate.source === 'mirror' ? '国内镜像' : '官方源'}下载 Java ${major}` +
        `${candidate.size ? `（${formatMb(candidate.size)}）` : ''}…`,
        null
      );
      log(
        `下载 Java ${major} ${imageType} ${candidate.version || ''}：` +
        `${candidate.source} ${candidate.url}`
      );

      try {
        const downloaded = await downloadToFile(candidate.url, partFile, {
          onProgress: report,
          signal: options.signal,
          fetchImpl: options.fetchImpl,
          expectedSize: candidate.size,
          canFallback
        });
        bytes = downloaded.bytes;

        report('下载完成，正在校验 SHA-256…', null);
        integrity = await verifyDownload(partFile, {
          sha256: candidate.sha256,
          size: candidate.size
        });

        used = candidate;
        break;
      } catch (error) {
        if (isAbortError(error)) throw error;
        lastError = error;
        log(`下载源失败（${candidate.source}）：${error.message}`);
        if (canFallback) {
          report('这个下载源不可用，正在换下一个源重试…', null);
        }
      }
    }

    if (!used || !integrity) {
      throw lastError || new Error('下载 Java 失败（没有可用的下载源）');
    }

    report('校验通过，正在解压…', null);

    const zipFile = path.join(work, 'java.zip');
    const partFile = path.join(
      downloadDir,
      `temurin-${major}-${safePartVersion(used.version)}.part`
    );
    try {
      await fs.rename(partFile, zipFile);
    } catch {
      await fs.copyFile(partFile, zipFile);
      await fs.rm(partFile, { force: true }).catch(() => {});
    }

    const extractDir = path.join(work, 'extract');
    await fs.mkdir(extractDir, { recursive: true });
    await runTar(zipFile, extractDir);

    const javaPath = await findJavaExe(extractDir);
    if (!javaPath) {
      throw new Error('解压后的 Java 里没有找到 bin/java.exe');
    }

    // 统一放到 <destRoot>/temurin-<major>，重复安装时直接复用这一份。
    const home = path.join(destRoot, `temurin-${major}`);
    if (await exists(home)) {
      await fs.rm(home, { recursive: true, force: true });
    }
    const extractedHome = path.dirname(path.dirname(javaPath));
    try {
      await fs.rename(extractedHome, home);
    } catch {
      await fs.cp(extractedHome, home, { recursive: true });
    }

    const finalPath = path.join(home, 'bin', 'java.exe');
    if (!(await exists(finalPath))) {
      throw new Error('Java 落盘后找不到 bin/java.exe');
    }

    // 只清理已经成功用掉的那个断点；其它版本的 .part 留着，下次还能续传。
    await fs.rm(partFile, { force: true }).catch(() => {});
    report(`Java ${major} 已安装（SHA-256 校验通过）：${finalPath}`, 100);
    log(`安装完成：${finalPath}（来源 ${used.source}，${formatMb(bytes)}）`);

    return {
      javaPath: finalPath,
      home,
      major,
      imageType,
      url: used.url,
      source: used.source,
      version: used.version,
      reused: false,
      downloadedBytes: bytes,
      verified: true,
      unverified: false,
      sha256: integrity.sha256
    };
  } finally {
    // 只删解压临时目录；.download 里的 .part 是断点，必须保留。
    await fs.rm(work, { recursive: true, force: true }).catch(() => {});
  }
}

module.exports = {
  SUPPORTED_MAJORS,
  MAX_DOWNLOAD_BYTES,
  JAVA_SOURCE_KEYS,
  IMAGE_TYPES,
  DEFAULT_IMAGE_TYPE,
  TUNA_ADOPTIUM,
  METADATA_TIMEOUT_MS,
  IDLE_TIMEOUT_MS,
  adoptiumUrl,
  adoptiumAssetsUrl,
  exactVersionAssetsUrl,
  featureReleasesUrl,
  mirrorDirUrl,
  adoptiumArch,
  normalizeImageType,
  normalizeJavaSource,
  versionInfoFromFileName,
  compareJavaVersions,
  parseMirrorListing,
  mirrorUrlFor,
  downloadUrlsFor,
  normalizeSha256,
  sha256Matches,
  pickAdoptiumAsset,
  pickExactVersionAsset,
  pickFeatureReleaseAsset,
  computeSha256,
  verifyDownload,
  checksumMismatchMessage,
  sizeMismatchMessage,
  missingChecksumMessage,
  resolveDownloadSource,
  resolveMirrorSource,
  resolveDownloadCandidates,
  downloadToFile,
  installJava,
  findInstalled
};
