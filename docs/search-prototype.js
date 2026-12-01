// Prototype: vocabulary-based scored search (no LLM). Test + timing.
const fold = (s) => (s || '').normalize('NFD').replace(/[̀-ͯ]/g, '').toLowerCase()
  .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      cur.push(v); if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
function build(list) {
  const docs = list.map((s, i) => {
    const a = fold(s.artist), t = fold(s.title);
    return { i, artist: s.artist, title: s.title, a, t, toks: new Set((a + ' ' + t).split(' ').filter(Boolean)) };
  });
  const vocab = new Map(); // token -> [doc idx]
  docs.forEach((d, idx) => d.toks.forEach(tok => { if (!vocab.has(tok)) vocab.set(tok, []); vocab.get(tok).push(idx); }));
  return { docs, vocab, words: [...vocab.keys()] };
}
function tokenHits(q, idx) {
  // returns Map docIdx -> score for one query token
  const hits = new Map();
  const add = (list, sc) => list.forEach(d => { if (!hits.has(d) || hits.get(d) < sc) hits.set(d, sc); });
  if (idx.vocab.has(q)) add(idx.vocab.get(q), 100);              // whole word
  if (q.length >= 2) for (const w of idx.words) {                // word prefix (vocab scan, cheap)
    if (w !== q && w.startsWith(q)) add(idx.vocab.get(w), 80);
  }
  if (q.length >= 4 && hits.size === 0) {                         // typo: only when nothing else matched
    const max = q.length >= 7 ? 2 : 1;
    for (const w of idx.words) {
      if (Math.abs(w.length - q.length) > max) continue;
      const d = lev(q, w, max);
      if (d <= max) add(idx.vocab.get(w), 60 - 15 * d);
    }
  }
  if (hits.size === 0 && q.length >= 3) for (let d = 0; d < idx.docs.length; d++) { // substring fallback
    if (idx.docs[d].a.includes(q) || idx.docs[d].t.includes(q)) hits.set(d, 40);
  }
  return hits;
}
function search(idx, raw, limit = 100) {
  const qs = fold(raw).split(' ').filter(Boolean).slice(0, 5);
  if (!qs.length) return [];
  const perTok = qs.map(q => tokenHits(q, idx));
  const cand = new Map();
  perTok.forEach((h, k) => h.forEach((sc, d) => {
    if (!cand.has(d)) cand.set(d, { score: 0, matched: 0 });
    const c = cand.get(d); c.score += sc; c.matched++;
  }));
  const phrase = fold(raw);
  const out = [];
  for (const [d, c] of cand) {
    const doc = idx.docs[d];
    let score = c.score / qs.length + (c.matched === qs.length ? 50 : 0);
    if ((doc.t.includes(phrase) || doc.a.includes(phrase)) && phrase.length >= 3) score += 30;
    out.push({ d, score, all: c.matched === qs.length });
  }
  out.sort((x, y) => (y.all - x.all) || (y.score - x.score));
  return out.slice(0, limit).map(o => `${idx.docs[o.d].artist} - ${idx.docs[o.d].title} (${o.score.toFixed(0)})`);
}
module.exports = { build, search, fold, lev };
if (require.main === module) {
  const sample = [
    ['Queen','Bohemian Rhapsody'],['Céline Dion','My Heart Will Go On'],['Bon Jovi','Bring Me to Life'],
    ['AC/DC','Back in Black'],['Journey',"Don't Stop Believin'"],['Taylor Swift','Shake It Off'],
    ['Johnny Cash','Ring of Fire'],['Whitney Houston','I Wanna Dance with Somebody'],['Bee Gees','Stayin Alive'],
    ['Bruce Springsteen','Born to Run'],['Lady Gaga','Bad Romance'],['Adele','Rolling in the Deep']
  ].map(([artist, title]) => ({ artist, title }));
  const idx = build(sample);
  for (const q of ['queen rhapsody','rhapsody queen','bohemian rapsody','celine','ring','bring','ac/dc','believing','stayin alive','whitny houston','rolling deep','born run','bad romace','dance somebody','shake']) {
    console.log(JSON.stringify(q).padEnd(22), search(idx, q).slice(0, 3));
  }
  // timing on synthetic 96k library
  const words = 'love night heart dance baby one time world fire rain river town road home star blue red sky dream king queen rock roll born run stay alive shake off romance deep rhapsody magic moon sun light'.split(' ');
  const rnd = (n) => Math.floor(Math.random() * n);
  const big = Array.from({ length: 96000 }, () => ({
    artist: words[rnd(words.length)] + ' ' + words[rnd(words.length)] + ' ' + words[rnd(words.length)],
    title: [1, 2, 3, 4].map(() => words[rnd(words.length)]).join(' ')
  }));
  let t0 = Date.now(); const bidx = build(big); const tb = Date.now() - t0;
  for (const q of ['love night', 'rapsody qeen', 'ring of fire', 'xq zzzz']) {
    t0 = Date.now(); search(bidx, q); console.log('bench', JSON.stringify(q), (Date.now() - t0) + ' ms');
  }
  console.log('build ms', tb, 'vocab size', bidx.words.length);
}
