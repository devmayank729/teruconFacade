// Vision worker pool queue wait and run time logging (v3 plan, Phase 2.2).
import test from 'node:test';
import assert from 'node:assert/strict';
import { defaultCatalogue } from '../src/catalogue.js';
import { designContext, planFinals } from '../src/design.js';
import { setLogSink } from '../src/log.js';
import { toJpeg } from '../src/vision/image.js';
import { VisionPool } from '../src/vision/pool.js';
import { syntheticFacade } from '../src/vision/synthetic.js';

const restoreLog = () => setLogSink((line) => process.stderr.write(line + '\n'));

function parseVisionLogs(lines) {
  const out = [];
  for (const line of lines) {
    const m = line.match(/INFO terucon: vision ([A-Za-z0-9_]+): wait=([0-9.]+)s run=([0-9.]+)s( \[failed\])? \(queued=(\d+), busy=(\d+)\/(\d+)\)/);
    if (m) {
      out.push({
        task: m[1],
        wait_s: Number(m[2]),
        run_s: Number(m[3]),
        failed: !!m[4],
        queued: Number(m[5]),
        busy: Number(m[6]),
        size: Number(m[7]),
      });
    }
  }
  return out;
}

test('VisionPool logs queue wait and run time for readFloors, prepareRender, finishRender, draftRender and estimate', async () => {
  const lines = [];
  setLogSink((line) => lines.push(line));
  const pool = new VisionPool(1);
  try {
    // Warm the single worker so initial OpenCV/module load does not dominate the first task's queue wait.
    await pool.run('ping', { n: 1 });

    const img = syntheticFacade(4, 14.0, 640, 480, 0, true);
    const workJpeg = await toJpeg(img.data, img.w, img.h, 90);
    const read = await pool.run('readPhoto', { workJpeg, facts: { floors: 4 } });

    const cat = defaultCatalogue();
    const brief = {
      purpose: { type: 'commercial', subtype: 'Business centre' },
      budget: { tier: 1 },
      systems: [{ key: 'acp', sub: null }, { key: 'glass', sub: 'semi' }],
      scope: { mode: 'floors', floors: [1, 2, 3] },
      remove: ['vehicles'],
    };
    const specs = planFinals(brief, cat, designContext(brief, cat, {}));
    const base = { workJpeg, npz: Buffer.from(read.npz), summary: read.summary, brief, maskPng: null, cacheKey: 'vp-test' };

    // Submit readFloors + prepareRender + draftRender + estimate concurrently so queuing occurs on the 1-worker pool.
    const [, prep] = await Promise.all([
      pool.run('readFloors', { workJpeg, npz: Buffer.from(read.npz), summary: read.summary }),
      pool.run('prepareRender', { ...base, origJpeg: workJpeg, resolution: '1k' }),
      pool.run('draftRender', { ...base, spec: specs.modern, cat }),
      pool.run('estimate', { ...base, specs, cat }),
    ]);
    await pool.run('finishRender', { ...base, origJpeg: workJpeg, resolution: '1k', gen: Buffer.from(prep.canvasJpeg), wantSmall: false, alphaInward: true });

    const entries = parseVisionLogs(lines);
    const expected = ['readFloors', 'prepareRender', 'draftRender', 'estimate', 'finishRender'];
    for (const task of expected) {
      const hit = entries.find((e) => e.task === task);
      assert.ok(hit, `missing log line for ${task}`);
      assert.equal(hit.failed, false);
      assert.ok(Number.isFinite(hit.wait_s) && hit.wait_s >= 0);
      assert.ok(Number.isFinite(hit.run_s) && hit.run_s >= 0);
      assert.equal(pool.stats.tasks[task].count, 1);
      assert.equal(pool.stats.tasks[task].failed, 0);
    }

    // At least one of the concurrently queued tasks after readFloors waited behind the earlier task(s).
    const queuedWaits = ['prepareRender', 'draftRender', 'estimate'].map((t) => entries.find((e) => e.task === t).wait_s);
    assert.ok(Math.max(...queuedWaits) > 0, `expected queued tasks to record non-zero wait, got ${queuedWaits}`);
  } finally {
    await pool.close();
    restoreLog();
  }
});

test('VisionPool logs failed tasks and inline mode (size=0)', async () => {
  const lines = [];
  setLogSink((line) => lines.push(line));
  const pool = new VisionPool(0);
  try {
    const ok = await pool.run('ping', { n: 4 });
    assert.equal(ok.n, 5);
    await assert.rejects(() => pool.run('nonexistentTask', {}), /unknown vision task/);

    const entries = parseVisionLogs(lines);
    const ping = entries.find((e) => e.task === 'ping');
    assert.ok(ping);
    assert.equal(ping.wait_s, 0);
    assert.equal(ping.failed, false);

    const bad = entries.find((e) => e.task === 'nonexistentTask');
    assert.ok(bad);
    assert.equal(bad.failed, true);
    assert.equal(pool.stats.tasks.nonexistentTask.failed, 1);
  } finally {
    await pool.close();
    restoreLog();
  }
});
