const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const Module = require('node:module');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// 若离线测试环境未安装 node_modules/elysia，则在测试层注入最小兼容 shim，
// 以便真实执行 app.js 的鉴权中间件、路由与 adapter.js（生产代码完全不修改）。
(function ensureElysiaForOfflineTests() {
  try {
    require.resolve('elysia');
    return;
  } catch {
    // fallback to minimal in-memory Elysia shim for offline unit tests
  }

  class MiniElysia {
    constructor() {
      this._before = [];
      this._onError = null;
      this._routes = [];
    }
    onBeforeHandle(fn) {
      this._before.push(fn);
      return this;
    }
    onError(fn) {
      this._onError = fn;
      return this;
    }
    _add(method, pattern, handler) {
      const paramNames = [];
      const regexSrc =
        '^' +
        pattern.replace(/:([a-zA-Z0-9_]+)/g, (_, name) => {
          paramNames.push(name);
          return '([^/]+)';
        }) +
        '$';
      this._routes.push({ method, regex: new RegExp(regexSrc), paramNames, handler });
      return this;
    }
    get(p, h) { return this._add('GET', p, h); }
    post(p, h) { return this._add('POST', p, h); }
    put(p, h) { return this._add('PUT', p, h); }
    delete(p, h) { return this._add('DELETE', p, h); }

    _toResponse(out, set) {
      if (out instanceof Response) return out;
      const status = typeof set.status === 'number' ? set.status : 200;
      const headers = { ...set.headers };
      if (typeof out === 'string') {
        if (!headers['Content-Type'] && !headers['content-type']) {
          headers['content-type'] = 'text/plain; charset=utf-8';
        }
        return new Response(out, { status, headers });
      }
      if (!headers['Content-Type'] && !headers['content-type']) {
        headers['content-type'] = 'application/json; charset=utf-8';
      }
      return new Response(JSON.stringify(out), { status, headers });
    }

    async fetch(request) {
      const set = { status: 200, headers: {} };
      const url = new URL(request.url);
      const query = Object.fromEntries(url.searchParams.entries());
      const method = request.method.toUpperCase();
      try {
        for (const hook of this._before) {
          const res = await hook({ request, set, query });
          if (res !== undefined) return this._toResponse(res, set);
        }

        const matched = this._routes.find((r) => r.method === method && r.regex.test(url.pathname));
        if (!matched) {
          if (this._onError) {
            const out = await this._onError({ code: 'NOT_FOUND', error: new Error('Not Found'), set });
            return this._toResponse(out, set);
          }
          return new Response(JSON.stringify({ error: 'Not Found' }), { status: 404 });
        }

        const m = url.pathname.match(matched.regex);
        const params = {};
        matched.paramNames.forEach((name, idx) => {
          params[name] = decodeURIComponent(m[idx + 1]);
        });

        let body;
        if (method !== 'GET' && method !== 'HEAD') {
          const ct = String(request.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('application/json')) {
            const txt = await request.text();
            body = txt ? JSON.parse(txt) : undefined;
          } else if (ct.includes('multipart/form-data')) {
            const fd = await request.formData();
            body = Object.fromEntries(fd.entries());
          } else {
            body = await request.text();
          }
        }

        const out = await matched.handler({ params, body, query, request, set });
        return this._toResponse(out, set);
      } catch (error) {
        if (this._onError) {
          const out = await this._onError({ code: 'UNKNOWN', error, set });
          return this._toResponse(out, set);
        }
        return new Response(JSON.stringify({ error: 'Internal Server Error' }), { status: 500 });
      }
    }
  }

  const fakeElysia = {
    Elysia: MiniElysia,
    t: { Object: (o) => o, File: () => ({}) },
  };
  const origLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === 'elysia') return fakeElysia;
    return origLoad.apply(this, arguments);
  };
})();

const config = require('../config');
const runInWorker = require('../utils/runInWorker');
const { isValidFolder, isValidFuncName, isValidSourceFilename, getBaseName } = require('../utils/validator');
const { withFunctionLock } = require('../utils/fnLock');
const { cleanupTmpFiles, INSTANCE_TMP_PREFIX } = require('../utils/cleanupTmp');
const uploadHandler = require('../handlers/upload');
const downloadHandler = require('../handlers/download');
const executeHandler = require('../handlers/execute');
const { listFunctions, getCatalog, deleteFunction } = require('../handlers/manage');

function makeFileBlob(content) {
  const buf = Buffer.from(content, 'utf-8');
  return {
    arrayBuffer: async () => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength),
  };
}

test('safeTokenEqual uses SHA-256 + constant-time comparison (timing side-channel guard)', () => {
  const { safeTokenEqual } = require('../app');

  assert.equal(safeTokenEqual('s3cret', 's3cret'), true, 'identical tokens must match');
  assert.equal(safeTokenEqual('s3cret', 's3creT'), false, 'different tokens must not match');
  assert.equal(safeTokenEqual('short', 'much-longer-token'), false);
  assert.equal(safeTokenEqual('', 's3cret'), false);
  assert.equal(safeTokenEqual('s3cret', ''), false);
  assert.equal(safeTokenEqual('', ''), false);
  assert.equal(safeTokenEqual(undefined, 's3cret'), false);
  assert.equal(safeTokenEqual('s3cret', undefined), false);

  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'app.js'), 'utf-8');
  const fnMatch = src.match(/function safeTokenEqual\([\s\S]*?\n\}/);
  assert.ok(fnMatch, 'safeTokenEqual implementation must be found in app.js');
  const body = fnMatch[0];
  assert.match(body, /createHash\(['"]sha256['"]\)/, 'safeTokenEqual must hash inputs with SHA-256 to eliminate length side-channel');
  assert.match(
    body,
    /crypto\.timingSafeEqual\(/,
    'safeTokenEqual MUST call crypto.timingSafeEqual — using === reintroduces a timing side-channel'
  );
  assert.doesNotMatch(
    body,
    /===/,
    'safeTokenEqual must not use === for the comparison itself'
  );
});

test('config defaults and server.js fail-closed startup validation for ELYFN_ADMIN_KEY', () => {
  const envBase = { PATH: process.env.PATH };
  const checkCfg = spawnSync(
    process.execPath,
    [
      '-e',
      'const c = require("./config"); console.log(JSON.stringify({ host: c.HOST, adminKey: c.ADMIN_KEY, cors: c.CORS_ORIGIN, asyncConc: c.MAX_ASYNC_CONCURRENCY }));',
    ],
    { cwd: path.join(__dirname, '..'), env: envBase, encoding: 'utf-8' }
  );
  assert.equal(checkCfg.status, 0, checkCfg.stderr);
  const defaults = JSON.parse(checkCfg.stdout.trim());
  assert.equal(defaults.host, '127.0.0.1');
  assert.equal(defaults.adminKey, '');
  assert.equal(defaults.cors, '');
  assert.equal(defaults.asyncConc, 4);

  // server.js must fail closed (exit 1) when ELYFN_ADMIN_KEY is empty, placeholder, or < 16 chars
  for (const badKey of ['', 'change-me-admin-secret', 'change-me-1234567890', 'too-short-15chr']) {
    const res = spawnSync(process.execPath, ['server.js'], {
      cwd: path.join(__dirname, '..'),
      env: { ...envBase, ELYFN_ADMIN_KEY: badKey },
      encoding: 'utf-8',
      timeout: 5000,
    });
    assert.equal(res.status, 1, `server.js must exit(1) for invalid key "${badKey}"`);
    assert.match(res.stderr, /ELYFN_ADMIN_KEY/);
  }
});

test('config.parseEnvValue handles quotes, escapes, and inline comments', () => {
  assert.equal(config.parseEnvValue('8   # comment'), '8');
  assert.equal(config.parseEnvValue('pass#123'), 'pass#123');
  assert.equal(config.parseEnvValue('"p#ss \\"word\\""'), 'p#ss "word"');
  assert.equal(config.parseEnvValue("'single # quote'"), 'single # quote');
});

test('validator rejects traversal and invalid identifiers', () => {
  assert.equal(isValidFolder('math_1'), true);
  assert.equal(isValidFolder('../etc'), false);
  assert.equal(isValidFuncName('square'), true);
  assert.equal(isValidFuncName('square.js'), true);
  assert.equal(isValidFuncName('square.py'), false);
  assert.equal(isValidSourceFilename('greet.ts'), true);
  assert.equal(isValidSourceFilename('greet'), false);
  assert.equal(getBaseName('square.js'), 'square');
});

test('withFunctionLock strictly serializes concurrent tasks on the same key and allows different keys concurrently', async () => {
  let activeSameKey = 0;
  let maxOverlapSameKey = 0;
  const order = [];

  const runTask = (id, delayMs) =>
    withFunctionLock('demo/same', async () => {
      activeSameKey += 1;
      maxOverlapSameKey = Math.max(maxOverlapSameKey, activeSameKey);
      order.push(`start-${id}`);
      await new Promise((r) => setTimeout(r, delayMs));
      order.push(`end-${id}`);
      activeSameKey -= 1;
      return id;
    });

  const results = await Promise.all([runTask(1, 50), runTask(2, 30), runTask(3, 10)]);
  assert.deepEqual(results, [1, 2, 3]);
  assert.equal(maxOverlapSameKey, 1, 'tasks on the same key must never overlap');
  assert.deepEqual(order, ['start-1', 'end-1', 'start-2', 'end-2', 'start-3', 'end-3']);

  let activeDiff = 0;
  let maxOverlapDiff = 0;
  await Promise.all([
    withFunctionLock('demo/a', async () => {
      activeDiff += 1;
      maxOverlapDiff = Math.max(maxOverlapDiff, activeDiff);
      await new Promise((r) => setTimeout(r, 40));
      activeDiff -= 1;
    }),
    withFunctionLock('demo/b', async () => {
      activeDiff += 1;
      maxOverlapDiff = Math.max(maxOverlapDiff, activeDiff);
      await new Promise((r) => setTimeout(r, 40));
      activeDiff -= 1;
    }),
  ]);
  assert.equal(maxOverlapDiff, 2, 'tasks on different keys should run concurrently');
});

test('runInWorker.buildWorkerEnv isolates host secrets and allows ELYFN_FN_*', () => {
  const clean = runInWorker.buildWorkerEnv(
    {
      NODE_ENV: 'production',
      PATH: '/usr/bin',
      GITHUB_TOKEN: 'ghp_super_secret',
      GH_TOKEN: 'ghp_super_secret_2',
      ELYFN_ADMIN_KEY: 'admin-secret',
      BLUEPRINT_SAVE_KEY: 'save-secret',
      ELYFN_FN_GREETING: 'hello',
      CUSTOM_ALLOWED: 'yes',
    },
    ['CUSTOM_ALLOWED']
  );

  assert.equal(clean.NODE_ENV, 'production');
  assert.equal(clean.ELYFN_FN_GREETING, 'hello');
  assert.equal(clean.CUSTOM_ALLOWED, 'yes');
  assert.equal(clean.GITHUB_TOKEN, undefined);
  assert.equal(clean.GH_TOKEN, undefined);
  assert.equal(clean.ELYFN_ADMIN_KEY, undefined);

  const winClean = runInWorker.buildWorkerEnv(
    {
      Path: 'C:\\Windows\\System32',
      SystemRoot: 'C:\\Windows',
      ComSpec: 'C:\\Windows\\System32\\cmd.exe',
      PATHEXT: '.COM;.EXE;.BAT;.CMD',
      TEMP: 'C:\\Temp',
      AppData: 'C:\\Users\\alice\\AppData\\Roaming',
      GH_TOKEN: 'ghp_must_strip',
    },
    ['APPDATA'],
    'win32'
  );
  assert.equal(winClean.Path, 'C:\\Windows\\System32');
  assert.equal(winClean.SystemRoot, 'C:\\Windows');
  assert.equal(winClean.ComSpec, 'C:\\Windows\\System32\\cmd.exe');
  assert.equal(winClean.PATHEXT, '.COM;.EXE;.BAT;.CMD');
  assert.equal(winClean.TEMP, 'C:\\Temp');
  assert.equal(winClean.AppData, 'C:\\Users\\alice\\AppData\\Roaming');
  assert.equal(winClean.GH_TOKEN, undefined);
  assert.equal(clean.BLUEPRINT_SAVE_KEY, undefined);
});

test('end-to-end upload, catalog, execute, env isolation, rollback, timeout, concurrency, and delete', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-test-'));
  const prevBaseDir = config.BASE_DIR;
  const prevTimeout = config.EXECUTION_TIMEOUT_MS;
  const prevConcurrency = config.MAX_CONCURRENCY;
  const prevGh = process.env.GITHUB_TOKEN;
  const prevFnVar = process.env.ELYFN_FN_TAG;

  config.BASE_DIR = tmpDir;
  process.env.GITHUB_TOKEN = 'ghp_should_never_leak';
  process.env.ELYFN_FN_TAG = 'allowed-tag';

  try {
    const setUpload = { status: 200 };
    const uploadRes = await uploadHandler({
      params: { folder: 'demo', filename: 'inspect.js' },
      body: {
        file: makeFileBlob(`
          module.exports = {
            main: async (input) => ({
              doubled: Number(input.x) * 2,
              hasGhToken: Boolean(process.env.GITHUB_TOKEN),
              fnTag: process.env.ELYFN_FN_TAG || null,
            }),
            testCases: [
              { input: { x: 3 }, expected: { doubled: 6, hasGhToken: false, fnTag: 'allowed-tag' } },
            ],
          };
        `),
      },
      set: setUpload,
    });
    assert.equal(setUpload.status, 201);
    assert.equal(uploadRes.success, true);

    const setCatalog = { status: 200 };
    const catRes = await getCatalog({ set: setCatalog });
    assert.equal(catRes.success, true);
    assert.equal(catRes.count, 1);
    assert.deepEqual(catRes.functions, { demo: ['inspect'] });
    assert.equal(catRes.endpoints[0].endpoint, '/demo/inspect');

    const listRes = await listFunctions({ set: { status: 200 } });
    assert.deepEqual(listRes.functions, { demo: ['inspect.js'] });

    const setExec = { status: 200 };
    const execRes = await executeHandler({
      params: { folder: 'demo', filename: 'inspect' },
      body: { x: 21 },
      set: setExec,
    });
    assert.equal(setExec.status, 200);
    assert.deepEqual(execRes, { doubled: 42, hasGhToken: false, fnTag: 'allowed-tag' });

    const setBad = { status: 200 };
    const badRes = await uploadHandler({
      params: { folder: 'demo', filename: 'inspect.js' },
      body: {
        file: makeFileBlob(`
          module.exports = {
            main: async () => ({ broken: true }),
            testCases: [{ input: {}, expected: { broken: false } }],
          };
        `),
      },
      set: setBad,
    });
    assert.equal(setBad.status, 400);
    assert.equal(badRes.error, 'Test cases failed');

    const afterRollback = await executeHandler({
      params: { folder: 'demo', filename: 'inspect' },
      body: { x: 5 },
      set: { status: 200 },
    });
    assert.equal(afterRollback.doubled, 10);

    const slowFile = path.join(tmpDir, 'demo', 'slow.js');
    await fs.writeFile(
      slowFile,
      `module.exports = { main: async () => new Promise((r) => setTimeout(() => r({ ok: true }), 400)) };`,
      'utf-8'
    );

    config.EXECUTION_TIMEOUT_MS = 120;
    const setTimeoutRes = { status: 200 };
    await executeHandler({
      params: { folder: 'demo', filename: 'slow' },
      body: {},
      set: setTimeoutRes,
    });
    assert.equal(setTimeoutRes.status, 504);

    await runInWorker.waitForWorkers(2000);
    config.EXECUTION_TIMEOUT_MS = 2000;
    config.MAX_CONCURRENCY = 1;
    const setP1 = { status: 200 };
    const setP2 = { status: 200 };
    const p1 = executeHandler({ params: { folder: 'demo', filename: 'slow' }, body: {}, set: setP1 });
    const p2 = executeHandler({ params: { folder: 'demo', filename: 'slow' }, body: {}, set: setP2 });
    await Promise.all([p1, p2]);
    assert.deepEqual([setP1.status, setP2.status].sort((a, b) => a - b), [200, 429]);

    const setDel = { status: 200 };
    const delRes = await deleteFunction({ params: { folder: 'demo', filename: 'inspect' }, set: setDel });
    assert.equal(delRes.success, true);

    await fs.writeFile(path.join(tmpDir, 'demo', 'orphan.ts'), 'export const x = 1;', 'utf-8');
    const setOrphan = { status: 200 };
    const orphanRes = await deleteFunction({ params: { folder: 'demo', filename: 'orphan' }, set: setOrphan });
    assert.equal(setOrphan.status, 200);
    assert.equal(orphanRes.success, true);

    const setMissing = { status: 200 };
    await deleteFunction({ params: { folder: 'demo', filename: 'orphan' }, set: setMissing });
    assert.equal(setMissing.status, 404);
  } finally {
    config.BASE_DIR = prevBaseDir;
    config.EXECUTION_TIMEOUT_MS = prevTimeout;
    config.MAX_CONCURRENCY = prevConcurrency;
    if (prevGh === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = prevGh;
    if (prevFnVar === undefined) delete process.env.ELYFN_FN_TAG;
    else process.env.ELYFN_FN_TAG = prevFnVar;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('handlers reject symlinks explicitly via lstat and realpath containment', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-sym-'));
  const outsideFile = path.join(os.tmpdir(), `elyfn-outside-${Date.now()}.js`);
  const prevBaseDir = config.BASE_DIR;
  config.BASE_DIR = tmpDir;

  try {
    await fs.writeFile(outsideFile, 'exports.main = () => ({ leaked: true });', 'utf-8');
    await fs.mkdir(path.join(tmpDir, 'sym'), { recursive: true });
    await fs.symlink(outsideFile, path.join(tmpDir, 'sym', 'evil.js'));

    const setDl = { status: 200, headers: {} };
    await downloadHandler({ params: { folder: 'sym', filename: 'evil.js' }, set: setDl });
    assert.equal(setDl.status, 403);

    const setEx = { status: 200 };
    await executeHandler({ params: { folder: 'sym', filename: 'evil' }, body: {}, set: setEx });
    assert.equal(setEx.status, 403);

    const setUp = { status: 200 };
    await uploadHandler({
      params: { folder: 'sym', filename: 'evil.js' },
      body: { file: makeFileBlob('exports.main = () => 1; exports.testCases = [{ input: {}, expected: 1 }];') },
      set: setUp,
    });
    assert.equal(setUp.status, 403);

    const setDel = { status: 200 };
    await deleteFunction({ params: { folder: 'sym', filename: 'evil' }, set: setDel });
    assert.equal(setDel.status, 403);
  } finally {
    config.BASE_DIR = prevBaseDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
    await fs.rm(outsideFile, { force: true });
  }
});

test('adapter.createByteLimitStream aborts chunked payloads and rejects invalid Content-Length with 400', async () => {
  const http = require('node:http');
  const { Readable } = require('node:stream');
  const { createNodeAdapter, createByteLimitStream, PayloadTooLargeError } = require('../adapter');
  const app = require('../app');

  const limiter = createByteLimitStream(16);
  const src = Readable.from([Buffer.from('1234567890'), Buffer.from('abcdefghij')]);

  await assert.rejects(
    async () => {
      src.pipe(limiter);
      for await (const _chunk of limiter) {
        // consume
      }
    },
    (err) => err instanceof PayloadTooLargeError && err.status === 413
  );

  const handler = createNodeAdapter(app);
  for (const badLen of ['not-a-number', '-10', '12.5']) {
    let statusCode = 0;
    let bodyOut = '';
    const fakeReq = Object.assign(Readable.from([]), {
      method: 'POST',
      url: '/demo/test',
      headers: { host: '127.0.0.1', 'content-length': badLen },
      socket: {},
    });
    const fakeRes = {
      headersSent: false,
      setHeader() {},
      end(data) {
        bodyOut = String(data || '');
        this.headersSent = true;
      },
      set statusCode(v) { statusCode = v; },
      get statusCode() { return statusCode; },
    };
    await handler(fakeReq, fakeRes);
    assert.equal(statusCode, 400, `Content-Length "${badLen}" must return 400`);
    assert.match(bodyOut, /Invalid Content-Length/);
  }

  const prevAdminKey = config.ADMIN_KEY;
  config.ADMIN_KEY = 'adapter-test-admin-secret-1234';
  const server = http.createServer(createNodeAdapter(app));
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    // A valid multipart upload WITHOUT the admin key must be rejected by the
    // auth middleware with 403. Use a well-formed multipart body so the route's
    // `t.Object({ file: t.File() })` schema does not fail with 422 first — that
    // would test body validation, not authorisation.
    const form = new FormData();
    form.append('file', new Blob([Buffer.from('x'.repeat(4096))], { type: 'text/plain' }), 'test.js');
    const res = await fetch(`http://127.0.0.1:${server.address().port}/demo/test.js`, {
      method: 'PUT',
      body: form,
    });
    assert.equal(res.status, 403);
  } finally {
    await new Promise((r) => server.close(r));
    config.ADMIN_KEY = prevAdminKey;
  }
});

test('async execution returns 202 jobId and GET /jobs/:id reports running -> completed result', async () => {
  const { getJobStatus, listJobStatuses } = require('../handlers/jobs');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-async-test-'));
  const prevBaseDir = config.BASE_DIR;
  config.BASE_DIR = tmpDir;

  try {
    const code = `
      exports.main = async (input) => {
        await new Promise((r) => setTimeout(r, 80));
        return { ok: true, echo: input && input.msg };
      };
      exports.testCases = [{ input: { msg: 'hi' }, expected: { ok: true, echo: 'hi' } }];
    `;
    const setUpload = { status: 200 };
    await uploadHandler({
      params: { folder: 'asyncdemo', filename: 'slowecho.js' },
      body: { file: makeFileBlob(code) },
      set: setUpload,
    });
    assert.equal(setUpload.status, 201);

    const setExec = { status: 200 };
    const accepted = await executeHandler({
      params: { folder: 'asyncdemo', filename: 'slowecho' },
      body: { msg: 'hello-job' },
      query: { async: '1' },
      set: setExec,
    });
    assert.equal(setExec.status, 202);
    assert.equal(accepted.async, true);
    assert.equal(accepted.status, 'running');
    assert.ok(accepted.jobId);

    let polled;
    for (let i = 0; i < 30; i++) {
      const setJob = { status: 200 };
      polled = await getJobStatus({ params: { id: accepted.jobId }, set: setJob });
      if (polled.status === 'completed' || polled.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(polled.status, 'completed');
    assert.deepEqual(polled.result, { ok: true, echo: 'hello-job' });

    const listRes = await listJobStatuses();
    assert.ok(listRes.jobs.some((j) => j.id === accepted.jobId && j.status === 'completed'));

    const setMissing = { status: 200 };
    await getJobStatus({ params: { id: 'non-existent-id' }, set: setMissing });
    assert.equal(setMissing.status, 404);
  } finally {
    config.BASE_DIR = prevBaseDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('async execution records failed status and error when worker throws', async () => {
  const { getJobStatus } = require('../handlers/jobs');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-async-fail-'));
  const prevBaseDir = config.BASE_DIR;
  config.BASE_DIR = tmpDir;

  try {
    const code = `
      exports.main = async (input) => {
        if (input && input.boom) throw new Error('intentional async failure');
        return { ok: true };
      };
      exports.testCases = [{ input: { boom: false }, expected: { ok: true } }];
    `;
    const setUpload = { status: 200 };
    await uploadHandler({
      params: { folder: 'faildemo', filename: 'boom.js' },
      body: { file: makeFileBlob(code) },
      set: setUpload,
    });
    assert.equal(setUpload.status, 201);

    const setExec = { status: 200 };
    const accepted = await executeHandler({
      params: { folder: 'faildemo', filename: 'boom' },
      body: { boom: true },
      query: { async: '1' },
      set: setExec,
    });
    assert.equal(setExec.status, 202);

    let polled;
    for (let i = 0; i < 30; i++) {
      polled = await getJobStatus({ params: { id: accepted.jobId }, set: { status: 200 } });
      if (polled.status === 'completed' || polled.status === 'failed') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(polled.status, 'failed');
    assert.ok(String(polled.error).includes('intentional async failure'));
  } finally {
    config.BASE_DIR = prevBaseDir;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('HTTP router + auth middleware enforce ADMIN_KEY on code/manage/GET /jobs and EXEC_KEY on /catalog, POST, GET /jobs/:id', async () => {
  const http = require('node:http');
  const { createNodeAdapter } = require('../adapter');
  const app = require('../app');

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-http-test-'));
  const prevBaseDir = config.BASE_DIR;
  const prevAdminKey = config.ADMIN_KEY;
  const prevExecKey = config.EXEC_KEY;
  config.BASE_DIR = tmpDir;
  config.ADMIN_KEY = 'http-admin-secret-123456';
  config.EXEC_KEY = 'http-exec-secret-123456';

  await fs.mkdir(path.join(tmpDir, 'httpdemo'), { recursive: true });
  await fs.writeFile(
    path.join(tmpDir, 'httpdemo', 'add.js'),
    'exports.main = (input) => ({ sum: Number(input.a || 0) + Number(input.b || 0) });',
    'utf-8'
  );

  const server = http.createServer(createNodeAdapter(app));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  const requestJson = (method, reqPath, { headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request(
        {
          hostname: '127.0.0.1',
          port,
          path: reqPath,
          method,
          headers: {
            ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks = [];
          res.on('data', (c) => chunks.push(c));
          res.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf-8');
            let json = null;
            try {
              json = JSON.parse(raw);
            } catch {
              // ignore non-json
            }
            resolve({ status: res.statusCode, raw, json });
          });
        }
      );
      req.on('error', reject);
      if (body !== undefined) req.write(JSON.stringify(body));
      req.end();
    });

  try {
    const unauthCatalog = await requestJson('GET', '/catalog');
    assert.equal(unauthCatalog.status, 401);
    const unauthJobs = await requestJson('GET', '/jobs');
    assert.equal(unauthJobs.status, 403);

    const execHeaders = { Authorization: 'Bearer http-exec-secret-123456' };
    assert.equal((await requestJson('GET', '/manage/list', { headers: execHeaders })).status, 403);
    assert.equal((await requestJson('GET', '/httpdemo/add.js', { headers: execHeaders })).status, 403);
    assert.equal((await requestJson('DELETE', '/manage/httpdemo/add.js', { headers: execHeaders })).status, 403);
    assert.equal((await requestJson('GET', '/jobs', { headers: execHeaders })).status, 403);

    const execAsync = await requestJson('POST', '/httpdemo/add?async=1', {
      headers: execHeaders,
      body: { a: 19, b: 23 },
    });
    assert.equal(execAsync.status, 202);
    assert.equal(execAsync.json.async, true);
    assert.ok(execAsync.json.jobId);

    let jobRes;
    for (let i = 0; i < 30; i++) {
      jobRes = await requestJson('GET', `/jobs/${execAsync.json.jobId}`, {
        headers: execHeaders,
      });
      if (jobRes.json && jobRes.json.status !== 'running') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    assert.equal(jobRes.status, 200);
    assert.equal(jobRes.json.status, 'completed');
    assert.deepEqual(jobRes.json.result, { sum: 42 });

    const adminHeaders = { Authorization: 'Bearer http-admin-secret-123456' };
    const jobsList = await requestJson('GET', '/jobs', { headers: adminHeaders });
    assert.equal(jobsList.status, 200);
    assert.ok(jobsList.json.jobs.some((j) => j.id === execAsync.json.jobId));

    const srcDownload = await requestJson('GET', '/httpdemo/add.js', { headers: adminHeaders });
    assert.equal(srcDownload.status, 200);
    assert.match(srcDownload.raw, /exports\.main/);
  } finally {
    await new Promise((resolve) => server.close(resolve));
    config.BASE_DIR = prevBaseDir;
    config.ADMIN_KEY = prevAdminKey;
    config.EXEC_KEY = prevExecKey;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('async pool is isolated from sync execute pool, and jobStore enforces truncation, idempotency, and running-job preservation', async () => {
  const jobStore = require('../utils/jobStore');

  const prevMaxJobs = config.MAX_JOBS;
  config.MAX_JOBS = 2;
  try {
    const jRunning = jobStore.createJob({ folder: 'p', name: 'long' });
    const jDone1 = jobStore.createJob({ folder: 'p', name: 'fast1' });
    jobStore.completeJob(jDone1.id, { ok: 1 });

    jobStore.failJob(jDone1.id, new Error('late error'));
    assert.equal(jobStore.getJob(jDone1.id).status, 'completed');
    assert.equal(jobStore.getJob(jDone1.id).error, null);

    const jRunning2 = jobStore.createJob({ folder: 'p', name: 'long2' });
    assert.ok(jobStore.getJob(jRunning.id), 'active running job should not be evicted before finished jobs');
    assert.equal(jobStore.getJob(jDone1.id), null, 'finished job should be evicted first');

    const jRunning3 = jobStore.createJob({ folder: 'p', name: 'long3' });
    assert.ok(jobStore.getJob(jRunning.id), 'running job must never be evicted');
    assert.ok(jobStore.getJob(jRunning2.id), 'running job2 must never be evicted');

    const huge = { payload: 'A'.repeat(600 * 1024) };
    jobStore.completeJob(jRunning3.id, huge);
    const saved = jobStore.getJob(jRunning3.id);
    assert.equal(saved.result.truncated, true);
    assert.equal(saved.result.maxBytes, jobStore.MAX_JOB_RESULT_BYTES);
    assert.ok(saved.result.originalBytes > jobStore.MAX_JOB_RESULT_BYTES);

    jobStore.completeJob(jRunning.id, { done: true });
    jobStore.completeJob(jRunning2.id, { done: true });
  } finally {
    config.MAX_JOBS = prevMaxJobs;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-async-429-'));
  const prevBaseDir = config.BASE_DIR;
  const prevConc = config.MAX_CONCURRENCY;
  const prevAsyncConc = config.MAX_ASYNC_CONCURRENCY;
  config.BASE_DIR = tmpDir;
  config.MAX_CONCURRENCY = 2;
  config.MAX_ASYNC_CONCURRENCY = 1;

  try {
    await fs.mkdir(path.join(tmpDir, 'sat'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, 'sat', 'hold.js'),
      'exports.main = async (inObj) => { await new Promise((r) => setTimeout(r, inObj && inObj.fast ? 10 : 250)); return { ok: true }; };',
      'utf-8'
    );

    const set1 = { status: 200 };
    const res1 = await executeHandler({ params: { folder: 'sat', filename: 'hold' }, body: {}, query: { async: '1' }, set: set1 });
    assert.equal(set1.status, 202);
    assert.ok(res1.jobId);

    const set2 = { status: 200 };
    await executeHandler({ params: { folder: 'sat', filename: 'hold' }, body: {}, query: { async: '1' }, set: set2 });
    assert.equal(set2.status, 429);

    const setSync = { status: 200 };
    const syncRes = await executeHandler({ params: { folder: 'sat', filename: 'hold' }, body: { fast: true }, set: setSync });
    assert.equal(setSync.status, 200);
    assert.deepEqual(syncRes, { ok: true });

    await runInWorker.waitForWorkers(2000);
  } finally {
    config.BASE_DIR = prevBaseDir;
    config.MAX_CONCURRENCY = prevConc;
    config.MAX_ASYNC_CONCURRENCY = prevAsyncConc;
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('workerExecutor falls back to util.inspect on DataCloneError and returns 404 for deleted file', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-worker-'));
  try {
    const fnPath = path.join(tmpDir, 'uncloneable.js');
    await fs.writeFile(
      fnPath,
      'exports.main = () => ({ fn: () => 42, sym: Symbol("x") });',
      'utf-8'
    );
    const { result } = await runInWorker(fnPath, 'execute', {});
    assert.equal(typeof result, 'string');
    assert.match(result, /Function: fn/);

    const missingPath = path.join(tmpDir, 'deleted.js');
    await assert.rejects(
      () => runInWorker(missingPath, 'execute', {}),
      (err) => err && err.status === 404
    );
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('cleanupTmpFiles only removes regular .tmp-* files matching instance prefix or maxAgeMs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'elyfn-clean-'));
  try {
    const sub = path.join(tmpDir, 'demo');
    await fs.mkdir(sub, { recursive: true });
    const ownFile = path.join(sub, `${INSTANCE_TMP_PREFIX}a.js`);
    const freshForeign = path.join(sub, '.tmp-p999999-fresh.js');
    const oldForeign = path.join(sub, '.tmp-p999999-old.js');
    const tmpSubdir = path.join(sub, '.tmp-dir');

    await fs.writeFile(ownFile, 'x', 'utf-8');
    await fs.writeFile(freshForeign, 'x', 'utf-8');
    await fs.writeFile(oldForeign, 'x', 'utf-8');
    await fs.mkdir(tmpSubdir);
    const oldDate = new Date(Date.now() - 10 * 60 * 1000);
    await fs.utimes(oldForeign, oldDate, oldDate);

    await cleanupTmpFiles(tmpDir, { maxAgeMs: 60 * 1000 });

    const remaining = await fs.readdir(sub);
    assert.equal(remaining.includes(path.basename(ownFile)), false, 'own instance tmp file must be removed');
    assert.equal(remaining.includes(path.basename(oldForeign)), false, 'aged foreign tmp file must be removed');
    assert.equal(remaining.includes(path.basename(freshForeign)), true, 'fresh foreign tmp file must be preserved');
    assert.equal(remaining.includes('.tmp-dir'), true, 'non-file directories must not be unlinked');
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('developer UI /manage/ serves security headers, avoids sessionStorage, encodes URLs, and gh_cli template enforces subcommand whitelist', async () => {
  const clean = runInWorker.buildWorkerEnv({
    PATH: '/usr/bin',
    AGY_PATH: '/usr/bin/agy',
    PI_PATH: '/usr/local/bin/pi',
    GH_CLI_PATH: '/usr/bin/gh',
    GH_TOKEN: 'ghp_secret_must_strip',
    ELYFN_ADMIN_KEY: 'admin_secret_must_strip',
  });
  assert.equal(clean.AGY_PATH, '/usr/bin/agy');
  assert.equal(clean.PI_PATH, '/usr/local/bin/pi');
  assert.equal(clean.GH_CLI_PATH, '/usr/bin/gh');
  assert.equal(clean.GH_TOKEN, undefined);
  assert.equal(clean.ELYFN_ADMIN_KEY, undefined);

  const { createServer } = require('node:http');
  const { createNodeAdapter } = require('../adapter');
  const app = require('../app');
  const prevAdminKey = config.ADMIN_KEY;
  config.ADMIN_KEY = 'ui-admin-secret-123456';
  const srv = createServer(createNodeAdapter(app));
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const baseUrl = `http://127.0.0.1:${srv.address().port}`;
  try {
    const manageRes = await fetch(`${baseUrl}/manage/`);
    assert.equal(manageRes.status, 200);
    assert.equal(manageRes.headers.get('content-type'), 'text/html; charset=utf-8');
    assert.equal(manageRes.headers.get('x-frame-options'), 'DENY');
    assert.equal(manageRes.headers.get('x-content-type-options'), 'nosniff');
    assert.equal(manageRes.headers.get('referrer-policy'), 'no-referrer');
    assert.match(manageRes.headers.get('content-security-policy') || '', /frame-ancestors 'none'/);

    const html = await manageRes.text();
    assert.match(html, /elyfn/);
    assert.match(html, /windowsVerbatimArguments/);
    assert.match(html, /encodeURIComponent\(/);
    assert.equal(html.includes('sessionStorage'), false, 'manageUi must not persist adminKey in sessionStorage');
    assert.equal(html.includes('ui-admin-secret-123456'), false);
    const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
    assert.ok(scriptMatch, 'inline script block must exist');
    new Function(scriptMatch[1]);

    const { STARTER_TEMPLATES } = require('../handlers/manageUi');
    for (const [k, tpl] of Object.entries(STARTER_TEMPLATES)) {
      if (tpl.file.endsWith('.js')) {
        new Function('require', 'exports', 'module', 'process', tpl.code);
      }
      assert.ok(k && tpl.folder && tpl.code);
    }

    const ghExports = {};
    const ghModule = { exports: ghExports };
    new Function('require', 'exports', 'module', 'process', STARTER_TEMPLATES.gh.code)(require, ghExports, ghModule, process);
    const rejArgs = await ghExports.main({ args: ['api', '/user'], run: true });
    assert.equal(rejArgs.ok, false);
    const rejCmd = await ghExports.main({ command: 'evil-cmd', run: true });
    assert.equal(rejCmd.ok, false);
    const okPreview = await ghExports.main({ command: 'auth-status', run: false });
    assert.equal(okPreview.ok, true);
    assert.deepEqual(okPreview.args, ['auth', 'status']);

    const adminRes = await fetch(`${baseUrl}/admin`);
    assert.equal(adminRes.status, 200);
    assert.equal(adminRes.headers.get('content-type'), 'text/html; charset=utf-8');

    const listDenied = await fetch(`${baseUrl}/manage/list`);
    assert.equal(listDenied.status, 403);
  } finally {
    await new Promise((r) => srv.close(r));
    config.ADMIN_KEY = prevAdminKey;
  }
});
