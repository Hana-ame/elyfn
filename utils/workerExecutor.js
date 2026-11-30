// utils/workerExecutor.js
const fs = require('fs');
const util = require('util');
const { parentPort, workerData } = require('worker_threads');
const deepEqual = require('./deepEqual');

function safePostMessage(msg) {
  try {
    parentPort.postMessage(msg);
  } catch (err) {
    if (err && (err.name === 'DataCloneError' || err.code === 25)) {
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'result')) {
        parentPort.postMessage({
          result: util.inspect(msg.result, { depth: 4, maxArrayLength: 100 }),
        });
        return;
      }
      if (msg && Object.prototype.hasOwnProperty.call(msg, 'errors') && Array.isArray(msg.errors)) {
        parentPort.postMessage({
          passed: Boolean(msg.passed),
          errors: msg.errors.map((e) => ({
            testCaseIndex: e && e.testCaseIndex,
            error: (e && e.error) || util.inspect(e, { depth: 3 }),
          })),
        });
        return;
      }
      parentPort.postMessage({ error: util.inspect(msg, { depth: 3 }) });
      return;
    }
    throw err;
  }
}

async function execute() {
  const { filePath, taskType, payload } = workerData;

  // 开发者已通过 ADMIN_KEY 鉴权，直接原生 require 加载模块（免 vm 沙箱）
  let mod;
  try {
    mod = require(filePath);
  } catch (err) {
    if (err && (err.code === 'ENOENT' || (err.code === 'MODULE_NOT_FOUND' && !fs.existsSync(filePath)))) {
      const notFoundErr = new Error('Function not found');
      notFoundErr.status = 404;
      throw notFoundErr;
    }
    throw err;
  }

  const mainFunc = typeof mod === 'function' ? mod : mod && mod.main;

  if (typeof mainFunc !== 'function') {
    throw new Error('Function file must export a "main" function (e.g. module.exports = { main, testCases })');
  }

  if (taskType === 'test') {
    const testCases = mod && mod.testCases;
    if (!Array.isArray(testCases)) {
      throw new Error('Function file must export a "testCases" array');
    }

    const errors = [];
    for (let i = 0; i < testCases.length; i++) {
      const tc = testCases[i];
      if (!tc || !Object.prototype.hasOwnProperty.call(tc, 'input') || !Object.prototype.hasOwnProperty.call(tc, 'expected')) {
        errors.push({ testCaseIndex: i, error: 'Missing input or expected property' });
        continue;
      }
      try {
        const actual = await mainFunc(tc.input);
        if (!deepEqual(actual, tc.expected)) {
          errors.push({ testCaseIndex: i, input: tc.input, expected: tc.expected, actual });
        }
      } catch (err) {
        errors.push({ testCaseIndex: i, input: tc.input, error: err.message });
      }
    }

    safePostMessage({ passed: errors.length === 0, errors });
  } else if (taskType === 'execute') {
    const result = await mainFunc(payload);
    safePostMessage({ result });
  } else {
    throw new Error(`Unknown taskType: ${taskType}`);
  }
}

execute().catch((err) => {
  const payload = { error: err && err.message ? err.message : String(err) };
  if (err && err.status) payload.status = err.status;
  safePostMessage(payload);
});
