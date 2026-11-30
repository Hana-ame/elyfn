// utils/cleanupTmp.js
const fs = require('fs').promises;
const path = require('path');

const INSTANCE_TMP_PREFIX = `.tmp-p${process.pid}-`;
const DEFAULT_TMP_MAX_AGE_MS = 5 * 60 * 1000;

/**
 * 清理 functions 目录下可能因异常崩溃残留的 .tmp-* 临时文件：
 * 仅清理普通文件（dirent.isFile()），且满足本实例前缀或超过最大存活时间。
 */
async function cleanupTmpFiles(baseDir, options = {}) {
  const maxAgeMs = typeof options.maxAgeMs === 'number' ? options.maxAgeMs : DEFAULT_TMP_MAX_AGE_MS;
  const instancePrefix = options.instancePrefix || INSTANCE_TMP_PREFIX;
  const now = Date.now();

  try {
    await fs.mkdir(baseDir, { recursive: true });
    const entries = await fs.readdir(baseDir, { withFileTypes: true });
    for (const dirent of entries) {
      if (!dirent.isDirectory() || dirent.isSymbolicLink()) continue;
      const folderPath = path.join(baseDir, dirent.name);
      const files = await fs.readdir(folderPath, { withFileTypes: true });
      for (const fileDirent of files) {
        if (!fileDirent.isFile() || fileDirent.isSymbolicLink()) continue;
        if (!fileDirent.name.startsWith('.tmp-')) continue;

        const filePath = path.join(folderPath, fileDirent.name);
        const isOwnInstance = fileDirent.name.startsWith(instancePrefix);
        let shouldDelete = isOwnInstance;

        if (!shouldDelete) {
          try {
            const stat = await fs.lstat(filePath);
            if (stat.isFile() && !stat.isSymbolicLink() && now - stat.mtimeMs >= maxAgeMs) {
              shouldDelete = true;
            }
          } catch {
            continue;
          }
        }

        if (shouldDelete) {
          await fs.unlink(filePath).catch(() => {});
        }
      }
    }
  } catch (err) {
    console.warn('[WARNING] Failed to clean up temporary files:', err.message);
  }
}

module.exports = { cleanupTmpFiles, INSTANCE_TMP_PREFIX, DEFAULT_TMP_MAX_AGE_MS };
