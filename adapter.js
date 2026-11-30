// adapter.js
const { Transform } = require('stream');
const config = require('./config');

// Multipart 表单边界与头部预留空间（64KB），避免刚好等于 MAX_FILE_SIZE 的文件被提前 413 拦截
const MULTIPART_OVERHEAD_BYTES = 64 * 1024;

class PayloadTooLargeError extends Error {
  constructor(limit) {
    super(`Payload too large (max ${limit} bytes)`);
    this.status = 413;
  }
}

/**
 * 流式字节计数限制器：同时防御带 Content-Length 与 Transfer-Encoding: chunked 的超大请求体，
 * 防止绕过头部校验导致内存打爆。
 */
function createByteLimitStream(limit) {
  let received = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > limit) {
        callback(new PayloadTooLargeError(limit));
        return;
      }
      callback(null, chunk);
    },
  });
}

function toWebRequest(req, limit) {
  const protocol = req.socket && req.socket.encrypted ? 'https' : 'http';
  const host = req.headers.host || 'localhost';
  const url = new URL(req.url, `${protocol}://${host}`);
  const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
  const init = {
    method: req.method,
    headers: req.headers,
  };
  let limiter = null;
  if (hasBody) {
    limiter = createByteLimitStream(limit);
    // 防止流未被消费或中途销毁时触发未捕获 error 事件导致进程崩溃
    limiter.on('error', () => {});
    req.pipe(limiter);
    init.body = limiter;
    init.duplex = 'half';
  }
  return { webReq: new Request(url, init), limiter };
}

async function writeNodeResponse(webRes, nodeRes) {
  nodeRes.statusCode = webRes.status;
  for (const [key, value] of webRes.headers) {
    nodeRes.setHeader(key, value);
  }
  const buffer = Buffer.from(await webRes.arrayBuffer());
  nodeRes.end(buffer);
}

function createNodeAdapter(app) {
  return async (nodeReq, nodeRes) => {
    let limiter = null;
    try {
      const rawContentLength = nodeReq.headers['content-length'];
      let contentLength = 0;
      if (rawContentLength !== undefined) {
        const trimmed = String(rawContentLength).trim();
        if (!/^\d+$/.test(trimmed)) {
          nodeRes.statusCode = 400;
          nodeRes.setHeader('Content-Type', 'application/json');
          nodeRes.end(JSON.stringify({ error: 'Invalid Content-Length header' }));
          return;
        }
        contentLength = Number(trimmed);
        if (!Number.isFinite(contentLength) || contentLength < 0) {
          nodeRes.statusCode = 400;
          nodeRes.setHeader('Content-Type', 'application/json');
          nodeRes.end(JSON.stringify({ error: 'Invalid Content-Length header' }));
          return;
        }
      }

      const limit =
        nodeReq.method === 'PUT'
          ? config.MAX_FILE_SIZE + MULTIPART_OVERHEAD_BYTES
          : config.MAX_BODY_SIZE;

      if (contentLength > limit) {
        nodeRes.statusCode = 413;
        nodeRes.setHeader('Content-Type', 'application/json');
        nodeRes.end(JSON.stringify({ error: 'Payload too large' }));
        return;
      }

      const converted = toWebRequest(nodeReq, limit);
      limiter = converted.limiter;
      const webRes = await app.fetch(converted.webReq);
      await writeNodeResponse(webRes, nodeRes);

      if (limiter && (!nodeReq.readableEnded || !limiter.writableEnded)) {
        nodeReq.unpipe(limiter);
        if (!limiter.destroyed) limiter.destroy();
        if (!nodeReq.destroyed) nodeReq.destroy();
      }
    } catch (err) {
      if (limiter) {
        nodeReq.unpipe(limiter);
        if (!limiter.destroyed) limiter.destroy();
      }
      const isTooLarge =
        err instanceof PayloadTooLargeError ||
        (err && err.cause instanceof PayloadTooLargeError) ||
        (err && err.status === 413);
      if (isTooLarge) {
        if (!nodeRes.headersSent) {
          nodeRes.statusCode = 413;
          nodeRes.setHeader('Content-Type', 'application/json');
          nodeRes.end(JSON.stringify({ error: 'Payload too large' }));
        }
        if (!nodeReq.destroyed) nodeReq.destroy();
        return;
      }
      console.error('Unhandled adapter error:', err);
      if (!nodeRes.headersSent) {
        nodeRes.statusCode = 500;
        nodeRes.setHeader('Content-Type', 'application/json');
        nodeRes.end(JSON.stringify({ error: 'Internal Server Error' }));
      }
    }
  };
}

module.exports = { createNodeAdapter, createByteLimitStream, PayloadTooLargeError };
