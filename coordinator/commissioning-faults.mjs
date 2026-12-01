import { observationKey } from './coordinator.mjs';

const sourceTask = '14ym01uz1hf';
const targetTask = '14ym01uz1g2';
const modes = new Set(['transient-source', 'lost-projection-ack', 'persistent-source-once']);
const digestPattern = /^[0-9a-f]{64}$/;

// A temporary, explicit commissioning registration never changes ordinary jobs.
// Its destinations and two fault types are fixed; there is no HTTP control path.
export async function commissioningRegistration(job, instanceId, env, now = Date.now()) {
  if (job?.commissioningFault === undefined) return null;
  let registration;
  try { registration = JSON.parse(env.HOSTED_FAULT_REGISTRATION ?? ''); }
  catch { throw new Error('Hosted fault exercise is not registered'); }
  const entries = registration?.jobs;
  const opens = Date.parse(registration?.opensAt);
  const expires = Date.parse(registration?.expiresAt);
  if (!Array.isArray(entries) || entries.length < 1 || entries.length > 2 ||
      !Number.isFinite(opens) || !Number.isFinite(expires) || expires <= opens ||
      expires - opens > 3600000 || now < opens || now > expires) {
    throw new Error('Invalid or expired hosted fault registration');
  }
  if (job.jobId !== instanceId || !/^bm-stage5-hosted-(transient|lost-ack|policy)-[A-Za-z0-9_-]{1,40}$/.test(job.jobId) ||
      !modes.has(job.commissioningFault) || job.taskId !== sourceTask || job.reference !== 'BM-S1-C-3YBM6CGI' ||
      job.failureRecovery !== undefined || job.recoveryGate !== undefined ||
      env.ALLOWED_CLICKUP_TASK_IDS !== sourceTask || env.CLICKUP_PROJECTION_TASK_ID !== targetTask) {
    throw new Error('Unapproved hosted fault assignment or destination');
  }
  const matches = entries.filter(e => e?.jobId === job.jobId);
  const digest = await observationKey(job);
  if (matches.length !== 1 || matches[0].mode !== job.commissioningFault ||
      !digestPattern.test(matches[0].digest ?? '') || matches[0].digest !== digest) {
    throw new Error('Hosted fault input does not match its registration');
  }
  return { jobId: job.jobId, digest, mode: job.commissioningFault, sourceTask, targetTask };
}

export function initCommissioningFaults(sql) {
  sql.exec('CREATE TABLE IF NOT EXISTS commissioning_faults (point TEXT PRIMARY KEY, digest TEXT NOT NULL, calls INTEGER NOT NULL, evidence TEXT)');
}

export function claimCommissioningFault(sql, digest, point) {
  if (!digestPattern.test(digest) || !modes.has(point)) throw new Error('Invalid commissioning fault identity');
  const rows = [...sql.exec('INSERT INTO commissioning_faults(point,digest,calls) VALUES (?,?,1) ON CONFLICT(point) DO UPDATE SET calls=calls+1 WHERE digest=excluded.digest RETURNING calls', point, digest)];
  if (rows.length !== 1) throw new Error('Commissioning fault digest conflict');
  return rows[0].calls;
}

export function recordLostAcknowledgement(sql, digest, evidence) {
  if (!digestPattern.test(digest) || !/^\d+$/.test(evidence?.commentId ?? '') ||
      ![200, 201].includes(evidence?.httpStatus) || !Number.isFinite(Date.parse(evidence?.at))) {
    throw new Error('Invalid accepted-write evidence');
  }
  const saved = JSON.stringify({ commentId: evidence.commentId, httpStatus: evidence.httpStatus, at: evidence.at });
  const rows = [...sql.exec('UPDATE commissioning_faults SET evidence=COALESCE(evidence,?) WHERE point=? AND digest=? RETURNING calls', saved, 'lost-projection-ack', digest)];
  if (rows.length !== 1) throw new Error('Missing acknowledgement fault reservation');
}

export function readCommissioningFaults(sql) {
  return [...sql.exec('SELECT point,digest,calls,evidence FROM commissioning_faults ORDER BY point')]
    .map(row => ({ ...row, evidence: row.evidence ? JSON.parse(row.evidence) : null }));
}

export function commissioningAdapters(registration, ledger, fetcher = fetch) {
  return {
    async read(readSource) {
      if (['transient-source','persistent-source-once'].includes(registration?.mode)) {
        const call = await ledger.claimCommissioningFault(registration.digest, registration.mode);
        const limit=registration.mode==='transient-source'?2:4;
        if (call <= limit) throw new Error(registration.mode==='transient-source'?'Commissioning injected transient source failure (503)':'Commissioning injected persistent source failure (503)');
      }
      return readSource();
    },
    async fetch(url, options = {}) {
      const u = new URL(url);
      if (registration && (u.origin !== 'https://api.clickup.com' || u.pathname !== '/api/v2/task/' + targetTask + '/comment')) {
        throw new Error('Commissioning projection left its fixed destination');
      }
      const response = await fetcher(url, options);
      if (registration?.mode === 'lost-projection-ack' && options.method === 'POST' && response.ok) {
        const call = await ledger.claimCommissioningFault(registration.digest, registration.mode);
        if (call === 1) {
          const accepted = await response.clone().json();
          await ledger.recordLostAcknowledgement(registration.digest, {
            commentId: String(accepted.id ?? ''), httpStatus: response.status, at: new Date().toISOString(),
          });
          // The real target accepted the effect. Discard this acknowledgement;
          // production projection logic must recover it through its own GET.
          throw new Error('Commissioning discarded accepted ClickUp acknowledgement');
        }
      }
      return response;
    },
  };
}
