/** 把 builder 的默认安装器名改为实际资产名；先核对散列与字节数，避免重写错误清单。 */
const fs = require('node:fs');
const path = require('node:path');
const { createHash, randomUUID } = require('node:crypto');

function sha512Of(file) {
  const hash = createHash('sha512');
  const fd = fs.openSync(file, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let count;
    while ((count = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) {
      hash.update(buffer.subarray(0, count));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('base64');
}

function normalizeInstallerManifest(releaseDir, version, productName = 'NovelForge') {
  if (!/^\d+\.\d+\.\d+(?:-(?:(?:alpha|beta)\.\d+|\d{8}))?$/.test(version) ||
    !/^[A-Za-z0-9]+$/.test(productName)) throw new Error('Invalid installer identity');
  const name = `${productName}-${version}-Installer.exe`;
  const installer = path.join(releaseDir, `${productName}-${version}-Installer`, name);
  const info = fs.lstatSync(installer);
  if (!info.isFile() || info.size <= 0) throw new Error('Missing installer');
  const digest = sha512Of(installer);
  const manifests = ['latest.yml', 'beta.yml'].filter(file => fs.existsSync(path.join(releaseDir, file)));
  const expectedManifest = version.includes('-beta.') ? 'beta.yml' : 'latest.yml';
  if (manifests.length === 0 || (expectedManifest === 'latest.yml' && !manifests.includes('latest.yml'))) {
    throw new Error(`Missing ${expectedManifest}`);
  }
  let normalizedLatest;
  for (const file of manifests) {
    const manifestPath = path.join(releaseDir, file);
    const text = fs.readFileSync(manifestPath, 'utf8');
    const fileHashes = [...text.matchAll(/^\s+sha512:\s*(\S+)\s*$/gm)].map(match => match[1]);
    const topHash = /^sha512:\s*(\S+)\s*$/m.exec(text)?.[1];
    const fileSize = Number(/^\s+size:\s*(\d+)\s*$/m.exec(text)?.[1]);
    const versions = [...text.matchAll(/^version:\s*(\S+)\s*$/gm)];
    const urls = [...text.matchAll(/^\s+- url:\s*(\S+)\s*$/gm)];
    const paths = [...text.matchAll(/^path:\s*(\S+)\s*$/gm)];
    if (versions.length !== 1 || versions[0][1] !== version || urls.length !== 1 || paths.length !== 1 ||
      fileHashes.length !== 1 || fileHashes[0] !== digest || topHash !== digest || fileSize !== info.size) {
      throw new Error(`${file} 与实际安装包不一致`);
    }
    const normalized = text
      .replace(/^(\s+- url:)\s*\S+\s*$/m, `$1 ${name}`)
      .replace(/^(path:)\s*\S+\s*$/m, `$1 ${name}`);
    if (file === 'latest.yml') normalizedLatest = normalized;
    const temporary = `${manifestPath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, normalized, { flag: 'wx' });
      fs.renameSync(temporary, manifestPath);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
  if (expectedManifest === 'beta.yml' && !manifests.includes('beta.yml')) {
    // 旧 builder 只输出 latest.yml 时，从已核验的同构建元数据补 beta channel 文件。
    const target = path.join(releaseDir, 'beta.yml');
    const temporary = `${target}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(temporary, normalizedLatest, { flag: 'wx' });
      fs.renameSync(temporary, target);
    } finally {
      if (fs.existsSync(temporary)) fs.unlinkSync(temporary);
    }
  }
}

module.exports = { normalizeInstallerManifest };
