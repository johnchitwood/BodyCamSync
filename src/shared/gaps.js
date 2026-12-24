'use strict';
// Works out where each camera is missing picture or sound while others were recording. Pure logic, no files or screen.
(function (root) {
  const START_STOP = 5; // seconds: cameras never start in the same instant, so smaller differences are not listed

  const overlap = (a0, a1, b0, b1) => Math.max(0, Math.min(a1, b1) - Math.max(a0, b0));

  // cams: [{ id, start, duration, group: { officer, kind, tracks, skippedAudio } }]; checks: rows from the sound check
  // Returns a list ordered by time: { type, camId, s, e, others: [camId], ... } in shared-timeline seconds.
  function find(cams, checks) {
    const out = [];
    const end = (c) => c.start + c.duration;
    const first = Math.min(...cams.map((c) => c.start)), last = Math.max(...cams.map(end));
    const during = (c, s, e) => cams.filter((o) => o !== c && overlap(o.start, end(o), s, e) > 0).map((o) => o.id);
    // the same officer's camera of the same kind, when it was stopped and started again
    const sibling = (c) => cams.filter((o) => o !== c && c.group.officer && o.group.officer === c.group.officer && o.group.kind === c.group.kind);

    for (const c of cams) {
      const before = sibling(c).filter((o) => end(o) <= c.start + 1).sort((a, b) => end(b) - end(a))[0];
      const after = sibling(c).filter((o) => o.start >= end(c) - 1).sort((a, b) => a.start - b.start)[0];
      if (before) {
        const s = end(before), e = c.start;
        if (e - s >= START_STOP) out.push({ type: 'between', camId: c.id, prevId: before.id, s, e, others: during(c, s, e) });
      } else if (c.start - first >= START_STOP) {
        out.push({ type: 'late', camId: c.id, s: first, e: c.start, others: during(c, first, c.start) });
      }
      if (!after && last - end(c) >= START_STOP) out.push({ type: 'early', camId: c.id, s: end(c), e: last, others: during(c, end(c), last) });
    }

    // sound
    const rows = checks || [];
    const quiet = new Map(); // `${cam}_${track}` -> spans on the shared timeline
    for (const r of rows) {
      const c = cams.find((x) => x.id === r.groupId); if (!c || r.error) continue;
      const spans = r.silent ? [{ s: 0, e: c.duration, kind: 'none', whole: true }] : r.spans.map((x) => ({ ...x, e: Math.min(x.e, c.duration) }));
      // a sound track shorter than the picture has no sound for the remainder
      if (!r.silent && r.seconds > 0 && c.duration - r.seconds >= 2) spans.push({ s: r.seconds, e: c.duration, kind: 'none', short: true });
      quiet.set(`${c.id}_${r.track}`, spans.filter((x) => x.e > x.s).map((x) => ({ ...x, s: c.start + x.s, e: c.start + x.e })));
    }
    // does this camera have any track with sound for most of s..e?
    const hasSound = (id, s, e) => rows.some((r) => {
      if (r.groupId !== id || r.error || r.silent) return false;
      const c = cams.find((x) => x.id === id);
      const lost = (quiet.get(`${id}_${r.track}`) || []).reduce((a, x) => a + overlap(x.s, x.e, s, e), 0);
      return overlap(c.start, end(c), s, e) - lost > (e - s) / 2;
    });
    for (const c of cams) {
      const mine = rows.filter((r) => r.groupId === c.id);
      const skipped = (c.group.skippedAudio || []).length;
      if (!mine.length && checks) out.push({ type: skipped ? 'unreadable' : 'notrack', camId: c.id, s: c.start, e: end(c), others: during(c, c.start, end(c)) });
      for (const r of mine) {
        if (r.error) { out.push({ type: 'unchecked', camId: c.id, track: r.track, name: r.name, s: c.start, e: end(c), others: [] }); continue; }
        for (const x of quiet.get(`${c.id}_${r.track}`) || []) {
          const others = during(c, x.s, x.e);
          out.push({
            type: 'sound', kind: x.kind, whole: !!x.whole, short: !!x.short, camId: c.id, track: r.track, name: mine.length > 1 ? r.name : '',
            s: x.s, e: x.e, atStart: x.s - c.start < 1, others, heard: others.filter((id) => hasSound(id, x.s, x.e)),
            otherTrack: mine.some((o) => o !== r && !o.silent && !o.error && x.e - x.s - (quiet.get(`${c.id}_${o.track}`) || []).reduce((a, y) => a + overlap(y.s, y.e, x.s, x.e), 0) > (x.e - x.s) / 2),
          });
        }
      }
    }
    return out.sort((a, b) => a.s - b.s || a.e - b.e);
  }

  const api = { find, START_STOP };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.BCS = root.BCS || {}; root.BCS.gaps = api; }
})(typeof window !== 'undefined' ? window : globalThis);
