// utils/runInWorker.js
const { Worker } = require('worker_threads');
const path = require('path');
const config = require('../config');

// 独立并发池：同步执行、异步任务、管理测试三池隔离，避免长耗时异步任务或公网流量锁死其他池
const pools = {
  execute: { active: 0 },
  asyncExecute: { active: 0 },
  test: { active: 0 },
};
const runningWorkers = new Set();

const SAFE_BASE_ENV_UPPER = new Set([
  'NODE_ENV',
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'TZ',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'AGY_PATH',
  'PI_PATH',
  'GH_CLI_PATH',
]);

/**
 * 构造隔离的 Worker 环境变量：
 * - 仅透传基础运行变量、ELYFN_FN_* 自定义函数变量以及 ELYFN_WORKER_ENV_ALLOW 白名单变量；
 * - 显式剥离宿主/同容器内其它服务密钥（如 GITHUB_TOKEN、ELYFN_ADMIN_KEY、BLUEPRINT_SAVE_KEY 等）；
 * - 兼容 Windows 混合大小写系统变量（如 Path、SystemRoot、ComSpec、PATHEXT、TEMP）。
 */
function buildWorkerEnv(sourceEnv = process.env, allowList = config.WORKER_ENV_ALLOW, platform = process.platform) {
  const allowArr = Array.isArray(allowList) ? allowList : [];
  const allowSet = new Set(allowArr);
  const allowUpperSet = platform === 'win32' ? new Set(allowArr.map((k) => String(k).toUpperCase())) : null;
  const cleanEnv = {};
  for (const [key, value] of Object.entries(sourceEnv || {})) {
    if (value === undefined) continue;
    const upperKey = key.toUpperCase();
    const isSafeBase = SAFE_BASE_ENV_UPPER.has(upperKey);
    const isFnPrefixed = key.startsWith('ELYFN_FN_') || (platform === 'win32' && upperKey.startsWith('ELYFN_FN_'));
    const isExplicitlyAllowed = allowSet.has(key) || (allowUpperSet ? allowUpperSet.has(upperKey) : false);
    if (isSafeBase || isFnPrefixed || isExplicitlyAllowed) {
      cleanEnv[key] = String(value);
    }
  }
  return cleanEnv;
}

function resolvePoolKey(taskType) {
  if (taskType === 'test') return 'test';
  if (taskType === 'asyncExecute') return 'asyncExecute';
  return 'execute';
}

function getPoolLimit(taskType) {
  const poolKey = resolvePoolKey(taskType);
  if (poolKey === 'test') return config.MAX_TEST_CONCURRENCY || 2;
  if (poolKey === 'asyncExecute') return config.MAX_ASYNC_CONCURRENCY || 4;
  return config.MAX_CONCURRENCY || 8;
}

function safeTerminateWorker(worker, reason) {
  try {
    return worker.terminate().catch((err) => {
      console.warn(
        `[WARN] Worker terminate failed (${reason}):`,
        err && err.message ? err.message : err
      );
    });
  } catch (err) {
    console.warn(
      `[WARN] Worker terminate threw (${reason}):`,
      err && err.message ? err.message : err
    );
    return Promise.resolve();
  }
}

/**
 * 在独立 Worker 线程中执行已落盘的 JS 函数文件
 * - 同步创建失败也会安全回收计数，防止永久 429
 * - 仅在 Worker 真正 exit 后才释放并发配额，防止异步 terminate 期间并发超限 OOM
 * - 退出码为 0 但未返回消息也会立刻失败，避免假性 504 超时
 */
function runInWorker(filePath, taskType, payload = null, options = {}) {
  const poolKey = resolvePoolKey(options.pool || taskType);
  const workerTaskType = taskType === 'test' ? 'test' : 'execute';
  const pool = pools[poolKey];
  const limit = getPoolLimit(poolKey);
  const timeoutMs =
    typeof options.timeoutMs === 'number' && options.timeoutMs > 0
      ? options.timeoutMs
      : config.EXECUTION_TIMEOUT_MS;

  if (pool.active >= limit) {
    const err = new Error(`Too Many Requests: ${poolKey} concurrency limit (${limit}) reached`);
    err.status = 429;
    return Promise.reject(err);
  }

  let worker;
  try {
    worker = new Worker(path.join(__dirname, 'workerExecutor.js'), {
      workerData: { filePath, taskType: workerTaskType, payload },
      env: buildWorkerEnv(),
      resourceLimits: {
        maxOldGenerationSizeMb: config.MAX_WORKER_MEM_MB || 64,
        maxYoungGenerationSizeMb: 16,
        codeRangeSizeMb: 16,
        stackSizeMb: 4,
      },
    });
  } catch (err) {
    return Promise.reject(err);
  }

  pool.active++;
  runningWorkers.add(worker);

  let released = false;
  const releaseSlot = () => {
    if (released) return;
    released = true;
    pool.active--;
    runningWorkers.delete(worker);
  };

  return new Promise((resolve, reject) => {
    let settled = false;

    const finish = (fn, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(val);
    };

    const timer = setTimeout(() => {
      console.warn(`[WARN] Terminating timed-out worker (${poolKey}, ${timeoutMs}ms): ${path.basename(filePath)}`);
      safeTerminateWorker(worker, 'timeout');
      const err = new Error('Execution timed out (Worker terminated)');
      err.status = 504;
      finish(reject, err);
    }, timeoutMs);

    worker.on('message', (msg) => {
      safeTerminateWorker(worker, 'completed');
      if (msg && msg.error) {
        const err = new Error(msg.error);
        if (msg.status) err.status = msg.status;
        finish(reject, err);
      } else {
        finish(resolve, msg);
      }
    });

    worker.on('error', (err) => {
      safeTerminateWorker(worker, 'error');
      finish(reject, err);
    });

    worker.on('exit', (exitCode) => {
      releaseSlot();
      if (!settled) {
        const msg =
          exitCode === 0
            ? 'Worker exited early without returning a result'
            : `Worker stopped abnormally with exit code ${exitCode}`;
        finish(reject, new Error(msg));
      }
    });
  });
}

function getActiveWorkers(taskType = 'execute') {
  return pools[resolvePoolKey(taskType)].active;
}

function hasWorkerSlot(taskType = 'execute') {
  const poolKey = resolvePoolKey(taskType);
  return pools[poolKey].active < getPoolLimit(poolKey);
}

async function waitForWorkers(timeoutMs = 6000) {
  const start = Date.now();
  while (runningWorkers.size > 0 && Date.now() - start < timeoutMs) {
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function terminateAllWorkers() {
  const workers = Array.from(runningWorkers);
  await Promise.allSettled(workers.map((w) => safeTerminateWorker(w, 'shutdown')));
}

module.exports = runInWorker;
module.exports.buildWorkerEnv = buildWorkerEnv;
module.exports.getActiveWorkers = getActiveWorkers;
module.exports.hasWorkerSlot = hasWorkerSlot;
module.exports.waitForWorkers = waitForWorkers;
module.exports.terminateAllWorkers = terminateAllWorkers;
