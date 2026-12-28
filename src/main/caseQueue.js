'use strict';
// Runs one kind of background job (transcripts, or speaker identification) for one case at a time. A second case
// waits its turn, so opening another case never stops or loses the first one.
//
// run(id, emit, opts, signal) does the work and never throws for an ordinary failure. Every message gets the case's id.
// Each job ends with exactly one { state: 'finished' } or { state: 'cancelled' }.
function caseQueue(run) {
  let current = null; // { id, ac, done }
  const waiting = [];

  async function next() {
    if (current || !waiting.length) return;
    const job = waiting.shift(), ac = new AbortController();
    let settled;
    current = { id: job.id, ac, done: new Promise((r) => { settled = r; }) };
    let failed = false;
    const emit = (m) => { if (m.state === 'error') failed = true; job.emit(m); };
    try {
      do { current.again = false; await run(job.id, emit, job.opts, ac.signal); } while (current.again && !failed && !ac.signal.aborted);
    } catch (e) { if (!ac.signal.aborted) job.emit({ state: 'error', error: String((e && e.message) || e) }); }
    current = null;
    job.emit(ac.signal.aborted ? { state: 'cancelled' } : { state: 'finished', overall: 1 });
    job.done(); settled();
    next();
  }

  const active = (id) => !!current && current.id === id && !current.ac.signal.aborted;
  return {
    // Resolves when this case's job has ended.
    start(id, emit, opts = {}) {
      if (active(id)) return current.done;
      const queued = waiting.find((j) => j.id === id);
      if (queued) { queued.opts = opts; return queued.promise; }
      const job = { id, opts, emit: (m) => emit({ projectId: id, ...m }) };
      job.promise = new Promise((r) => { job.done = r; });
      waiting.push(job);
      if (current) job.emit({ state: 'queued' });
      next();
      return job.promise;
    },
    // Recordings were added to this case. A job reads the list when it starts, so one already running goes over it once
    // more before it ends (what is done is kept). Does nothing if this case has no running job.
    again(id) { if (active(id)) current.again = true; },
    // Stops this case's job, or every job if no id is given. Resolves once its files are no longer in use.
    cancel(id) {
      for (const j of waiting.filter((x) => !id || x.id === id)) { waiting.splice(waiting.indexOf(j), 1); j.emit({ state: 'cancelled' }); j.done(); }
      if (!current || (id && current.id !== id)) return Promise.resolve();
      const { done } = current;
      current.ac.abort();
      return done;
    },
    busy: (id) => active(id) || waiting.some((j) => j.id === id), // running or waiting its turn
  };
}

module.exports = { caseQueue };
