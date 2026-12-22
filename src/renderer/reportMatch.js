'use strict';
// Finds the transcript moments most likely to bear on a statement from a police report.
// It compares words and well-known police topics, on this computer, and says why each moment was picked.
// It never decides whether a statement is true: silent events (driving, eyes, gait) usually have no words to find.
(function (root) {
  // Words too common, in reports or in speech, to say anything about a moment.
  const STOP = new Set(('a an the and or of to in on is it its that this was were for with as at be been being by from you i we he she they them him his her hers their our us are not but if so do did does have has had having your my me can could will would just um uh no yes yeah okay ok then than there here into out up down over also who whom which what when where while after before upon about all any some one said say saying stated state states told tell advised advise asked ask observed observe noticed saw see seen know knew got get go going went gonna like well right now back ' +
    'officer officers deputy trooper sergeant ofc sgt report reported approximately male female subject party individual person identified later time contact made make began started continued further additionally due both same because dont didnt im ive id hes shes thats its youre theyre were lets sir maam man guy').split(' '));
  const NUM = { zero: '0', two: '2', three: '3', four: '4', five: '5', six: '6', seven: '7', eight: '8', nine: '9', ten: '10', eleven: '11', twelve: '12', twenty: '20', thirty: '30' };
  // Report words and spoken words for the same thing.
  const SAME = [
    'vehicle car truck suv van sedan pickup', 'drink drank drunk drinking alcohol alcoholic beer beers liquor booze intoxicated wine vodka whiskey shots consumed',
    'marijuana weed cannabis pot thc', 'gun firearm pistol handgun weapon rifle', 'residence house home apartment', 'cellphone phone cell', 'handcuffs cuffs handcuffed cuffed handcuff cuff',
    'purse bag backpack', 'meth methamphetamine crystal', 'passenger passengers', 'license licence licensed dl', 'girlfriend boyfriend wife husband spouse', 'fight fought fighting altercation',
    'hit struck punched punch strike hitting slapped slap', 'choke choked strangle strangled strangulation choking', 'injury injuries injured hurt pain', 'ambulance paramedics ems medics', 'speed speeding mph', 'fled flee ran run running',
    'smell smelled odor odour smelling', 'search searched searching', 'arrest arrested arresting', 'warrant warrants', 'understand understood', 'pills pill medication prescription', 'knife blade',
  ];
  const canon = new Map();

  function stem(w) {
    if (w.length > 5 && w.endsWith('ing')) w = w.slice(0, -3);
    else if (w.length > 4 && w.endsWith('ied')) w = w.slice(0, -3) + 'y';
    else if (w.length > 4 && w.endsWith('ed')) w = w.slice(0, -2);
    else if (w.length > 4 && w.endsWith('ies')) w = w.slice(0, -3) + 'y';
    else if (w.length > 3 && w.endsWith('s') && !w.endsWith('ss')) w = w.slice(0, -1);
    if (w.length > 3 && /([^aeiouls])\1$/.test(w)) w = w.slice(0, -1); // stopped -> stopp -> stop
    if (w.length > 4 && w.endsWith('e')) w = w.slice(0, -1);
    return w;
  }
  SAME.forEach((g) => { const ws = g.split(' '); ws.forEach((w) => canon.set(stem(w), stem(ws[0]))); });

  const words = (t) => String(t).toLowerCase().replace(/[’']/g, '').replace(/(\d)[,](?=\d{3})/g, '$1').match(/\d+(?:\.\d+)?|[\p{L}\d]+/gu) || [];
  const plain = (t) => words(t).map((w) => NUM[w] || w);
  function terms(t) {
    const m = new Map(); // term -> the word as written
    for (const w of plain(t)) {
      if (STOP.has(w) || (w.length < 2 && !/\d/.test(w))) continue;
      const s = stem(w), k = canon.get(s) || s;
      if (!m.has(k)) m.set(k, w);
    }
    return m;
  }

  // Topics where a report uses set phrases and the officer says something quite different out loud.
  const TOPICS = [
    ['Miranda warning', /\bmiranda\b/i, /right to remain silent|used against you|right to (an attorney|a lawyer)|\bmiranda\b/i],
    ['Consent to search', /consent\w*.{0,60}search|search.{0,60}consent|permission.{0,30}search/i, /(mind|okay|ok|all right|alright|problem) (if|with) (i|we|me|us).{0,25}(search|look|check)|(can|could|may) (i|we).{0,20}(search|take a look|look (in|through|around)|pat)|consent to|permission to search/i],
    ['Pat-down', /pat[- ]?(down|search|frisk)|frisk/i, /pat you|pat[- ]?down|(anything|something) (on you|sharp|that('s| is| will)? (gonna|going to)? ?(poke|stick|hurt))|poke (or stick )?me|weapons on you/i],
    ['Reason for the stop', /(initiated|conducted|effected|performed|made) (a|the) (traffic )?stop|reason for (the|my) (stop|contact)/i, /(reason|know why).{0,25}(stop|pull)\w*|(stopped|pulled|pulling|stopping) you/i],
    ['License and insurance', /driver'?s licen[sc]e|proof of insurance|registration/i, /licen[sc]e.{0,30}(insurance|registration|with you|on you)|proof of insurance|(got|have) (your|an?) (id|licen[sc]e|insurance)/i],
    ['Drinking question', /consum\w+.{0,30}(alcohol|drink|beer)|(had|been) drinking|admitted.{0,30}(drink|beer|alcohol)/i, /(how much|anything|been|had).{0,15}(to drink|drinking)|(a|one|two|couple|few|\d+) (of )?(beers?|drinks?|shots?)\b/i],
    ['Rights understood, or a lawyer asked for', /(underst\w+|waive\w*|invoke\w*).{0,40}rights|(agreed|willing|declined|refused) to (speak|talk|answer)|(attorney|lawyer)/i, /understand.{0,40}(rights|that|explained)|(talk|speak) (to|with) (me|you|us)\b|\b(lawyer|attorney)\b|answer (any |your |my )?questions/i],
    ['Odor of alcohol or drugs', /(odor|smell)\w*.{0,60}(alcohol|beverage|marijuana|cannabis)/i, /smell\w*.{0,30}(alcohol|booze|beer|weed|marijuana|it)|can smell/i],
    ['Eye test (HGN)', /\bhgn\b|horizontal gaze|nystagmus/i, /follow (the|my).{0,25}(tip|pen|finger|light|stimulus)|(with|just) your eyes|don'?t move your head|keep your head still/i],
    ['Walk-and-turn', /walk[- ]and[- ]turn|\bwat\b.{0,20}test|heel[- ]to[- ]toe/i, /heel[- ]to[- ]toe|nine steps|9 steps|walk.{0,20}(line|turn)|touch(ing)? heel/i],
    ['One-leg stand', /one[- ]leg(ged)?[- ]stand|\bols\b/i, /(one|1) (leg|foot)|(raise|lift).{0,20}(foot|leg)|(six|6) inches|one thousand (and )?(one|two)/i],
    ['Preliminary breath test', /\bpbt\b|preliminary (breath|screening)|portable breath/i, /\bpbt\b|(keep|start|deep breath|big breath).{0,30}blow\w*|blow.{0,25}(into|in|hard|this|tube)|breath (test|sample)/i],
    ['Test refusal or advisory', /advisory|refus\w+.{0,40}(test|breath|blood|urine)|(breath|blood|urine) test/i, /refus\w+.{0,30}(test|crime)|(take|submit to) (a|the) (breath|blood|urine)?.{0,10}test|(consult|talk|speak) (with|to) (an attorney|a lawyer)/i],
    ['Arrest', /(placed|under|advised).{0,30}arrest|was arrested|into custody/i, /under arrest|(hands|arms?) behind your back|place you (under|in)/i],
    ['Handcuffs', /handcuff|double[- ]lock/i, /handcuff|\bcuffs?\b|hands behind your back|double[- ]lock|too tight/i],
    ['Commands', /command|order(ed|s)|instructed|directed/i, /(show|see) (me )?your hands|get (on|out)|on the ground|stop (moving|resisting|reaching)|step out|put your hands|don'?t move|drop (it|the)|turn around/i],
    ['Resisting', /resist|pull(ed|ing) away|tens(ed|ing)|obstruct/i, /stop (resisting|pulling|fighting|moving)|quit (resisting|pulling)|not resisting|give me your (hand|arm)/i],
    ['Taser or chemical spray', /\btaser|\becw\b|\bcew\b|chemical (agent|irritant|spray)|pepper spray|\boc\b spray/i, /\btaser\b|\btased?\b|pepper spray|\bsprayed?\b/i],
    ['Medical', /injur|medical|ambulance|\bems\b|paramedic|complain\w+ of pain/i, /(are you|you) (hurt|injured|okay|all right)|ambulance|paramedic|\bems\b|medic\b|can'?t breathe|hurts\b|hospital/i],
    ['Strangulation', /strangl|chok|imped\w+.{0,20}breath/i, /chok\w+|strangl\w+|(couldn'?t|can'?t|could not) breathe|(hands?|arm).{0,20}(neck|throat)/i],
    ['Exit order', /(step|exit|get|remove\w*).{0,20}(out of|from)? ?the (vehicle|car|truck)/i, /(step|hop|come|get) out|out of the (car|vehicle|truck)/i],
    ['Canine sniff', /\bk-?9\b|canine|\bsniff/i, /\bk-?9\b|canine|\bdogs?\b.{0,30}(sniff|alert|around|run|car|here)|run (my|the|a) dog/i],
  ];

  // Longest run of words in the same order in both lists, allowing gaps.
  function lcs(a, b) {
    let prev = new Array(b.length + 1).fill(0);
    for (let i = 1; i <= a.length; i++) {
      const cur = [0];
      for (let j = 1; j <= b.length; j++) cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
      prev = cur;
    }
    return prev[b.length];
  }
  function quotesIn(text) {
    const out = [];
    for (const m of String(text).matchAll(/“([^”]{6,400})”|"([^"]{6,400})"/g)) { const w = plain(m[1] || m[2]); if (w.length >= 3) out.push(w); }
    return out;
  }

  const SPAN = 15; // seconds of talk looked at together
  const APART = 12; // suggestions closer than this are the same moment

  // lines: [{ t, text, ref }] sorted by time (t = seconds on the shared timeline)
  function createIndex(lines) {
    const L = lines.map((l) => ({ ...l, plain: plain(l.text), terms: terms(l.text), topics: TOPICS.map((x) => x[2].test(l.text)) }));
    const post = new Map();
    L.forEach((l, i) => { for (const k of l.terms.keys()) { if (!post.has(k)) post.set(k, []); post.get(k).push(i); } });
    const idf = (k) => { const n = (post.get(k) || []).length; return n ? Math.log(1 + L.length / n) * (/^\d+$/.test(k) ? 0.5 : 1) : 0; };

    function suggest(statement, max = 3) {
      if (!L.length) return [];
      const q = terms(statement);
      const topicIds = TOPICS.map((x, i) => (x[1].test(statement) ? i : -1)).filter((i) => i >= 0);
      const quotes = quotesIn(statement);
      const known = [...q.keys()].filter((k) => post.has(k));
      const absent = q.size - known.length;
      const total = known.reduce((a, k) => a + idf(k), 0) + absent * Math.log(1 + L.length) * 0.8 || 1;

      const starts = new Set();
      for (const k of known) if (post.get(k).length < Math.max(40, L.length * 0.2)) post.get(k).forEach((i) => starts.add(i));
      if (topicIds.length) L.forEach((l, i) => { if (topicIds.some((t) => l.topics[t])) starts.add(i); });
      if (quotes.length) L.forEach((l, i) => { const w = l.plain; if (quotes.some((p) => lcs(p, w) >= Math.min(3, p.length * 0.6))) starts.add(i); });

      const found = [];
      for (const i of starts) {
        const got = new Map(); let topic = -1, end = i;
        for (let j = i; j < L.length && j < i + 4 && L[j].t - L[i].t <= SPAN; j++) {
          for (const k of known) if (L[j].terms.has(k)) got.set(k, Math.max(got.get(k) || 0, j === i ? 1 : 0.7));
          for (const t of topicIds) if (topic < 0 && L[j].topics[t] && j === i) topic = t;
          end = j;
        }
        let quote = 0;
        for (const p of quotes) {
          const w = []; for (let j = i; j <= end; j++) w.push(...L[j].plain);
          quote = Math.max(quote, lcs(p, w.slice(0, p.length * 2 + 4)) / p.length);
        }
        let sum = 0; for (const [k, w] of got) sum += idf(k) * w;
        const cover = sum / total;
        const real = [...got.keys()].filter((k) => !/^\d+$/.test(k)).length;
        const isQuote = quote >= 0.6;
        if (!isQuote && topic < 0 && !(real >= 2 && cover >= 0.2) && !(real >= 1 && cover >= 0.45)) continue;
        const strong = isQuote || topic >= 0 || (real >= 3 && cover >= 0.4);
        found.push({
          line: L[i], score: sum * (0.5 + cover) + (topic >= 0 ? 4 : 0) + (isQuote ? 12 * quote : 0),
          level: strong ? 'strong' : 'possible', topic: topic >= 0 ? TOPICS[topic][0] : null,
          quote: isQuote ? (quote > 0.95 ? 'same' : 'close') : null,
          shared: [...got.keys()].sort((a, b) => idf(b) - idf(a)).slice(0, 5).map((k) => q.get(k)), terms: new Set(got.keys()),
        });
      }
      found.sort((a, b) => b.score - a.score || a.line.t - b.line.t);
      const out = [];
      for (const f of found) {
        if (out.length >= max) break;
        if (out.some((o) => Math.abs(o.line.t - f.line.t) < APART)) continue;
        if (out.length && f.score < out[0].score * 0.35) break;
        out.push(f);
      }
      return out;
    }
    return { suggest, size: L.length };
  }

  // Splits text into [word-or-gap, isShared] pieces so shared words can be underlined.
  function markShared(text, shared) {
    return String(text).split(/([\p{L}\p{N}’']+)/u).filter(Boolean).map((p) => {
      const k = [...terms(p).keys()][0];
      return [p, !!k && shared.has(k)];
    });
  }

  const api = { createIndex, terms, markShared, TOPICS };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.BCS = root.BCS || {}; root.BCS.reportMatch = api; }
})(typeof window !== 'undefined' ? window : globalThis);
