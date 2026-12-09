import { parentPort } from 'node:worker_threads';
import { initCv } from './cv.js';
import { tasks } from './tasks.js';

await initCv();
parentPort.postMessage({ ready: true });

parentPort.on('message', async ({ id, task, payload }) => {
  try {
    const fn = tasks[task];
    if (!fn) throw new Error(`unknown vision task ${task}`);
    const result = await fn(payload);
    parentPort.postMessage({ id, ok: true, result });
  } catch (e) {
    // OpenCV throws numbers or plain objects for C++ exceptions: make sure something readable crosses the boundary.
    const message = e instanceof Error ? e.message : `OpenCV error ${JSON.stringify(e)}`;
    parentPort.postMessage({ id, ok: false, error: { message, stack: e && e.stack ? String(e.stack) : '' } });
  }
});
