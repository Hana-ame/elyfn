// handlers/download.js
const fs = require('fs').promises;
const path = require('path');
const config = require('../config');
const { isValidFolder, isValidSourceFilename, assertNoSymlinkWithinBase } = require('../utils/validator');

module.exports = async ({ params, set }) => {
  const { folder, filename } = params;

  if (!isValidFolder(folder) || !isValidSourceFilename(filename)) {
    set.status = 400;
    return { error: 'Invalid folder or filename (only .js and .ts can be downloaded)' };
  }

  const folderDir = path.join(config.BASE_DIR, folder);
  const filePath = path.join(folderDir, filename);

  try {
    await assertNoSymlinkWithinBase(config.BASE_DIR, folderDir);
    const { realPath } = await assertNoSymlinkWithinBase(config.BASE_DIR, filePath, { requireFile: true });

    const content = await fs.readFile(realPath, 'utf-8');
    set.headers['Content-Type'] = filename.endsWith('.ts')
      ? 'application/typescript; charset=utf-8'
      : 'application/javascript; charset=utf-8';
    set.headers['Content-Disposition'] = `attachment; filename="${filename}"`;
    return content;
  } catch (err) {
    if (err.status === 403) {
      set.status = 403;
      return { error: err.message };
    }
    if (err.code === 'ENOENT') {
      set.status = 404;
      return { error: 'File not found' };
    }
    set.status = 500;
    return { error: 'Internal server error' };
  }
};
