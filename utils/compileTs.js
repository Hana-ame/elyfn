// utils/compileTs.js
const { spawn } = require('child_process');
const nodeModule = require('module');

const MAX_ESBUILD_OUTPUT_BYTES = 10 * 1024 * 1024;

function runSystemEsbuildCli(tsCode) {
  return new Promise((resolve, reject) => {
    const bin = process.env.ESBUILD_BINARY_PATH || 'esbuild';
    const useShell = process.platform === 'win32' && /\.(cmd|bat)$/i.test(bin);
    const child = spawn(bin, ['--loader=ts', '--format=cjs', '--target=node18'], {
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: useShell,
    });

    const stdoutChunks = [];
    const stderrChunks = [];
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const fail = (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };

    // 防止子进程提前退出导致 stdin 写入触发未捕获 EPIPE 崩溃主进程
    child.stdin.on('error', () => {});

    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      fail(new Error('System esbuild CLI timed out'));
    }, 10000);

    child.stdout.on('data', (chunk) => {
      stdoutBytes += chunk.length;
      if (stdoutBytes > MAX_ESBUILD_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        fail(new Error('System esbuild CLI output exceeded 10MB limit'));
        return;
      }
      stdoutChunks.push(chunk);
    });

    child.stderr.on('data', (chunk) => {
      stderrBytes += chunk.length;
      if (stderrBytes > MAX_ESBUILD_OUTPUT_BYTES) {
        child.kill('SIGKILL');
        fail(new Error('System esbuild CLI stderr exceeded 10MB limit'));
        return;
      }
      stderrChunks.push(chunk);
    });

    child.on('error', (err) => {
      fail(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code === 0) {
        resolve(Buffer.concat(stdoutChunks).toString('utf-8'));
      } else {
        const stderr = Buffer.concat(stderrChunks).toString('utf-8');
        reject(new Error(stderr.trim() || `esbuild CLI exited with code ${code}`));
      }
    });

    child.stdin.end(tsCode);
  });
}

/**
 * 4 级自动降级 TypeScript 编译链（兼容 Termux / ARM / 低配设备）：
 * 1. npm 原生 esbuild
 * 2. 系统 esbuild CLI（Termux 可通过 `pkg install esbuild` 安装）
 * 3. 纯 WASM 版 esbuild-wasm（零原生二进制依赖）
 * 4. Node.js 内置 module.stripTypeScriptTypes（仅支持可擦除类型 + CommonJS 导出）
 */
async function compileTs(rawCode, filename = 'function.ts') {
  // 1. 优先尝试 npm 安装的 esbuild（仅 MODULE_NOT_FOUND 降级）
  let esbuild = null;
  try {
    esbuild = require('esbuild');
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (esbuild) {
    const transformed = await esbuild.transform(rawCode, {
      loader: 'ts',
      format: 'cjs',
      target: 'node18',
      sourcefile: filename,
    });
    return { code: transformed.code, compiler: 'esbuild' };
  }

  // 2. 尝试系统 PATH 中的 esbuild 二进制（仅 ENOENT / EACCES 降级）
  try {
    const code = await runSystemEsbuildCli(rawCode);
    return { code, compiler: 'esbuild-cli' };
  } catch (err) {
    if (!err || (err.code !== 'ENOENT' && err.code !== 'EACCES')) throw err;
  }

  // 3. 尝试纯 WebAssembly 版 esbuild-wasm（仅 MODULE_NOT_FOUND 降级）
  let esbuildWasm = null;
  try {
    esbuildWasm = require('esbuild-wasm');
  } catch (err) {
    if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
  }
  if (esbuildWasm) {
    const transformed = await esbuildWasm.transform(rawCode, {
      loader: 'ts',
      format: 'cjs',
      target: 'node18',
      sourcefile: filename,
    });
    return { code: transformed.code, compiler: 'esbuild-wasm' };
  }

  // 4. 兜底：Node.js 22.18+/24+ 原生类型擦除（不会把 ESM export 转成 CJS）
  if (typeof nodeModule.stripTypeScriptTypes === 'function') {
    const stripped = nodeModule.stripTypeScriptTypes(rawCode);
    if (/^\s*(export|import)\s+/m.test(stripped)) {
      throw new Error(
        'Node.js stripTypeScriptTypes fallback does not convert ESM import/export to CJS. Use module.exports = { main, testCases }, or install esbuild / esbuild-wasm.'
      );
    }
    return { code: stripped, compiler: 'node-strip-types' };
  }

  throw new Error(
    'No TypeScript compiler available. Install "esbuild" (or on Termux run "pkg install esbuild" / "npm install esbuild-wasm"), or upgrade to Node.js >=22.18.'
  );
}

module.exports = compileTs;
module.exports.MAX_ESBUILD_OUTPUT_BYTES = MAX_ESBUILD_OUTPUT_BYTES;
