// utils/jobStore.js
const crypto = require('crypto');
const config = require('../config');

const MAX_JOB_RESULT_BYTES = 512 * 1024;
const jobs = new Map();

function boundJobResult(result) {
  if (result === null || result === undefined) return result;
  let serialized;
  try {
    serialized = JSON.stringify(result);
  } catch {
    serialized = String(result);
  }
  if (typeof serialized !== 'string') return result;
  const byteLen = Buffer.byteLength(serialized, 'utf-8');
  if (byteLen <= MAX_JOB_RESULT_BYTES) return result;

  const preview = Buffer.from(serialized, 'utf-8').subarray(0, MAX_JOB_RESULT_BYTES).toString('utf-8');
  return {
    truncated: true,
    maxBytes: MAX_JOB_RESULT_BYTES,
    originalBytes: byteLen,
    preview,
  };
}

/** Remove only finished jobs whose TTL has elapsed. Safe for read paths (GET /jobs). */
function pruneExpiredJobs() {
  const now = Date.now();
  const ttl = config.JOB_TTL_MS || 1800000;
  for (const [id, job] of jobs.entries()) {
    if (job.status !== 'running' && job.finishedAt && now - job.finishedAt > ttl) {
      jobs.delete(id);
    }
  }
}

// 后台定期清理过期任务，使用 .unref() 避免阻止进程正常退出
setInterval(pruneExpiredJobs, 60_000).unref();

/** Evict oldest finished jobs only until size < maxJobs before inserting (never evict running jobs). */
function evictForInsert() {
  pruneExpiredJobs();
  const maxJobs = Math.max(1, config.MAX_JOBS || 200);
  if (jobs.size >= maxJobs) {
    for (const [id, job] of jobs.entries()) {
      if (jobs.size < maxJobs) break;
      if (job.status !== 'running') {
        jobs.delete(id);
      }
    }
  }
}

function createJob({ folder, name }) {
  evictForInsert();
  const now = Date.now();
  const id = crypto.randomUUID();
  const job = {
    id,
    folder,
    name,
    status: 'running',
    createdAt: now,
    startedAt: now,
    updatedAt: now,
    finishedAt: null,
    durationMs: null,
    result: null,
    error: null,
  };
  jobs.set(id, job);
  return job;
}

function completeJob(id, result) {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return job || null;
  const now = Date.now();
  job.status = 'completed';
  job.updatedAt = now;
  job.finishedAt = now;
  job.durationMs = now - job.startedAt;
  job.result = boundJobResult(result);
  job.error = null;
  return job;
}

function failJob(id, err) {
  const job = jobs.get(id);
  if (!job || job.status !== 'running') return job || null;
  const now = Date.now();
  job.status = 'failed';
  job.updatedAt = now;
  job.finishedAt = now;
  job.durationMs = now - job.startedAt;
  job.error = err && err.message ? err.message : String(err || 'Unknown error');
  return job;
}

function getJob(id) {
  pruneExpiredJobs();
  return jobs.get(id) || null;
}

function listJobs() {
  pruneExpiredJobs();
  return Array.from(jobs.values())
    .reverse()
    .map(({ id, folder, name, status, createdAt, startedAt, finishedAt, durationMs, error }) => ({
      id,
      folder,
      name,
      status,
      createdAt,
      startedAt,
      finishedAt,
      durationMs,
      error,
    }));
}

module.exports = {
  createJob,
  completeJob,
  failJob,
  getJob,
  listJobs,
  pruneExpiredJobs,
  MAX_JOB_RESULT_BYTES,
};
