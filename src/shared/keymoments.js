'use strict';
// Suggests moments worth checking by looking for common phrases in the transcript. Pure logic, no files or screen.
// Every result is a suggestion for the reviewer: a machine transcript mishears words, and a missing phrase does not
// mean it was not said.
(function (root) {
  const CATS = [
    { id: 'miranda', name: 'Miranda warning', chain: 60 },
    { id: 'rights', name: 'Invoking a right', chain: 8 },
    { id: 'consent', name: 'Consent request', chain: 8 },
    { id: 'custody', name: 'Arrest or free to leave', chain: 8 },
    { id: 'command', name: 'Command', chain: 8 },
    { id: 'sobriety', name: 'Sobriety or breath test', chain: 30 },
  ];

  // Text is matched in lower case with punctuation removed and apostrophes dropped (don't -> dont).
  const search = '(?:search|look (?:in|through|inside|around)|check (?:the|your|inside|in)|take a (?:quick )?(?:look|peek)|pat you)';
  const R = (cat, label, re) => ({ cat, label, re: new RegExp('\\b(?:' + re + ')\\b', 'g') });
  const RULES = [
    R('miranda', 'silence', '(?:right|rights) to (?:remain|be|stay) silent'),
    R('miranda', 'used against you', '(?:anything|everything|whatever) you (?:say|do say|tell)\\b.{0,30}\\b(?:used|held) against you|(?:used|held) against you in (?:a )?court'),
    R('miranda', 'lawyer', 'right to (?:an? |have an? |talk to an? |speak (?:to|with) an? |consult(?: with)? an? |the presence of an? )(?:attorney|lawyer)|(?:attorney|lawyer) present (?:during|while|before|with you)'),
    R('miranda', 'appointed lawyer', '(?:cannot|cant|can not|unable to) afford (?:an? |to hire an? |one)|(?:attorney|lawyer|one) (?:will|can) be (?:appointed|provided)'),
    R('miranda', 'understanding', 'understand (?:these|those|your|each of these|the) rights|understand what ive (?:just )?(?:read|told)|rights (?:as )?(?:ive|i have) (?:just )?(?:read|explained)|with these rights in mind'),
    R('miranda', 'mention of Miranda', 'miranda|read (?:you|him|her|them) (?:your|his|her|their) rights'),

    R('rights', 'asks for a lawyer', '(?:i|id|ill) (?:\\w+ ){0,2}(?:want|need|like|get|call|talk to|speak to) (?:to (?:\\w+ ){1,3})?(?:an?|my) (?:lawyer|attorney)|(?:can|could|may) i (?:\\w+ ){0,2}(?:have|call|talk to|speak (?:to|with)|get) (?:an?|my) (?:lawyer|attorney)|(?:do|should) i need (?:an?|my) (?:lawyer|attorney)|not (?:\\w+ ){0,4}without (?:an?|my) (?:lawyer|attorney)'),
    R('rights', 'declines to talk', 'i (?:dont|do not) (?:want|wanna|have) (?:to )?(?:talk|speak|answer|say anything)|(?:im|i am) not (?:answering|talking|saying|going to (?:answer|talk|say))|(?:plead|pleading|take|taking|invoke|invoking) (?:the|my) (?:fifth|5th)|(?<!rights? to )(?:remain|stay|be) silent|(?:remaining|staying) silent'),
    R('rights', 'refuses a search', '(?:dont|do not|didnt|did not|never|not) (?:\\w+ )?(?:consent|consenting)|(?:cant|cannot|dont|do not) (?:want you to )?search (?:my|me)|no you (?:cant|may not|cannot) (?:search|look)'),

    R('consent', 'asks to search', `(?:can|could|may|mind if|okay if|ok if|alright if|all right if|cool if|problem if|care if|good if) (?:i|we|he|she|they|my partner|this officer)(?: \\w+){0,3} ${search}`),
    R('consent', 'asks to search', `(?:let|allow) (?:me|us|him|her)(?: \\w+){0,2} ${search}`),
    R('consent', 'asks for consent', '(?:give|giving|have|get|got|need) (?:me |us )?(?:your |any )?(?:consent|permission)|do you consent|(?:your )?(?:consent|permission) (?:to|for us to|for me to) (?:search|look|enter|come)|you mind (?:me|us) (?:searching|looking|checking)|consent to (?:a |the )?search'),
    R('consent', 'asks to come in', '(?:can|could|may|mind if|okay if|ok if) (?:i|we) (?:\\w+ )?(?:come in|come inside|step in|step inside|enter)'),

    R('custody', 'arrest', '(?:youre|you are|your|hes|shes|he is|she is|theyre) (?:\\w+ )?under arrest|placing you under arrest|(?:youre|you are|your) being (?:arrested|placed under arrest)|you are going to jail|youre going to jail'),
    R('custody', 'detained', '(?:being|been|youre|you are|im|am i|just|not) detained|detaining you'),
    R('custody', 'free to leave', '(?:not )?free to (?:go|leave)|(?:can|may|could) i (?:go|leave)(?: now| home)?\\b(?! (?:to|get|and|in|back|over|see|there))|you can(?:t|not)? leave|(?:not|arent) under arrest'),

    R('command', 'hands', '(?:show|let) me (?:see )?your hands|hands (?:up|on (?:the|your)|out of|where i can|above|behind)|(?:put|keep|get|place) (?:your|both|both your) hands|hands behind your back'),
    R('command', 'get out', '(?:step|get|come|hop|jump) (?:on )?out(?: of)?(?: \\w+)? (?:the |your )?(?:car|vehicle|truck|van)|(?:step|hop) (?:on )?out (?:for me|here|please)|exit the (?:car|vehicle|truck|van)'),
    R('command', 'get down', 'get (?:down )?on (?:the|your) (?:ground|knees|stomach|floor)|get down|on your (?:stomach|knees)|(?:sit|lay|lie) (?:back )?down'),
    R('command', 'stop', '(?:dont|do not) (?:fucking )?move|(?:stop|quit) (?:resisting|moving|reaching|running|fighting|pulling)|(?:dont|do not) (?:reach|resist|run)|stop(?: \\w+)? police|police stop|(?:stop )(?:stop ?)+|freeze'),
    R('command', 'drop it', 'drop (?:it|the (?:gun|knife|weapon|phone|bag))|put (?:it|the (?:gun|knife|weapon)) down'),
    R('command', 'turn or face away', 'turn around|face away|face the (?:car|vehicle|wall|other way)|spread your (?:feet|legs)|walk back (?:to|towards?) (?:me|my voice|the sound)'),
    R('command', 'force warning', '(?:youre|you are|your) (?:going to|gonna) (?:get|be) (?:tased|tazed|shot|bit|bitten|sprayed|pepper sprayed)|(?:ill|i will|im going to|im gonna) (?:tase|taze|shoot|spray) you|taser taser|(?:youll|you will) (?:get|be) (?:tased|tazed|bit|bitten|shot)'),

    R('sobriety', 'eye test', '(?:follow|watch|look at|focus on) (?:\\w+ ){0,3}(?:tip|finger|pen|stylus|light)\\b|horizontal gaze|nystagmus|(?:with )?(?:your|just your|only your) eyes only|dont move your head|check your eyes'),
    R('sobriety', 'walk and turn', 'walk and turn|heel (?:to|and|the) toe|(?:nine|9) (?:heel|steps)|(?:left|right) foot (?:on|in front)|imaginary line'),
    R('sobriety', 'one-leg stand', 'one leg(?:ged)? stand|(?:raise|lift|pick up) (?:one|either|whichever|your) (?:foot|leg)|(?:six|6) inches off|(?:one|1) (?:thousand|one thousand)(?: and)? (?:one|1)|(?:one|1) thousand (?:two|2)|1001 1002'),
    R('sobriety', 'sobriety tests', 'field sobriety|sobriety (?:test|tests|exercises)|(?:say|recite) (?:the|your) (?:alphabet|abcs)|(?:few|couple|some) (?:of )?(?:tests|exercises)|had anything to drink|(?:how much|what) (?:have|did) you (?:have |had )?(?:to )?drink|been drinking'),
    R('sobriety', 'breath test', 'preliminary breath|breath (?:test|sample)|\\bpbt\\b|breathaly[sz]er|(?:blow|blowing) (?:into|in|through|hard|steady)|keep blowing|deep breath and blow|refus\\w+ (?:to )?(?:submit|take)(?: to)? (?:a |the )?(?:breath |blood |urine |chemical )?test|refusal to (?:submit|take)|implied consent|(?:blood|urine) (?:test|sample|draw)'),
  ];
  const catOf = (id) => CATS.find((c) => c.id === id);
  const norm = (s) => String(s || '').toLowerCase().replace(/[’'`]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

  // lines: [{ gk, camId, t, local, len, text, omitted }] ; t = shared-timeline seconds, local = seconds into that camera's file
  function find(lines) {
    const byTrack = new Map();
    for (const l of lines) { if (!byTrack.has(l.gk)) byTrack.set(l.gk, []); byTrack.get(l.gk).push(l); }
    const hits = [];
    for (const list of byTrack.values()) {
      list.sort((a, b) => a.local - b.local);
      // Phrases often run across two transcript lines, so each track is searched as one text. A long pause breaks it.
      let text = ''; const at = []; // at: where each line starts in `text`
      list.forEach((l, i) => {
        const prev = list[i - 1];
        if (i) text += prev && l.local - (prev.local + prev.len) > 4 ? ' | ' : ' ';
        at.push(text.length); text += norm(l.text);
      });
      const lineAt = (pos) => { let lo = 0, hi = at.length - 1; while (lo < hi) { const m = (lo + hi + 1) >> 1; if (at[m] <= pos) lo = m; else hi = m - 1; } return lo; };
      for (const r of RULES) {
        r.re.lastIndex = 0;
        for (let m; (m = r.re.exec(text));) {
          if (!m[0]) { r.re.lastIndex++; continue; }
          if (m[0].includes('|')) { r.re.lastIndex = m.index + 1; continue; }
          const a = lineAt(m.index), b = lineAt(m.index + m[0].length - 1), l = list[a];
          const width = Math.max(1, (a + 1 < at.length ? at[a + 1] : text.length) - at[a]);
          const into = l.len * Math.min(1, (m.index - at[a]) / width); // position inside the line, by letters: approximate
          hits.push({ cat: r.cat, label: r.label, camId: l.camId, gk: l.gk, t: l.t + into, local: l.local + into, quote: list.slice(a, b + 1).map((x) => x.text).join(' '), noise: !!l.omitted });
        }
      }
    }
    // One reading or one request makes several hits, on several cameras: gather them into one moment.
    hits.sort((a, b) => a.t - b.t);
    const out = [];
    for (const h of hits) {
      const c = catOf(h.cat);
      let m = null;
      for (let i = out.length - 1; i >= 0; i--) if (out[i].cat === h.cat) { m = out[i]; break; }
      if (m && h.t - m.end <= c.chain) { m.hits.push(h); m.end = Math.max(m.end, h.t); }
      else out.push({ cat: h.cat, t: h.t, end: h.t, hits: [h] });
    }
    for (const m of out) {
      const h = m.hits[0];
      m.camId = h.camId; m.local = h.local;
      m.labels = [...new Set(m.hits.map((x) => x.label))];
      m.cams = [...new Set(m.hits.map((x) => x.camId))];
      // quote what the first camera heard, once per line
      m.quote = [...new Set(m.hits.filter((x) => x.gk === h.gk).map((x) => x.quote))].join(' … ');
      m.noise = m.hits.every((x) => x.noise);
    }
    return out;
  }

  // The reviewer's decision is stored with the camera and its file time, so it survives a new transcript or sync change.
  const matches = (d, m) => d.cat === m.cat && m.hits.some((h) => h.camId === d.camId && Math.abs(h.local - d.local) <= 3);

  const api = { CATS, RULES, find, matches, norm };
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else { root.BCS = root.BCS || {}; root.BCS.keymoments = api; }
})(typeof window !== 'undefined' ? window : globalThis);
