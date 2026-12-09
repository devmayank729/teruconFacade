// server2 is the EXPERIMENT beside the original backend (../server). It must never write where the original writes.
// start() calls this before anything is created. It looks at the effective environment: shell settings win over the
// .env file (config.js loadEnvFile), so a value exported in the shell is checked too.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { env } from './config.js';
import { SERVER_DIR, dataDir } from './runtime.js';
import { siteDir } from './site.js';

export const DEFAULT_PORT = 8010;
export const ORIGINAL_PORT = 8000;

/** The real location of a path, also when its last parts do not exist yet (so a symlink cannot hide the target). */
function real(p) {
  let head = path.resolve(p);
  const tail = [];
  while (!fs.existsSync(head) && path.dirname(head) !== head) {
    tail.unshift(path.basename(head));
    head = path.dirname(head);
  }
  return path.join(fs.realpathSync(head), ...tail);
}

function inside(child, parent) {
  const rel = path.relative(real(parent), real(child));
  return rel === '' || (!rel.startsWith(`..${path.sep}`) && rel !== '..' && !path.isAbsolute(rel));
}

const localAddress = (url) => {
  try { return ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname); } catch { return false; }
};

/** Why this configuration may not start, in words; empty when it is isolated. */
export function isolationProblems({ port } = {}) {
  const problems = [];
  if (Number(port) === ORIGINAL_PORT) problems.push(`Port ${ORIGINAL_PORT} belongs to the original backend. server2 uses ${DEFAULT_PORT}.`);
  const own = [SERVER_DIR, os.tmpdir()];
  if (!own.some((dir) => inside(dataDir(), dir))) problems.push('DATA_DIR must be inside server2 (or the system temp folder).');
  if (!own.some((dir) => inside(siteDir(), dir))) problems.push('SITE_DIR must be inside server2 (or the system temp folder).');
  if (env('MONGO_URI') && !/_server2$/.test(env('MONGO_DB'))) {
    problems.push('MONGO_URI is set: MONGO_DB must end in "_server2". Leave MONGO_URI blank to keep sessions in memory.');
  }
  if (env('CRM_WEBHOOK_URL') && !localAddress(env('CRM_WEBHOOK_URL'))) {
    problems.push('CRM_WEBHOOK_URL must stay blank: the experiment must not send leads to the real CRM.');
  }
  return problems;
}
