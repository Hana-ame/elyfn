// utils/validator.js
// 仅允许字母、数字、下划线、横杠，防止路径遍历；并提供符号链接与 realpath 边界校验
const fs = require('fs').promises;
const path = require('path');

function isValidFolder(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]+$/.test(name);
}

// 上传与下载允许 .js 或 .ts
function isValidSourceFilename(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]+\.(js|ts)$/.test(name);
}

// 执行与删除允许 square.js、square.ts 或不带后缀的 square
function isValidFuncName(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_-]+(\.(js|ts))?$/.test(name);
}

function getBaseName(filename) {
  return filename.replace(/\.(js|ts)$/, '');
}

function createForbiddenPathError(message) {
  const err = new Error(message);
  err.status = 403;
  err.code = 'EPATHFORBIDDEN';
  return err;
}

function isWithinDirectory(baseRealPath, targetRealPath) {
  const rel = path.relative(baseRealPath, targetRealPath);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * 校验已存在的路径不是符号链接，且其 realpath 严格位于 path.resolve(baseDir) 之内。
 * 若路径不存在，抛出原始 ENOENT（或在 allowMissing=true 时返回 null）。
 */
async function assertNoSymlinkWithinBase(baseDir, targetPath, { allowMissing = false, requireFile = false } = {}) {
  const resolvedBase = path.resolve(baseDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isWithinDirectory(resolvedBase, resolvedTarget)) {
    throw createForbiddenPathError('Path escapes base directory');
  }

  let lstat;
  try {
    lstat = await fs.lstat(resolvedTarget);
  } catch (err) {
    if (allowMissing && err.code === 'ENOENT') return null;
    throw err;
  }

  if (lstat.isSymbolicLink()) {
    throw createForbiddenPathError('Symbolic links are not allowed');
  }
  if (requireFile && !lstat.isFile()) {
    const err = new Error('Not a regular file');
    err.code = 'ENOENT';
    throw err;
  }

  const baseReal = await fs.realpath(resolvedBase);
  const targetReal = await fs.realpath(resolvedTarget);
  if (!isWithinDirectory(baseReal, targetReal)) {
    throw createForbiddenPathError('Resolved path escapes base directory');
  }

  return { lstat, realPath: targetReal, baseReal };
}

module.exports = {
  isValidFolder,
  isValidSourceFilename,
  isValidFuncName,
  getBaseName,
  isWithinDirectory,
  assertNoSymlinkWithinBase,
};
