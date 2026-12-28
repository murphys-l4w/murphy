/* Murphy v3 — shared room for two · clean edition
   One room, no solo mode: playback (official YouTube IFrame embed only),
   queue, album, notes and history are shared via api/sync.php short polling
   (InfinityFree-friendly, no websockets). Browsing, selection and typing stay
   local to each device — no screen mirroring. Latest shared action wins.
   Catalogue metadata via iTunes/Deezer; lyrics via LRCLIB. */
'use strict';
const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const fmt = s => { s = Math.max(0, Math.floor(+s || 0)); return Math.floor(s/60) + ':' + String(s%60).padStart(2,'0'); };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const load = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v ?? d; } catch { return d; } };
const save = (k, v) => { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} };
const cleanTitle = t => String(t || '').replace(/\s*\(feat\..*?\)\s*/gi, '').replace(/\s*-\s*remaster.*$/i, '').trim();
const cleanArtist = a => String(a || '').split(',')[0].split('&')[0].split(/\sfeat\.?\s/i)[0].trim();
const slug = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
const noteKey = t => t ? `${slug(cleanArtist(t.artist)) || 'unknown'}::${slug(cleanTitle(t.title)) || 'unknown'}` : '';
const PLACEHOLDER = 'data:image/svg+xml;utf8,' + encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="400" height="400"><rect width="400" height="400" fill="#17171a"/><circle cx="200" cy="200" r="58" fill="none" stroke="#3f3f46" stroke-width="3"/><text x="200" y="246" font-family="system-ui,sans-serif" font-size="132" fill="#52525b" text-anchor="middle">&#9834;</text></svg>');
const THEMES = ['cli', 'white', 'amber', 'cyan', 'violet', 'pink'];
const isMobile = () => matchMedia('(max-width:1024px), (hover:none) and (pointer:coarse)').matches;

/* ── identity + room state ─────────────────────────────────────── */
let ME = load('murphy_identity', null);   // {clientId, name, code}
const S = {
  joined: false, seq: 0, lastOwnSeq: -1, serverOffset: 0,
  queue: [], qIndex: -1, current: null, shuffle: false, repeat: 0,
  album: [], history: [], notes: {}, users: {},
  view: { page: 'home' }, genre: '',
  selected: null, editingNoteId: null,
  lyrics: null, lyricsPlain: false, lyricsFor: null,
  lists: {}, searchTab: 'songs', lastQuery: '', searchCache: {}, searchMeta: {},
  cmdHist: [], cmdHistIdx: -1, lastT: 0, errStreak: 0,
  roomStatus: 'stopped',
};
const inAlbum = t => !!t && S.album.some(x => x.id === t.id);
const isMine = n => ME && n && n.authorId === ME.clientId;
const trackByRef = ref => { const [listId, idx] = ref.split(':'); return (S.lists[listId] || [])[+idx] || null; };
const otherUsers = () => Object.entries(S.users).filter(([id]) => ME && id !== ME.clientId).sort((a, b) => (b[1].lastSeen || 0) - (a[1].lastSeen || 0)).map(([, u]) => u);
const partnerUser = () => otherUsers()[0] || null;

/* ── toasts + terminal log ─────────────────────────────────────── */
let toastTimer;
function toast(msg) {
  const el = $('#toast'); el.textContent = msg; el.classList.add('show');
  clearTimeout(toastTimer); toastTimer = setTimeout(() => el.classList.remove('show'), 2700);
}
function tlog(html, cls = 'tl-out') {
  const log = $('#termLog'); if (!log) return;
  const div = document.createElement('div');
  div.className = cls; div.innerHTML = html;
  log.appendChild(div);
  while (log.children.length > 220) log.firstChild.remove();
  const body = $('#termBody'); body.scrollTop = body.scrollHeight;
}
function tcmd(raw) { tlog(esc(raw), 'tl-cmd'); }

/* ── catalogue API (metadata only — playback is YouTube embed) ─── */
async function fetchJSON(url, timeout = 9000) {
  const ctrl = new AbortController();
  const tm = setTimeout(() => ctrl.abort(), timeout);
  try {
    const r = await fetch(url, { signal: ctrl.signal });
    if (!r.ok) throw new Error('HTTP ' + r.status);
    return await r.json();
  } finally { clearTimeout(tm); }
}
const itCover = u => (u || '').replace('100x100bb.jpg', '600x600bb.jpg').replace('60x60bb.jpg', '600x600bb.jpg');
const PLACEHOLDER_RE = /^data:image\/svg/;
function itTrack(x) {
  if (!x || x.wrapperType !== 'track') return null;
  return {
    id: 'it' + x.trackId, extId: x.trackId, title: x.trackName || 'Unknown',
    artist: x.artistName || 'Unknown artist', artistId: x.artistId || null,
    album: x.collectionName || '', albumId: x.collectionId || null,
    cover: itCover(x.artworkUrl100) || PLACEHOLDER,
    durationSec: Math.round((x.trackTimeMillis || 0) / 1000),
    source: 'iTunes', link: x.trackViewUrl || x.collectionViewUrl || '#',
  };
}
function itAlbum(x) {
  return {
    albumId: x.collectionId, dzId: null, isDz: false, title: x.collectionName || 'Unknown album',
    artist: x.artistName || 'Unknown artist', artistId: x.artistId || null,
    cover: itCover(x.artworkUrl100) || PLACEHOLDER, link: x.collectionViewUrl || '#', trackCount: x.trackCount ?? null,
  };
}
function dzTrack(t, fb = {}) {
  const ar = t && typeof t.artist === 'object' ? t.artist : null;
  const al = t && typeof t.album === 'object' ? t.album : null;
  return {
    id: 'dz' + t.id, extId: t.id, title: t.title || t.title_short || 'Unknown',
    artist: ar?.name || (typeof t.artist === 'string' ? t.artist : '') || fb.artistName || 'Unknown artist',
    artistId: ar?.id ?? fb.artistId ?? null,
    album: al?.title || fb.albumTitle || '',
    albumId: al?.id ?? fb.albumId ?? null,
    cover: al?.cover_big || al?.cover_medium || al?.cover || fb.cover || PLACEHOLDER,
    durationSec: t.duration || 0, source: 'Deezer', link: t.link || fb.link || '#',
  };
}
function dzAlbum(x, fb = {}) {
  const ar = x && typeof x.artist === 'object' ? x.artist : null;
  return {
    albumId: null, dzId: x.id, isDz: true, title: x.title || x.name || 'Unknown album',
    artist: ar?.name || fb.artistName || 'Unknown artist', artistId: ar?.id ?? fb.artistId ?? null,
    cover: x.cover_xl || x.cover_big || x.cover_medium || x.cover || fb.cover || PLACEHOLDER,
    link: x.link || '#', trackCount: x.nb_tracks ?? x.trackCount ?? null,
  };
}
const itNorm = j => (j.results || []).map(itTrack).filter(Boolean);
async function itunesSearch(term, entity = 'song', limit = 30) {
  return fetchJSON(`https://itunes.apple.com/search?term=${encodeURIComponent(term)}&media=music&entity=${entity}&limit=${limit}`);
}

/* search relevance: score a candidate against what was typed, so merged
   iTunes + Deezer results keep the best match on top and junk sinks. */
const foldText = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();
function searchScore(t, q) {
  const qn = foldText(q); if (!qn) return 0;
  const title = foldText(t.title || t.name || ''), artist = foldText(t.artist || '');
  const album = foldText(t.album || '');
  let s = 0;
  if (title === qn || artist === qn) s += 7;
  if (title.startsWith(qn + ' ') || title.endsWith(' ' + qn) || title.includes(' ' + qn + ' ')) s += 4;
  if (artist.startsWith(qn + ' ') || artist.endsWith(' ' + qn) || artist.includes(' ' + qn)) s += 4;
  for (const w of qn.split(' ').filter(w => w.length > 1)) {
    if ((' ' + title + ' ').includes(' ' + w + ' ')) s += 1.3;
    if ((' ' + artist + ' ').includes(' ' + w + ' ')) s += 1.5;
    if ((' ' + album + ' ').includes(' ' + w + ' ')) s += 0.35;
  }
  if (/\b(karaoke|originally performed|tribute|made famous|in the style of)\b/.test(title) && !/\b(karaoke|tribute)\b/.test(qn)) s -= 3;
  if (/\b(instrumental|acapella|a cappella)\b/.test(title) && !/\b(instrumental|acapella)\b/.test(qn)) s -= 1.5;
  return s;
}
function mergeSearch(a, b, q, limit, keyFn) {
  const seen = new Map(); let i = 0;
  for (const item of [...a, ...b]) {
    const k = keyFn(item); if (!k || k === '|' || k === '-') continue;
    const sc = searchScore(item, q);
    const prev = seen.get(k);
    if (!prev) { seen.set(k, { item, sc, i: i++ }); continue; }
    // keep the better-covered copy (real artwork over placeholder) and the higher score
    const betterArt = PLACEHOLDER_RE.test(prev.item.cover || '') && item.cover && !PLACEHOLDER_RE.test(item.cover);
    if (betterArt || sc > prev.sc + 0.5) seen.set(k, { item, sc, i: prev.i });
  }
  return [...seen.values()].sort((x, y) => (y.sc - x.sc) || (x.i - y.i)).slice(0, limit).map(x => x.item);
}
const dzSearch = (path, timeout = 6000) => deezerJSONP(path, timeout).then(j => {
  if (!j || j.error) throw new Error(j?.error?.message || 'deezer error');
  return j.data || [];
});

/* songs: iTunes + Deezer together, so releases missing from one catalogue
   (e.g. new singles/albums only on Deezer) still show up in search. */
async function searchSongs(q, limit = 30) {
  const [it, dz] = await Promise.allSettled([
    itunesSearch(q, 'song', limit).then(itNorm),
    dzSearch(`search/track?q=${encodeURIComponent(q)}&limit=${Math.max(limit, 30)}`).then(arr => arr.map(t => dzTrack(t))),
  ]);
  if (it.status === 'rejected' && dz.status === 'rejected') throw new Error('search failed');
  const a = it.status === 'fulfilled' ? it.value : [];
  const b = dz.status === 'fulfilled' ? dz.value : [];
  return mergeSearch(a, b, q, limit, t => `${slug(cleanArtist(t.artist))}|${slug(cleanTitle(t.title))}`);
}
async function lookupTracks(ids) {
  if (!ids.length) return [];
  const j = await fetchJSON(`https://itunes.apple.com/lookup?id=${ids.join(',')}`);
  const byId = new Map((j.results || []).map(x => [String(x.trackId), itTrack(x)]).filter(([, t]) => t));
  return ids.map(id => byId.get(String(id))).filter(Boolean);
}
async function loadTrending(genreId = '') {
  if (!genreId) {
    try {
      const ts = (await dzSearch('chart/0/tracks?limit=24', 6000)).map(t => dzTrack(t));
      if (ts.length) return { tracks: ts, src: 'Deezer charts' };
    } catch {}
  }
  try {
    const g = genreId ? `/genre=${genreId}` : '';
    const rss = await fetchJSON(`https://itunes.apple.com/us/rss/topsongs/limit=25${g}/json`);
    const ids = (rss.feed?.entry || []).map(e => e.id?.attributes?.['im:id']).filter(Boolean);
    const ts = await lookupTracks(ids);
    if (ts.length) return { tracks: ts, src: 'iTunes charts' };
  } catch {}
  return { tracks: await searchSongs('top hits 2025', 25), src: 'iTunes search' };
}
async function loadAlbumsHome() {
  try {
    const a = (await dzSearch('chart/0/albums?limit=12', 6000)).map(x => dzAlbum(x));
    if (a.length) return a;
  } catch {}
  const j = await itunesSearch('top hits', 'album', 12);
  return (j.results || []).filter(x => x.wrapperType === 'collection').map(itAlbum);
}
async function searchAlbums(q) {
  const [it, dz] = await Promise.allSettled([
    itunesSearch(q, 'album', 24).then(j => (j.results || []).filter(x => x.wrapperType === 'collection').map(itAlbum)),
    dzSearch(`search/album?q=${encodeURIComponent(q)}&limit=24`).then(arr => arr.map(x => dzAlbum(x))),
  ]);
  if (it.status === 'rejected' && dz.status === 'rejected') throw new Error('search failed');
  return mergeSearch(it.status === 'fulfilled' ? it.value : [], dz.status === 'fulfilled' ? dz.value : [], q, 24,
    al => `${slug(al.title)}|${slug(al.artist)}`);
}
async function searchArtists(q) {
  const [it, dz] = await Promise.allSettled([
    itunesSearch(q, 'musicArtist', 24).then(j => (j.results || []).filter(x => x.artistName).map(x => ({
      artistId: x.artistId, name: x.artistName, genre: x.primaryGenreName || '', cover: itCover(x.artworkUrl100) || '', link: x.artistLinkUrl, isDz: false,
    }))),
    dzSearch(`search/artist?q=${encodeURIComponent(q)}&limit=24`).then(arr => arr.map(x => ({
      artistId: x.id, name: x.name, genre: '', cover: x.picture_xl || x.picture_big || x.picture_medium || '', link: x.link, isDz: true,
    }))),
  ]);
  if (it.status === 'rejected' && dz.status === 'rejected') throw new Error('search failed');
  // Deezer first: on identical artist names keep the Deezer entry, whose
  // catalogue carries the newest releases (top tracks + full album list).
  return mergeSearch(dz.status === 'fulfilled' ? dz.value : [], it.status === 'fulfilled' ? it.value : [], q, 24, a => slug(a.name));
}
async function artistCatalogue(artistId, artistName, isDz = false) {
  let songs = [], albums = [];
  if (artistId && isDz) {
    // Deezer artist → its real top tracks + albums (covers new releases iTunes never had)
    const [top, al] = await Promise.allSettled([
      dzSearch(`artist/${artistId}/top?limit=24`, 6500),
      dzSearch(`artist/${artistId}/albums?limit=24`, 6500),
    ]);
    if (top.status === 'fulfilled') songs = top.value.map(t => dzTrack(t, { artistName, artistId })).filter(t => t.title && t.artist);
    if (al.status === 'fulfilled') albums = al.value.map(x => dzAlbum(x, { artistName, artistId })).filter(a => a.title);
  } else if (artistId) {
    try {
      const raw = itNorm(await fetchJSON(`https://itunes.apple.com/lookup?id=${artistId}&entity=song&limit=24`));
      songs = raw.filter(t => t.artist.toLowerCase() === String(artistName).toLowerCase());
    } catch {}
    try {
      const j = await fetchJSON(`https://itunes.apple.com/lookup?id=${artistId}&entity=album&limit=24`);
      albums = (j.results || []).filter(x => x.wrapperType === 'collection').map(itAlbum);
    } catch {}
  }
  if (!songs.length) { try { songs = await searchSongs(artistName, 24); } catch {} }
  if (!albums.length) { try { albums = await searchAlbums(artistName); } catch {} }
  return { songs, albums };
}
async function albumTracks(al) {
  const title = al?.title || '', artist = al?.artist || '';
  if (al?.dzId) {
    try {
      const j = await deezerJSONP(`album/${al.dzId}`, 7000);
      const rows = j?.tracks?.data || [];
      if (!j?.error && rows.length) {
        const fb = { albumId: al.dzId, albumTitle: j.title || title, cover: j.cover_xl || j.cover_big || j.cover_medium || al.cover, artistId: al.artistId, artistName: artist };
        return rows.map(t => dzTrack(t, fb)).filter(t => t.id !== 'dzundefined');
      }
    } catch {}
  }
  if (al?.albumId) {
    try {
      const ts = itNorm(await fetchJSON(`https://itunes.apple.com/lookup?id=${al.albumId}&entity=song&limit=60`));
      if (ts.length) return ts;
    } catch {}
  }
  try { return await searchSongs(`${artist} ${title}`, 30); } catch { return []; }
}

/* ── radio: a queue of similar artists around one seed track ───── */
const radioCache = new Map();        // deezer artist id -> similar tracks
const radioArtistCache = new Map();  // normalized artist name -> deezer artist id | null
const radioArtistKey = a => slug(String(a || '').replace(/\s+(?:feat\.?|ft\.?)\s.*$/i, '').trim());
const radioKey = t => `${radioArtistKey(t.artist)}|${slug(cleanTitle(t.title))}`;
const isDzTrack = t => !!t && (t.source === 'Deezer' || /^dz\d+/.test(String(t.id || '')));

// Deezer's API answers with JSONP but omits CORS headers in Firefox; a script
// tag gets the same data and keeps this working on static/free hosting.
let dzJsonpSeq = 0;
function deezerJSONP(path, timeout = 6000) {
  return new Promise((resolve, reject) => {
    const name = `__dzcb${++dzJsonpSeq}_${Date.now()}`;
    const script = document.createElement('script');
    let done = false;
    const finish = (fn, value) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try { delete window[name]; } catch { window[name] = undefined; }
      script.remove();
      fn(value);
    };
    const timer = setTimeout(() => finish(reject, new Error('deezer timeout')), timeout);
    window[name] = data => finish(resolve, data);
    script.onerror = () => finish(reject, new Error('deezer network'));
    script.src = `https://api.deezer.com/${path}${path.includes('?') ? '&' : '?'}output=jsonp&callback=${name}`;
    document.head.appendChild(script);
  });
}

async function deezerArtistId(track) {
  if (!track || !track.artist) return null;
  if (isDzTrack(track) && track.artistId) return track.artistId;
  const key = slug(track.artist);
  if (!key) return null;
  if (radioArtistCache.has(key)) return radioArtistCache.get(key);
  let pick = null;
  try {
    const j = await deezerJSONP(`search/artist?q=${encodeURIComponent(track.artist)}&limit=5`, 5000);
    const list = (j && !j.error && j.data || []).filter(a => a && a.name && a.id);
    pick = list.find(a => slug(a.name) === key)
        || list.find(a => { const n = slug(a.name); return n.length >= 4 && (key.includes(n) || n.includes(key)); })
        || null;
  } catch {}
  radioArtistCache.set(key, pick ? pick.id : null);
  return pick ? pick.id : null;
}

async function deezerRelatedTracks(artistId, limit = 8) {
  try {
    const rel = await deezerJSONP(`artist/${artistId}/related?limit=${limit}`, 5000);
    const tops = await Promise.allSettled((!rel.error && rel.data || []).slice(0, limit)
      .map(a => deezerJSONP(`artist/${a.id}/top?limit=2`, 5000)));
    return tops.flatMap(r => r.status === 'fulfilled' && !r.value.error ? ((r.value.data || []).map(dzTrack)) : [])
      .filter(t => t.title && t.artist);
  } catch { return []; }
}

async function deezerRadioTracks(artistId) {
  if (!artistId) return [];
  if (radioCache.has(artistId)) return radioCache.get(artistId);
  let tracks = [];
  try {
    const j = await deezerJSONP(`artist/${artistId}/radio`, 5500);
    if (!j.error) tracks = (j.data || []).map(dzTrack).filter(t => t.title && t.artist);
  } catch {}
  // a thin radio (or none at all) gets topped up with related artists' top tracks
  const similar = tracks.filter(t => String(t.artistId || '') !== String(artistId));
  if (similar.length < 10) tracks = tracks.concat(await deezerRelatedTracks(artistId));
  if (tracks.length) radioCache.set(artistId, tracks);
  return tracks;
}

// Returns [seed, ...similar tracks] or null when Deezer has nothing useful.
async function buildRadioQueue(seed) {
  if (!seed) return null;
  const artistId = await deezerArtistId(seed);
  const tracks = await deezerRadioTracks(artistId);
  if (!tracks.length) return null;
  const seen = new Set([radioKey(seed)]);
  const seedArtistKey = radioArtistKey(seed.artist);
  const out = [seed];
  for (const t of tracks) {
    const k = radioKey(t);
    if (!k || k === '|' || seen.has(k)) continue;
    if (radioArtistKey(t.artist) === seedArtistKey) continue;   // similar artists, not more of the seed
    seen.add(k);
    out.push(t);
    if (out.length >= 21) break;
  }
  return out.length > 1 ? out : null;
}
const RADIO_LISTS = new Set(['search', 'artistTop', 'trending']);

/* ── youtube video resolution (search only — playback is the embed) ──
   Several independent Piped/Invidious search fronts are queried together,
   candidates are ranked (title + artist + duration, covers/karaoke/live
   demoted) and the best embeddable match wins. Successful lookups are
   cached; misses retry after a short cooldown instead of sticking. */
const videoCache = new Map();
const videoMiss = new Map();
const YT_SEARCH_TIMEOUT = 5500;
const ytPhrase = (h, p) => !!p && (h === p || h.startsWith(p + ' ') || h.endsWith(' ' + p) || h.includes(' ' + p + ' '));
function scoreVid(title, author, durSec, track) {
  const T = foldText(title), A = foldText(author);
  const want = foldText(cleanTitle(track.title));
  const wantA = foldText(cleanArtist(track.artist));
  const tTitle = foldText(track.title);
  if (!want) return -Infinity;
  let s = 0;
  // song title
  if (T === want || T.startsWith(want + ' ') || T.endsWith(' ' + want)) s += 4.2;
  else if (ytPhrase(T, want)) s += 3.2;
  const tw = want.split(' ').filter(w => w.length > 2);
  if (tw.length) {
    const hit = tw.filter(w => (' ' + T + ' ').includes(' ' + w + ' ')).length;
    s += hit === tw.length ? 1.4 : hit * 0.35;
  }
  // artist / channel
  if (wantA) {
    const aw = wantA.split(' ').filter(w => w.length > 1);
    if (ytPhrase(A, wantA)) s += 2.8;
    else {
      const hit = aw.filter(w => (' ' + A + ' ').includes(' ' + w + ' ')).length;
      if (aw.length && hit === aw.length) s += 2.0;
      else if (hit && hit >= Math.ceil(aw.length / 2)) s += 0.7;
    }
  }
  if (/\btopic\b/.test(A)) s += 0.7;
  if (/\b(official|audio|visualizer|lyric video)\b/.test(T)) s += 0.45;
  // duration is the strongest signal between karaoke/cover look-alikes
  const dur = +durSec || 0;
  if (dur > 0 && track.durationSec) {
    const d = Math.abs(dur - track.durationSec);
    if (d <= 3) s += 3.2; else if (d <= 8) s += 1.8; else if (d <= 15) s += 0.6; else if (d > 45) s -= 3;
  }
  // demote alternate versions unless the wanted track itself is one
  const badRe = /\b(karaoke|nightcore|sped up|speed up|slowed|reverb|8d audio|1 hour|10 hours|reaction|tutorial|instrumental|backing track|acapella|a cappella|made famous|tribute|in the style of)\b/g;
  const extra = (T.match(badRe) || []).filter(w => !tTitle.includes(w) && !want.includes(w));
  if (extra.length) s -= Math.min(9, extra.length * 2.5);
  if (T.includes('originally performed') && !tTitle.includes('originally performed')) s -= 3;
  if (/\b(live|concert|unplugged)\b/.test(T) && !/\b(live|concert|unplugged)\b/.test(tTitle)) s -= 2.2;
  if (/\bremix\b/.test(T) && !/\bremix\b/.test(tTitle)) s -= 1.6;
  if (/\bcover\b/.test(T) && !/\bcover\b/.test(tTitle)) s -= 2.2;
  return s;
}
function ytSearchUrls(q) {
  const eq = encodeURIComponent(q);
  return [
    `https://api.piped.private.coffee/search?q=${eq}&filter=music_songs`,
    `https://pipedapi.ducks.party/search?q=${eq}&filter=music_songs`,
    `https://invidious.f5.si/api/v1/search?q=${eq}&type=video`,
    `https://yt.chocolatemoo53.com/api/v1/search?q=${eq}&type=video`,
  ];
}
async function fetchYtCandidates(q) {
  const jobs = ytSearchUrls(q).map(async url => {
    const j = await fetchJSON(url, YT_SEARCH_TIMEOUT);
    const out = [];
    if (Array.isArray(j)) {                       // Invidious: [{ videoId, title, author, lengthSeconds }]
      for (const it of j) {
        if (!it || !it.videoId) continue;
        out.push({ videoId: it.videoId, title: it.title || '', author: it.author || '', durSec: it.lengthSeconds });
      }
    } else {                                      // Piped: { items: [{ url: '/watch?v=…', type: 'stream' }] }
      for (const it of (j && j.items) || []) {
        if (!it || it.type !== 'stream') continue;
        const m = String(it.url || '').match(/[?&]v=([\w-]{6,})/);
        if (m) out.push({ videoId: m[1], title: it.title || '', author: it.uploaderName || '', durSec: it.duration });
      }
    }
    return out;
  });
  const settled = await Promise.allSettled(jobs);
  return settled.flatMap(r => r.status === 'fulfilled' ? r.value : []);
}
async function embeddable(videoId) {
  // oEmbed answers 401/404 when a video forbids embedding; network issues pass through
  const ctrl = new AbortController(); const tm = setTimeout(() => ctrl.abort(), 3200);
  try {
    const r = await fetch(`https://www.youtube.com/oembed?url=${encodeURIComponent('https://www.youtube.com/watch?v=' + videoId)}&format=json`, { signal: ctrl.signal });
    return r.ok;
  } catch { return true; } finally { clearTimeout(tm); }
}
async function resolveVideoId(track) {
  if (!track) return null;
  if (track.videoId) return { videoId: track.videoId, pageUrl: track.pageUrl || ('https://www.youtube.com/watch?v=' + track.videoId) };
  if (videoCache.has(track.id)) return videoCache.get(track.id);
  const missAt = videoMiss.get(track.id);
  if (missAt && Date.now() - missAt < 25000) return null;
  const base = `${track.artist} ${cleanTitle(track.title)}`;
  let cands = [];
  try { cands = await fetchYtCandidates(`${base} audio`); } catch {}
  if (!cands.length) { try { cands = await fetchYtCandidates(base); } catch {} }
  const seen = new Set(), ranked = [];
  for (const c of cands) {
    if (!c.videoId || seen.has(c.videoId)) continue;
    seen.add(c.videoId);
    ranked.push({ ...c, sc: scoreVid(c.title, c.author, c.durSec, track) });
  }
  ranked.sort((a, b) => b.sc - a.sc);
  for (const c of ranked.slice(0, 3)) {
    if (c.sc < 2.5) break;
    if (await embeddable(c.videoId)) {
      const hit = { videoId: c.videoId, pageUrl: 'https://www.youtube.com/watch?v=' + c.videoId };
      videoCache.set(track.id, hit); videoMiss.delete(track.id);
      return hit;
    }
  }
  videoMiss.set(track.id, Date.now());
  return null;
}

/* ── room sync client ──────────────────────────────────────────── */
const identityHeaders = () => (ME && ME.token) ? { 'X-Room-Token': ME.token } : { 'X-Room-Code': (ME && ME.code) || '' };
const newClientId = () => crypto.randomUUID ? crypto.randomUUID() : 'c' + Date.now() + Math.random().toString(36).slice(2);
async function apiPost(action, payload = {}) {
  if (!ME) return null;
  try {
    const r = await fetch('api/sync.php', {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...identityHeaders() },
      body: JSON.stringify({ clientId: ME.clientId, name: ME.name, action, ...payload }),
    });
    const j = await r.json().catch(() => ({}));
    const quiet = action === 'join' || action === 'passkey_change' || action === 'passkey_reset';
    if (r.status === 403 && action !== 'join') {
      if (j && /room code|session|passkeys/.test(j.error || '')) { showGate(j.error); return j; }
      if (!quiet) toast((j && j.error) || 'not allowed');   // e.g. editing someone else's note
      return j;
    }
    if (r.status >= 400) { if (j && j.error && !quiet) toast(j.error); return j; }
    if (j) processSignals(j);
    if (j && typeof j.seq === 'number' && j.seq >= S.seq) {
      if (!VOICE_ACTIONS.has(action)) S.lastOwnSeq = j.seq;
      applyState(j);
    }
    return j;
  } catch { return null; }
}
async function apiGet() {
  if (!ME || !S.joined) return;
  try {
    const r = await fetch('api/sync.php', { headers: identityHeaders(), cache: 'no-store' });
    if (r.status === 403) { const e = await r.json().catch(() => null); showGate((e && e.error) || 'session expired or wrong room code — log in again'); return; }
    const j = await r.json().catch(() => null);
    if (j) processSignals(j);
    if (j && typeof j.seq === 'number') applyState(j);
  } catch {}
}
function expectedPos(state) {
  let p = state.positionSec || 0;
  if (state.status === 'playing' && state.anchorAt) p += (((state.serverNow || Date.now())) - state.anchorAt) / 1000;
  const dur = (S.current && S.current.durationSec) || 0;
  if (dur > 0) p = Math.min(p, dur);   // a stale anchor must never run past the end of the song
  return Math.max(0, p);
}
function applyState(state) {
  if (!state || typeof state.seq !== 'number') return;
  if (state.seq < S.seq) return;               // ignore out-of-order poll replies
  const prevSeq = S.seq;
  const first = !S._stateSeen;
  S._stateSeen = true;
  S.seq = state.seq;
  S.serverOffset = (state.serverNow || Date.now()) - Date.now();
  S.queue = state.queue || []; S.qIndex = state.qIndex ?? -1;
  S.shuffle = !!state.shuffle; S.repeat = state.repeat ?? 0;
  S.album = state.album || []; S.history = state.history || [];
  S.notes = state.notes || {}; S.users = state.users || {};
  S.roomStatus = state.status || 'stopped';
  const ownAction = state.lastActorId === (ME && ME.clientId) && state.seq === S.lastOwnSeq;
  // playback track
  const st = state.track;
  const prevId = S.current && S.current.id;
  if (st && st.videoId) {
    const changed = !S.current || S.current.id !== st.id || S.current.videoId !== st.videoId;
    S.current = { ...st };
    if (changed) {
      S._staleHold = false;
      S.lyrics = null; S.lyricsFor = null; syncLyrics._last = -1;
      loadCurrentVideo(state);
      if (st.id !== prevId) fetchLyrics(st);
      // notes follow the room unless you deliberately selected another song
      if (!S.selected || S.selected.id === prevId || S.selected.id === st.id) S.selected = { ...st };
    }
    if (state.status !== 'playing') S._staleHold = false;
    if (!ownAction) syncPlayback(state);
  } else if (st && !S.current) {
    S.current = { ...st };
  } else if (!st && S.current) {
    // the room's track was cleared (e.g. current queue item removed) — stop locally too
    S.current = null; S.qIndex = -1; S.lyrics = null; S.lyricsFor = null;
    if (S.selected && S.selected.id === prevId) S.selected = null;
    loadedVideoId = null; ytPlaying = false;
    try { if (ytPlayer && ytReady) ytPlayer.stopVideo(); } catch {}
    try { if ('mediaSession' in navigator) navigator.mediaSession.metadata = null; } catch {}
  }
  renderPresence();
  const uiChanged = first || state.seq !== prevSeq;
  if (uiChanged) {
    renderSidebarAlbum();
    renderQueue(false); refreshRowStates(); updatePlayerUI();
    if (!S.editingNoteId) renderNotes();
    updateMediaSession();
  }
}
function syncPlayback(state) {
  if (S._staleHold) return;   // parked at 0 after a stale anchor; wait for a real action
  if (!ytReady || !ytPlayer || !S.current || !S.current.videoId) return;
  if (loadedVideoId !== S.current.videoId) { loadCurrentVideo(state); return; }
  const exp = expectedPos(state);
  let cur = 0, st = -1;
  try { cur = ytPlayer.getCurrentTime() || 0; st = ytPlayer.getPlayerState(); } catch { return; }
  if (Math.abs(cur - exp) > 2.5) { try { ytPlayer.seekTo(exp, true); } catch {} }
  if (state.status === 'playing' && st !== 1 && st !== 3) { try { ytPlayer.playVideo(); } catch {} }
  if (state.status === 'paused' && st === 1) { try { ytPlayer.pauseVideo(); } catch {} }
}

/* ── youtube embed engine (the only playback path) ─────────────── */
let ytPlayer = null, ytReady = false, ytFailed = false, ytPlaying = false, ytLastPos = 0, ytTickTimer = null;
let loadedVideoId = null;
let _ytResolve; const ytReadyPromise = new Promise(r => _ytResolve = r);
function initYT() {
  if (window.YT && YT.Player) { createYT(); return; }
  window.onYouTubeIframeAPIReady = createYT;
  const s = document.createElement('script');
  s.src = 'https://www.youtube.com/iframe_api'; s.async = true;
  s.onerror = () => { ytFailed = true; if (S.current) showYtFallback(S.current); _ytResolve(false); };
  document.head.appendChild(s);
  setTimeout(() => { if (!ytReady) { ytFailed = true; if (S.current) showYtFallback(S.current); _ytResolve(false); } }, 8000);
}
function createYT() {
  try {
    ytPlayer = new YT.Player('ytPlayerEl', {
      width: '100%', height: '100%',
      playerVars: { autoplay: 0, controls: 0, disablekb: 0, iv_load_policy: 3, modestbranding: 1, playsinline: 1, rel: 0 },
      events: {
        onReady: () => {
          ytReady = true;
          try { ytPlayer.setVolume(+$('#volume').value); } catch {}
          _ytResolve(true);
          if (S.current && S.current.videoId && loadedVideoId !== S.current.videoId) loadCurrentVideo(lastRoomState());
        },
        onStateChange: onYTState,
        onError: onYTError,
      },
    });
  } catch { ytFailed = true; _ytResolve(false); }
}
let _lastRoomState = null;
const lastRoomState = () => _lastRoomState;
function onYTState(e) {
  const st = e.data;
  if (st === 1) { hideYtFallback(); const n = $('#embedNotice'); if (n) n.hidden = true; ytPlaying = true; updatePlayerUI(); startYTTick(); updateMediaPosition(); }
  else if (st === 2) { ytPlaying = false; updatePlayerUI(); updateMediaPosition(); }
  else if (st === 3) { hideYtFallback(); startYTTick(); }
  else if (st === 0) {
    ytPlaying = false; updatePlayerUI();
    if (!S.current) return;   // the room's track was cleared — stopping must not auto-advance
    if (S._staleHold) return; // parked at 0 after a stale anchor, not a real finish
    const vid = (ytPlayer.getVideoData() || {}).video_id;
    if (S.current && S.current.videoId && vid && vid !== S.current.videoId) return;
    if (S.repeat === 2) { seekTo(0); apiPost('seek', { positionSec: 0, trackId: S.current?.id }); }
    else autoAdvance();
  }
}
function showYtFallback(track = S.current) {
  const box = $('#ytFallback'); if (!box || !track) return;
  const img = $('#ytFallbackImg'); if (img) img.src = track.cover || PLACEHOLDER;
  box.hidden = false;
  document.body.classList.add('yt-error');
}
function hideYtFallback() {
  const box = $('#ytFallback'); if (box) box.hidden = true;
  document.body.classList.remove('yt-error');
}
function onYTError(e) {
  window.__murphyYtError = e && e.data;   // 150/152 = embed-blocked (often sandbox/IP)
  const t = S.current; if (!t) return;
  const vid = (ytPlayer.getVideoData() || {}).video_id;
  if (t.videoId && vid && vid !== t.videoId) return;   // stale error from a skipped track
  const n = $('#embedNotice');
  if (n) {
    n.hidden = false;
    n.textContent = `Couldn't embed this track here — pick another one for the room.`;
  }
  showYtFallback(t);
  ytPlaying = false; updatePlayerUI();
}
function paintRange(el, pct, buf) {
  if (!el) return;
  const fill = Math.max(0, Math.min(100, +pct || 0));
  el.style.setProperty('--fill', fill + '%');
  if (buf !== undefined) el.style.setProperty('--buf', Math.max(fill, Math.min(100, +buf || 0)) + '%');
}
function startYTTick() {
  if (ytTickTimer) return;
  ytTickTimer = setInterval(() => {
    if (!ytPlayer || !ytReady || !S.current) return;
    let now = 0, d = 0;
    try { now = ytPlayer.getCurrentTime() || 0; d = ytPlayer.getDuration() || 0; } catch { return; }
    ytLastPos = now;
    if (!seeking) {
      const sv = d ? (now / d) * 1000 : 0; $('#seek').value = sv;
      let loaded = 0; try { loaded = (ytPlayer.getVideoLoadedFraction() || 0) * 100; } catch {}
      paintRange($('#seek'), sv / 10, loaded);
    }
    $('#curTime').textContent = fmt(now);
    if (d) $('#durTime').textContent = fmt(d);
    syncLyrics(now);
    if (Math.abs(now - (updateMediaPosition._at ?? -9)) >= 1) { updateMediaPosition._at = now; updateMediaPosition(); }
  }, 250);
}
const isPlayingNow = () => ytPlaying;
const getPos = () => (ytPlayer && ytReady) ? (ytPlayer.getCurrentTime() || 0) : 0;
const getDur = () => (ytPlayer && ytReady) ? (ytPlayer.getDuration() || 0) : (S.current?.durationSec || 0);
function seekTo(sec) { if (ytPlayer && ytReady) { try { ytPlayer.seekTo(sec, true); } catch {} } ytLastPos = sec; }
function loadCurrentVideo(state) {
  const t = S.current;
  if (!t || !t.videoId) { hideYtFallback(); return; }
  _lastRoomState = state || _lastRoomState;
  if (!ytReady || !ytPlayer) { if (ytFailed) showYtFallback(t); return; }
  hideYtFallback();
  if (loadedVideoId === t.videoId) { if (state) syncPlayback(state); return; }
  loadedVideoId = t.videoId;
  const notice = $('#embedNotice'); if (notice) notice.hidden = true;
  let startAt = state ? expectedPos(state) : 0;
  const dur = t.durationSec || 0;
  // Reopened long after everyone left: the room anchor has run past the end of the song.
  // Seeking there makes YouTube end instantly and the room auto-advance (play/reset/play).
  // Park on the track at 0 instead, until you press play.
  const staleAnchor = !!(state && state.status === 'playing' && dur > 0 && startAt >= dur - 2);
  if (staleAnchor) { S._staleHold = true; startAt = 0; }
  try {
    if (staleAnchor || (state && state.status !== 'playing')) ytPlayer.cueVideoById(t.videoId, startAt);
    else ytPlayer.loadVideoById(t.videoId, startAt);
  } catch {}
  if (staleAnchor) { ytPlaying = false; }
  if (t.durationSec) { $('#durTime').textContent = fmt(t.durationSec); }
  updatePlayerUI();
}

/* ── shared actions (optimistic locally, then POST) ────────────── */
let playSeq = 0;   // a newer play request wins over one whose radio/video lookup is still running
async function playResolvedTrack(track, queue, qIndex, expectedKey, opts = {}) {
  const ticket = ++playSeq;
  const radioTask = opts.radio ? buildRadioQueue(track).catch(() => null) : null;
  if (opts.radio) toast(`tuning radio around ${track.artist}…`);
  const v = await resolveVideoId(track);
  if (ticket !== playSeq) return false;
  if (!v) { toast(`couldn't find "${track.title}" on YouTube — nothing played`); return false; }
  const full = { ...track, videoId: v.videoId, pageUrl: v.pageUrl };
  if (radioTask) {
    const radio = await radioTask;
    if (ticket !== playSeq) return false;
    if (radio && radio.length > 1) {
      queue = radio; qIndex = 0;
      toast(`radio · ${radio.length - 1} similar tracks queued`);
    } else {
      toast('radio unavailable — playing just this track');
    }
  }
  S.current = full; S.qIndex = qIndex;
  S._staleHold = false;
  if (queue) S.queue = queue.map(x => x.id === full.id ? full : x);
  S.roomStatus = 'playing';
  loadedVideoId = null; loadCurrentVideo(null);
  setSelected(full);
  fetchLyrics(full);   // the local starter needs lyrics too, not just clients hearing it remotely
  updatePlayerUI(); refreshRowStates(); renderQueue(false);
  const payload = { track: full, qIndex };
  if (queue) payload.queue = S.queue;
  if (expectedKey) payload.expectedKey = expectedKey;
  apiPost('play', payload);
  return true;
}
function playFromList(listId, idx, opts = {}) {
  const list = S.lists[listId] || [];
  if (!list[idx]) return;
  const track = list[idx];
  // single-song starts from search/charts/artist pages become a radio;
  // explicit album/list playback keeps its own order
  playResolvedTrack(track, opts.radio ? [track] : list, opts.radio ? 0 : idx, null, opts);
}
async function advance(dir, auto = false) {
  if (!S.queue.length) { if (!auto) toast('queue is empty — add songs from a track menu'); return; }
  const curIdx = S.qIndex;
  let target = -1;
  if (dir > 0) {
    if (S.shuffle) { do { target = Math.floor(Math.random() * S.queue.length); } while (S.queue.length > 1 && target === curIdx); }
    else if (curIdx + 1 < S.queue.length) target = curIdx + 1;
    else if (S.repeat === 1) target = 0;
  } else {
    if (getPos() > 3) { seekTo(0); apiPost('seek', { positionSec: 0, trackId: S.current?.id }); return; }
    target = curIdx - 1 >= 0 ? curIdx - 1 : (S.repeat === 1 ? S.queue.length - 1 : -1);
  }
  if (target < 0 || !S.queue[target]) {
    if (auto) { ytPlayer && ytPlayer.pauseVideo(); apiPost('pause', { positionSec: getDur(), trackId: S.current?.id }); }
    else toast(dir > 0 ? 'end of the shared queue' : 'start of the shared queue');
    return;
  }
  playResolvedTrack(S.queue[target], null, target, S.current ? S.current.id : null);
}
function autoAdvance() { advance(1, true); }
function togglePlay() {
  if (!S.current) { toast('nothing in the room yet — play any song'); return; }
  S._staleHold = false;   // a real press always wins over the parked stale anchor
  if (ytFailed) { toast('YouTube player blocked in this browser/network'); return; }
  if (!ytReady) { toast('player still loading…'); return; }
  if (ytPlaying) { ytPlayer.pauseVideo(); apiPost('pause', { positionSec: getPos(), trackId: S.current?.id }); }
  else { ytPlayer.playVideo(); apiPost('resume', { positionSec: getPos(), trackId: S.current?.id }); }
}
function toggleShuffle() {
  S.shuffle = !S.shuffle; updatePlayerUI();
  apiPost('shuffle', { value: S.shuffle });
  toast(`shuffle ${S.shuffle ? 'on' : 'off'} (shared)`);
}
function cycleRepeat() {
  S.repeat = (S.repeat + 1) % 3; updatePlayerUI();
  apiPost('repeat', { value: S.repeat });
  toast(`repeat: ${['off', 'all', 'one'][S.repeat]} (shared)`);
}
function toggleAlbum(track) {
  if (!track) return;
  if (inAlbum(track)) apiPost('album_remove', { trackId: track.id });
  else apiPost('album_add', { track });
}
function setSelected(track) {
  if ((S.selected && S.selected.id) !== (track && track.id)) S.editingNoteId = null;
  S.selected = track;
  renderNotes(); refreshRowStates();
}

/* ── lyrics (LRCLIB) ───────────────────────────────────────────── */
function parseLRC(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/\[(\d+):(\d+(?:\.\d+)?)\]\s*(.*)/);
    if (m) out.push({ t: (+m[1]) * 60 + (+m[2]), text: m[3].trim() });
  }
  return out;
}
function renderLyrics(data, plain) {
  const box = $('#lyricsBox'); if (!box) return;
  syncLyrics._last = -1;
  if (!data?.length) {
    S.lyrics = null; S.lyricsPlain = false;
    box.innerHTML = `<p class="dim">No lyrics found for this track.</p>`;
    return;
  }
  S.lyrics = data; S.lyricsPlain = plain;
  box.innerHTML = data.map((l, i) => `<p data-ly="${i}" data-t="${plain ? -1 : l.t}">${esc(l.text || '♪')}</p>`).join('');
}
// pick the LRCLIB entry that belongs to the version actually playing:
// synced first, then the closest duration (a live/remix version has different lyrics timing)
function bestLyricMatch(items, t) {
  const withLyr = (items || []).filter(x => x && (x.syncedLyrics || x.plainLyrics));
  if (!withLyr.length) return null;
  const synced = withLyr.filter(x => x.syncedLyrics);
  const pool = synced.length ? synced : withLyr;
  const dur = t && t.durationSec;
  if (dur) pool.sort((a, b) => Math.abs((a.duration || 1e9) - dur) - Math.abs((b.duration || 1e9) - dur));
  return pool[0];
}
const lyricTitle = title => cleanTitle(title)
  .replace(/\s*[\[(].*?[\])]\s*/g, ' ')
  .replace(/\s*-\s*(live|remix|acoustic|version|edit|single|radio).*$/i, '')
  .trim();
let lyricsReq = 0;
async function fetchLyrics(t) {
  if (!t || S.lyricsFor === t.id) return;
  S.lyricsFor = t.id;
  const ticket = ++lyricsReq;
  const fresh = () => ticket === lyricsReq && S.current && S.current.id === t.id;
  const box = $('#lyricsBox');
  if (box) box.innerHTML = `<p class="dim">Fetching lyrics…</p>`;
  const title = lyricTitle(t.title), artist = cleanArtist(t.artist);
  const tries = [
    `https://lrclib.net/api/get?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}&album_name=${encodeURIComponent(t.album || '')}&duration=${t.durationSec || ''}`,
    `https://lrclib.net/api/search?track_name=${encodeURIComponent(title)}&artist_name=${encodeURIComponent(artist)}`,
  ];
  for (const url of tries) {
    try {
      const j = await fetchJSON(url, 8000);
      if (!fresh()) return;               // a newer track took over while this was loading
      const pick = bestLyricMatch(Array.isArray(j) ? j : [j], t);
      if (!pick) continue;
      if (pick.syncedLyrics) { const parsed = parseLRC(pick.syncedLyrics); if (parsed.length) { renderLyrics(parsed, false); return; } }
      if (pick.plainLyrics) { renderLyrics(pick.plainLyrics.split('\n').map(text => ({ t: -1, text })), true); return; }
    } catch {}
  }
  if (fresh()) { S.lyricsFor = null; renderLyrics(null); }   // let a later open retry
}
function syncLyrics(nowSec) {
  if (!S.lyrics || S.lyricsPlain) return;
  const tab = $('#tabLyricsBtn');
  if (tab && !tab.classList.contains('active')) return;
  const now = nowSec ?? getPos();
  let active = -1;
  for (let i = 0; i < S.lyrics.length; i++) { if (S.lyrics[i].t <= now) active = i; else break; }
  const box = $('#lyricsBox'); if (!box) return;
  box.querySelectorAll('p[data-ly]').forEach((el, i) => {
    el.classList.toggle('on', i === active);
    el.classList.toggle('past', i < active);
  });
  const el = box.querySelector(`p[data-ly="${active}"]`);
  if (el && syncLyrics._last !== active) {
    syncLyrics._last = active;
    box.scrollTo({ top: el.offsetTop - box.clientHeight / 2 + 30, behavior: 'smooth' });
  }
}

/* ── rendering: shared bits ────────────────────────────────────── */
function trackTableHTML(tracks, listId) {
  S.lists[listId] = tracks;
  if (!tracks.length) return `<div class="empty-box"><p class="acc">Nothing here yet</p><p class="tiny">Add songs from home or search.</p></div>`;
  const rows = tracks.map((t, i) => {
    const ref = `${listId}:${i}`;
    const cur = S.current && S.current.id === t.id;
    const sel = S.selected && S.selected.id === t.id;
    return `<div class="trow ${cur ? 'current' : ''} ${sel ? 'selected' : ''}" data-row="${ref}" data-tid="${esc(t.id)}" role="button" tabindex="0" title="Play for both of you">
      <span class="t-idx" data-idx="${String(i + 1).padStart(2, '0')}">${cur ? '<span class="eq"><i></i><i></i><i></i></span>' : String(i + 1).padStart(2, '0')}</span>
      <span class="t-main"><img src="${esc(t.cover || PLACEHOLDER)}" alt="" loading="lazy" onerror="this.src='${PLACEHOLDER}'">
        <span class="t-text"><span class="t-title">${esc(t.title)}</span>
        <span class="t-sub"><span class="t-artist" data-artist="${ref}" title="Open artist">${esc(t.artist)}</span>${t.album ? `<span class="t-dot">·</span><span class="t-album">${esc(t.album)}</span>` : ''}</span></span></span>
      <span class="t-dur">${t.durationSec ? fmt(t.durationSec) : '—'}</span>
      <button class="t-more" data-more="${ref}" aria-label="More options" title="More options"><svg class="ic"><use href="#i-more"/></svg></button></div>`;
  }).join('');
  return `<div class="track-table">${rows}</div>`;
}
let trackMenuRef = null;
function openTrackMenu(ref) {
  const t = trackByRef(ref); if (!t) return;
  trackMenuRef = ref;
  const cover = $('#tmCover'); if (cover) cover.src = t.cover || PLACEHOLDER;
  $('#tmTitle').textContent = t.title;
  $('#tmArtist').textContent = t.artist;
  const saved = inAlbum(t);
  $('#tmAlbum').classList.toggle('in-album', saved);
  $('#tmAlbumLabel').textContent = saved ? 'Remove from album' : 'Save to album';
  const nc = (S.notes[noteKey(t)] || []).length;
  $('#tmNotesLabel').textContent = nc ? `Notes (${nc})` : 'Notes';
  $('#trackMenu').hidden = false;
}
function closeTrackMenu() {
  const menu = $('#trackMenu'); if (menu) menu.hidden = true;
  trackMenuRef = null;
}
function refreshRowStates() {
  $$('[data-tid]').forEach(r => {
    r.classList.toggle('current', !!S.current && r.dataset.tid === S.current.id);
    r.classList.toggle('selected', !!S.selected && r.dataset.tid === S.selected.id);
    const idxEl = r.querySelector('.t-idx');
    if (idxEl) {
      const isCur = S.current && r.dataset.tid === S.current.id;
      if (isCur) idxEl.innerHTML = '<span class="eq"><i></i><i></i><i></i></span>';
      else if (idxEl.querySelector('.eq')) idxEl.textContent = idxEl.dataset.idx || '';
    }
  });
  $$('[data-album]').forEach(b => { const t = trackByRef(b.dataset.album); if (t) b.classList.toggle('in-album', inAlbum(t)); });
  $$('[data-notes]').forEach(b => {
    const t = trackByRef(b.dataset.notes); if (!t) return;
    const nc = (S.notes[noteKey(t)] || []).length;
    const sp = b.querySelector('.note-n');
    if (sp) { sp.textContent = nc; sp.hidden = !nc; }
  });
  const ab = $('#pcAlbumBtn');
  if (ab) {
    const isIn = !!S.current && inAlbum(S.current);
    ab.classList.toggle('in-album', isIn);
    if (S.current) $('#pcAlbumLabel').textContent = isIn ? 'saved' : 'album';
  }
}
function setWindowTitle(path) { $('#windowTitle').textContent = path; }
function showView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  $$('.nav-item[data-nav]').forEach(b => b.classList.toggle('active', b.dataset.nav === name));
  try { updatePlayerUI(); } catch {}
}
function openQueue(open = true) {
  if (open && isMobile()) closePcTabs();   // one panel at a time on phones
  if (open) document.body.classList.remove('nav-open');
  $('#queueDrawer').classList.toggle('open', open);
  if (open) $('#scrim').classList.add('show');
  else if (!(isMobile() && $('#playerCol').classList.contains('tab-open'))) $('#scrim').classList.remove('show');
  if (open) renderQueue(true);
}
function pageLabel(desc) {
  if (!desc) return 'Home';
  if (desc.page === 'search') return desc.query ? `Search · ${desc.query}` : 'Search';
  if (desc.page === 'album') return 'Album';
  if (desc.page === 'history') return 'History';
  if (desc.page === 'detail' && desc.kind === 'artist') return desc.artist?.name || 'Artist';
  if (desc.page === 'detail' && desc.kind === 'album') return desc.album?.title || 'Album';
  return 'Home';
}
function goTo(desc, opts = {}) {
  setPlayerFull(false);   // browsing leaves the full-screen player
  S.view = desc;
  setWindowTitle(pageLabel(desc));
  if (desc.page === 'home') { if (desc.genre !== undefined) S.genre = desc.genre || ''; showView('home'); if (desc.genre !== undefined) applyGenre(desc.genre, true); }
  else if (desc.page === 'search') { showView('search'); S.lastQuery = desc.query || ''; S.searchTab = desc.tab || 'songs'; renderSearchFromState(); }
  else if (desc.page === 'album') { showView('detail'); renderSharedAlbum(); }
  else if (desc.page === 'history') { showView('detail'); renderHistory(); }
  else if (desc.page === 'detail' && desc.kind === 'artist') { showView('detail'); openArtist(desc.artist, { remote: true }); }
  else if (desc.page === 'detail' && desc.kind === 'album') { showView('detail'); openAlbum(desc.album, { remote: true }); }
  if (!opts.keepScroll) {
    $('#main').scrollTop = 0;
    window.scrollTo(0, 0);
  }
}

/* ── player UI ─────────────────────────────────────────────────── */
function updatePlayerUI() {
  const t = S.current;
  const playing = isPlayingNow();
  const hasTrack = !!t;
  if (document.body.classList.contains('has-track') !== hasTrack) {
    document.body.classList.toggle('has-track', hasTrack);
    setTimeout(() => { try { ytPlayer?.setSize?.('100%', '100%'); } catch {} }, 60);
  }
  // album art colours the ambient wash and the player column; on the home
  // screen with nothing playing, the top chart cover sets the mood instead.
  const onHome = !!$('#view-home')?.classList.contains('active');
  let artSrc = hasTrack && t.cover ? t.cover : '';
  if (!artSrc && onHome && S._homeArt) artSrc = S._homeArt;
  if (S._artSrc !== artSrc) {
    S._artSrc = artSrc;
    document.documentElement.style.setProperty('--art', artSrc ? `url("${String(artSrc).replace(/"/g, '%22')}")` : 'none');
  }
  document.body.classList.toggle('ambient-idle', !hasTrack && !!artSrc && onHome);
  document.body.classList.toggle('playing', playing);
  $$('[data-act="play"]').forEach(b => b.querySelector('use')?.setAttribute('href', `#i-${playing ? 'pause' : 'play'}`));
  $$('[data-act="shuffle"]').forEach(b => b.classList.toggle('on', S.shuffle));
  $$('[data-act="repeat"]').forEach(b => {
    b.classList.toggle('on', S.repeat > 0);
    const badge = b.querySelector('.rep-badge'); if (badge) badge.hidden = S.repeat !== 2;
  });
  if (!t) {
    $('#pcTitle').textContent = 'Nothing playing';
    $('#pcArtist').textContent = 'Pick a song to start the room.';
    $('#pcAlbum').textContent = '';
    $('#pcAlbumLabel').textContent = 'album';
    const ab = $('#pcAlbumBtn'); if (ab) ab.classList.remove('in-album');
    const sk = $('#seek'); if (sk) { sk.value = 0; paintRange(sk, 0, 0); }
    hideYtFallback();
    return;
  }
  $('#pcTitle').textContent = t.title;
  $('#pcArtist').textContent = t.artist;
  $('#pcAlbum').textContent = t.album || '';
  $('#pcAlbumLabel').textContent = inAlbum(t) ? 'saved' : 'album';
  $('#queueCount').textContent = S.queue.length;
}
function updateMediaSession() {
  if (!('mediaSession' in navigator) || !S.current) return;
  const t = S.current;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || 'Murphy room', artwork: [{ src: t.cover || PLACEHOLDER, sizes: '512x512', type: 'image/jpeg' }] });
    navigator.mediaSession.setActionHandler('play', () => togglePlay());
    navigator.mediaSession.setActionHandler('pause', () => togglePlay());
    navigator.mediaSession.setActionHandler('previoustrack', () => advance(-1));
    navigator.mediaSession.setActionHandler('nexttrack', () => advance(1));
    navigator.mediaSession.setActionHandler('stop', () => togglePlay());
    navigator.mediaSession.setActionHandler('seekbackward', () => { const v = Math.max(0, getPos() - 10); seekTo(v); apiPost('seek', { positionSec: v, trackId: S.current?.id }); });
    navigator.mediaSession.setActionHandler('seekforward', () => { const v = getPos() + 10; seekTo(v); apiPost('seek', { positionSec: v, trackId: S.current?.id }); });
    navigator.mediaSession.setActionHandler('seekto', d => { if (d && d.seekTime != null) { seekTo(d.seekTime); apiPost('seek', { positionSec: d.seekTime, trackId: S.current?.id }); } });
  } catch {}
}
// keep the OS lock-screen / notification controls in step with the room player
function updateMediaPosition() {
  if (!('mediaSession' in navigator) || !S.current) return;
  try { navigator.mediaSession.playbackState = ytPlaying ? 'playing' : 'paused'; } catch {}
  try {
    if (!navigator.mediaSession.setPositionState) return;
    const dur = getDur() || S.current.durationSec || 0;
    if (!dur) return;
    navigator.mediaSession.setPositionState({ duration: dur, position: Math.min(Math.max(0, getPos()), dur), playbackRate: 1 });
  } catch {}
}

/* ── presence / sidebar counts ─────────────────────────────────── */
function renderPresence() {
  if (!ME) return;
  const others = otherUsers();
  const count = others.length + 1;
  const badge = $('#onlineBadge');
  if (badge) {
    const n = $('#onlineCount'); if (n) n.textContent = count;
    badge.title = others.length ? `You and ${others.map(p => p.name).join(', ')} in the room` : 'You are alone in the room';
  }
  document.body.classList.toggle('has-partner', others.length > 0);
  updateMicUI();
}
function renderSidebarAlbum() {
  const el = $('#albumCount'); if (el) el.textContent = S.album.length;
}

/* ── voice: mic on/off so you can hear each other (WebRTC, direct) ─
   Audio flows peer-to-peer between your two devices; only the call setup
   (hello/offer/answer/ICE) is relayed through the room state, so it works
   on the same PHP short-polling backend. */
const VOICE_ACTIONS = new Set(['heartbeat', 'join', 'mic', 'rtc_signal', 'rtc_ack']);
const RTC = { pc: null, local: null, audio: null, on: false, gen: 0, kickedFor: null, seen: new Set(), pendingIce: [] };
let iceBuf = [], iceTimer = null, lastPeerMic = false;
const rtcSupported = () => !!(navigator.mediaDevices && navigator.mediaDevices.getUserMedia && window.RTCPeerConnection);
function peerClientId() { return Object.keys(S.users || {}).find(id => ME && id !== ME.clientId) || null; }
const iAmOfferer = () => { const p = peerClientId(); return !!(ME && p && ME.clientId < p); };
function rtcSend(msg) {
  const to = peerClientId();
  if (!to || !S.joined) return false;
  apiPost('rtc_signal', { to, payload: JSON.stringify(msg) });
  return true;
}
function flushIce() {
  if (!iceBuf.length) return;
  rtcSend({ type: 'ice', candidates: iceBuf.splice(0) });
}
function rtcAudio() {
  if (!RTC.audio) {
    const a = document.createElement('audio');
    a.autoplay = true; a.playsInline = true; a.setAttribute('playsinline', '');
    document.body.appendChild(a);
    RTC.audio = a;
  }
  return RTC.audio;
}
function rtcCloseConn() {
  if (RTC.pc) { try { RTC.pc.close(); } catch {} RTC.pc = null; }
  RTC.pendingIce = [];
  iceBuf = []; clearTimeout(iceTimer);
  if (RTC.audio) { try { RTC.audio.pause(); } catch {} RTC.audio.srcObject = null; }
}
function rtcNewConn() {
  rtcCloseConn();
  if (!RTC.on) return null;
  const pc = new RTCPeerConnection({ iceServers: [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun1.l.google.com:19302'] }] });
  RTC.pc = pc;
  if (RTC.local) RTC.local.getTracks().forEach(t => pc.addTrack(t, RTC.local));
  pc.onicecandidate = e => {
    if (!e.candidate) { if (iceBuf.length) flushIce(); return; }
    iceBuf.push(e.candidate.toJSON ? e.candidate.toJSON() : { candidate: e.candidate.candidate, sdpMid: e.candidate.sdpMid, sdpMLineIndex: e.candidate.sdpMLineIndex });
    clearTimeout(iceTimer);
    iceTimer = setTimeout(flushIce, 600);
  };
  pc.ontrack = e => {
    const a = rtcAudio();
    a.srcObject = e.streams[0] || new MediaStream([e.track]);
    a.play().catch(() => {
      toast('tap anywhere to hear your partner');
      document.addEventListener('pointerdown', () => a.play().catch(() => {}), { once: true });
    });
  };
  pc.onconnectionstatechange = () => {
    if (pc !== RTC.pc) return;
    if (pc.connectionState === 'connected') toast('voice connected');
    else if (pc.connectionState === 'failed') toast('voice failed to connect — this network may block direct P2P');
  };
  return pc;
}
async function rtcOffer() {
  if (!RTC.on || !iAmOfferer()) return;
  const pc = RTC.pc || rtcNewConn();
  if (!pc) return;
  try {
    const offer = await pc.createOffer();
    await pc.setLocalDescription(offer);
    rtcSend({ type: 'offer', gen: RTC.gen, sdp: pc.localDescription.sdp });
  } catch { tlog('<span class="tl-err">voice: could not start the call</span>'); }
}
async function rtcOnHello() {
  if (!RTC.on) return;
  rtcNewConn();
  if (iAmOfferer()) rtcOffer();   // the other side just waits for the offer
}
function rtcKick() {
  if (!RTC.on) return;
  const p = peerClientId();
  if (!p) { RTC.kickedFor = null; return; }
  if (RTC.kickedFor === p) return;
  RTC.kickedFor = p;
  rtcNewConn();
  RTC.gen++;
  rtcSend({ type: 'hello', gen: RTC.gen });
  if (iAmOfferer()) rtcOffer();
}
async function addQueuedIce() {
  if (!RTC.pc || !RTC.pc.remoteDescription) return;
  while (RTC.pendingIce.length) {
    try { await RTC.pc.addIceCandidate(RTC.pendingIce.shift()); } catch { RTC.pendingIce.shift(); }
  }
}
async function handleSignal(msg) {
  if (!msg || typeof msg !== 'object') return;
  if (msg.type === 'bye') { rtcCloseConn(); return; }
  if (!RTC.on) return;                     // not talking right now → ignore setup
  if (msg.type === 'hello') { rtcOnHello(); return; }
  if (msg.type === 'offer') {
    const pc = rtcNewConn();
    if (!pc) return;
    try {
      await pc.setRemoteDescription({ type: 'offer', sdp: msg.sdp });
      if (RTC.pc !== pc) return;          // a newer handshake replaced this one
      await addQueuedIce();
      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);
      rtcSend({ type: 'answer', sdp: pc.localDescription.sdp });
    } catch {}
  } else if (msg.type === 'answer') {
    const pc = RTC.pc;
    if (!pc || pc.signalingState !== 'have-local-offer') return;
    try { await pc.setRemoteDescription({ type: 'answer', sdp: msg.sdp }); if (RTC.pc === pc) await addQueuedIce(); } catch {}
  } else if (msg.type === 'ice') {
    for (const c of (msg.candidates || [])) {
      const cand = new RTCIceCandidate(c);
      if (RTC.pc && RTC.pc.remoteDescription) RTC.pc.addIceCandidate(cand).catch(() => {});
      else RTC.pendingIce.push(cand);
    }
  }
}
function processSignals(state) {
  if (!ME || !state || !state.signals) return;
  const inbox = state.signals[ME.clientId];
  if (!Array.isArray(inbox) || !inbox.length) return;
  const ids = [];
  for (const m of inbox) {
    if (!m || !m.id) continue;
    ids.push(m.id);
    if (RTC.seen.has(m.id)) continue;
    RTC.seen.add(m.id);
    try { handleSignal(JSON.parse(m.payload)); } catch {}
  }
  if (RTC.seen.size > 500) RTC.seen = new Set([...RTC.seen].slice(-250));
  if (ids.length) setTimeout(() => apiPost('rtc_ack', { ids }), 30);
}
async function micStart() {
  if (!S.joined) { toast('join the room first'); return false; }
  if (!rtcSupported()) { toast('voice needs a modern browser (WebRTC)'); return false; }
  if (!window.isSecureContext) { toast('the mic needs HTTPS (or localhost)'); return false; }
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
  } catch (e) {
    const hard = e && ['NotAllowedError', 'NotFoundError', 'NotReadableError', 'SecurityError'].includes(e.name);
    if (!hard) {
      // some browsers/devices reject the tuned constraints even though plain audio works
      try { stream = await navigator.mediaDevices.getUserMedia({ audio: true }); }
      catch (e2) { e = e2; }
    }
    if (!stream) {
      toast(e && e.name === 'NotAllowedError' ? 'mic permission denied'
        : e && e.name === 'NotFoundError' ? 'no microphone found on this device'
        : e && e.name === 'NotReadableError' ? 'the mic is busy in another app'
        : e && e.name === 'SecurityError' ? 'the browser blocked the mic here'
        : 'could not open the mic');
      return false;
    }
  }
  RTC.local = stream;
  RTC.on = true;
  RTC.kickedFor = null;
  apiPost('mic', { on: true });
  updateMicUI();
  toast(peerClientId() ? 'mic on — say hi' : 'mic on — waiting for your partner');
  tlog(`<span class="tl-acc">mic on</span> <span class="tl-dim">voice is direct between the two of you · headphones avoid echo</span>`);
  return true;
}
function micStop(silent = false) {
  if (RTC.on) rtcSend({ type: 'bye' });
  RTC.on = false;
  RTC.kickedFor = null;
  rtcCloseConn();
  if (RTC.local) { RTC.local.getTracks().forEach(t => t.stop()); RTC.local = null; }
  apiPost('mic', { on: false });
  updateMicUI();
  if (!silent) toast('mic off');
}
function toggleMic() { return RTC.on ? micStop() : micStart(); }
function updateMicUI() {
  const btn = $('#pcMicBtn');
  if (btn) {
    btn.classList.toggle('on', RTC.on);
    btn.setAttribute('aria-pressed', String(RTC.on));
    const label = btn.querySelector('span');
    if (label) label.textContent = RTC.on ? 'live' : 'mic';
    btn.title = RTC.on ? 'Your mic is on — click to mute' : 'Talk to each other: turn your mic on';
  }
  const p = partnerUser();
  const peerOn = !!(p && p.mic);
  const dot = $('#micPeerDot');
  if (dot) dot.hidden = !peerOn;
  if (peerOn && !lastPeerMic) tlog(`<span class="tl-acc">${esc(p.name)}</span> turned their mic on`);
  lastPeerMic = peerOn;
  clearTimeout(updateMicUI._kick);
  updateMicUI._kick = setTimeout(rtcKick, 50);   // never re-enter the sync loop from inside applyState
}
window.addEventListener('pagehide', () => {
  if (!RTC.on || !ME || !navigator.sendBeacon) return;
  const to = peerClientId();
  try {
    const auth = ME.token ? { token: ME.token } : { code: ME.code };
    const send = body => navigator.sendBeacon('api/sync.php', new Blob([JSON.stringify({ ...auth, clientId: ME.clientId, name: ME.name, ...body })], { type: 'application/json' }));
    if (to) send({ action: 'rtc_signal', to, payload: JSON.stringify({ type: 'bye' }) });
    send({ action: 'mic', on: false });
  } catch {}
});

/* ── queue rendering ───────────────────────────────────────────── */
function queueRowHTML(t, i) {
  return `<div class="qrow ${i === S.qIndex ? 'current' : ''}" data-qrow="${i}">
    <img src="${esc(t.cover || PLACEHOLDER)}" alt="" loading="lazy" decoding="async" onerror="this.src='${PLACEHOLDER}'">
    <span class="q-meta"><strong>${esc(t.title)}</strong><small>${esc(t.artist)}${t.album ? ' · ' + esc(t.album) : ''}</small></span>
    ${i === S.qIndex ? '<span class="eq"><i></i><i></i><i></i></span>' : ''}
    <button class="q-del" data-qdel="${i}" title="Remove from shared queue"><svg class="ic"><use href="#i-x"/></svg></button></div>`;
}
function renderQueue(scroll = true) {
  const html = S.queue.length
    ? S.queue.map(queueRowHTML).join('')
    : `<div class="empty-box"><p class="acc">Queue is empty</p><p class="tiny">Open a track menu and add a song.</p></div>`;
  $('#queueList').innerHTML = html;
  $('#queueCount').textContent = S.queue.length;
  const qd = $('#queueDrawerCount'); if (qd) qd.textContent = S.queue.length;
  if (scroll) $('#queueList').querySelector('.qrow.current')?.scrollIntoView({ block: 'center' });
}

/* ── notes panel ───────────────────────────────────────────────── */
function fmtDate(ts) {
  const d = new Date(ts * 1000);
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' }) + ' ' + d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
}
function renderNotes() {
  const list = $('#notesList'); if (!list) return;
  const t = S.selected || S.current;
  const label = $('#notesTrackLabel');
  const badge = $('#notesBadge');
  const all = t ? (S.notes[noteKey(t)] || []) : [];
  if (badge) { badge.hidden = !all.length; badge.textContent = all.length; }
  if (!t) {
    label.textContent = 'Play a song to leave a note.';
    list.innerHTML = '<p class="dim tiny">notes attach to songs, signed by their author.</p>';
    return;
  }
  label.textContent = `♪ ${t.title} — ${t.artist}`;
  if (!all.length) {
    list.innerHTML = '<p class="dim tiny">No notes yet. Leave the first one below.</p>';
    return;
  }
  list.innerHTML = all.map(n => {
    const mine = isMine(n);
    const body = S.editingNoteId === n.id
      ? `<form class="note-edit-form" data-noteeditform="${n.id}"><input value="${esc(n.text)}" maxlength="500" data-noteinput><button type="submit" class="btn btn-sm btn-acc">save</button><button type="button" class="btn btn-sm btn-ghost" data-notecancel>×</button></form>`
      : `<p class="note-text">${esc(n.text)}</p>`;
    return `<div class="note-item">
      <div class="note-head"><span class="avatar">${esc((n.authorName || '?').trim().charAt(0).toUpperCase() || '?')}</span>
        <b>${esc(n.authorName)}</b><span>${fmtDate(n.createdAt)}</span>
        ${mine && S.editingNoteId !== n.id ? `<span class="note-actions"><button class="note-act" data-noteedit="${n.id}" title="Edit your note"><svg class="ic" style="width:14px;height:14px"><use href="#i-edit"/></svg></button><button class="note-act danger" data-notedel="${n.id}" title="Delete your note"><svg class="ic" style="width:14px;height:14px"><use href="#i-trash"/></svg></button></span>` : ''}
      </div>${body}</div>`;
  }).join('');
}
function updateSheetTop() {
  const pc = $('#playerCol');
  if (!pc || !isMobile()) return;
  const bottom = Math.round(pc.getBoundingClientRect().bottom);
  const navBottom = Math.round(document.querySelector('.titlebar')?.getBoundingClientRect().bottom || 54);
  const bodyRoom = innerHeight - bottom - 44; // space left for the panel body
  // very short screens (landscape phones): use the whole area under the navbar instead
  const top = Math.max(navBottom, bodyRoom < 160 ? navBottom : bottom) + 'px';
  if (pc.style.getPropertyValue('--sheet-top') !== top) pc.style.setProperty('--sheet-top', top);
}
const PLAYER_FULL_KEY = 'murphy_player_full';
function setPlayerFull(on, persist = true) {
  on = !!on;
  document.body.classList.toggle('player-full', on);
  document.body.classList.toggle('player-mini', !on);
  const b = $('#pcFullBtn');
  if (b) {
    b.setAttribute('aria-pressed', String(on));
    b.setAttribute('aria-label', on ? 'Minimize player' : 'Full-screen player');
    b.title = on ? 'Minimize player' : 'Full-screen player';
  }
  if (persist) save(PLAYER_FULL_KEY, on);
  updateSheetTop();
}
function togglePlayerFull() { setPlayerFull(!document.body.classList.contains('player-full')); }
function openPcTab(which) {
  openQueue(false);                 // one panel at a time; also guarantees no leftover dim layer
  $('#scrim').classList.remove('show');
  updateSheetTop();
  $('#playerCol')?.classList.add('tab-open');   // mobile: expanding reveals the bottom sheet
  switchPcTab(which);
  const st = $('#sheetTitle'); if (st) st.textContent = which === 'lyrics' ? 'Lyrics' : 'Notes';
}
function closePcTabs() {
  $('#playerCol')?.classList.remove('tab-open');
  $('#lyricsBox').hidden = true;
  $('#notesBox').hidden = true;
  $('#tabLyricsBtn').classList.remove('active');
  $('#tabNotesBtn').classList.remove('active');
  if (!$('#queueDrawer').classList.contains('open')) $('#scrim').classList.remove('show');
}
function switchPcTab(which) {
  const lyr = which === 'lyrics';
  $('#tabLyricsBtn').classList.toggle('active', lyr);
  $('#tabNotesBtn').classList.toggle('active', !lyr);
  $('#lyricsBox').hidden = !lyr;
  $('#notesBox').hidden = lyr;
  if (!lyr) renderNotes();
  else if (S.current) fetchLyrics(S.current);
}

/* ── home ──────────────────────────────────────────────────────── */
function trendLimit() { return isMobile() ? 10 : 18; }
async function loadHome() {
  const { tracks, src } = await loadTrending('');
  S.trending = tracks;
  const meta = $('#trendingMeta');
  if (meta) meta.textContent = `${src} · top ${Math.min(tracks.length, trendLimit())}`;
  renderTrending(tracks, '');
  renderHomeAlbums(); renderHomeArtists();
}
function renderTrending(tracks) {
  $('#trendingList').innerHTML = trackTableHTML(tracks.slice(0, trendLimit()), 'trending');
  const hero = tracks.find(t => t.cover && !PLACEHOLDER_RE.test(t.cover));
  S._homeArt = hero ? hero.cover : '';
  updatePlayerUI();
  refreshRowStates();
}
async function applyGenre(genre, remote = false) {
  const sel = $('#genreSelect'); if (sel) sel.value = genre;
  const seq = (S._genreSeq = (S._genreSeq || 0) + 1);
  $('#trendingList').innerHTML = '<p class="dim pad">Loading chart…</p>';
  const { tracks, src } = await loadTrending(genre);
  if (seq !== S._genreSeq) return;
  S.trending = tracks;
  const meta = $('#trendingMeta');
  if (meta) meta.textContent = `${src} · top ${Math.min(tracks.length, trendLimit())}`;
  renderTrending(tracks);
}
async function renderHomeAlbums() {
  const box = $('#topAlbums');
  try {
    const albums = await loadAlbumsHome();
    box.innerHTML = albums.map((a, i) => albumCardHTML(a, 'data-albumcard', i)).join('')
      || '<p class="dim pad">No albums found.</p>';
    S._homeAlbums = albums;
  } catch { box.innerHTML = '<p class="dim pad">Albums unavailable right now.</p>'; }
}
async function renderHomeArtists() {
  const box = $('#topArtists');
  try {
    const j = await deezerJSONP('chart/0/artists?limit=14', 6000);
    if (!j || j.error) throw new Error('empty');
    const artists = (j.data || []).map(x => ({ artistId: x.id, dz: true, name: x.name, cover: x.picture_medium || '', genre: '' }));
    if (artists.length) { box.innerHTML = artists.map((a, i) => artistChipHTML(a, i)).join(''); S._homeArtists = artists; return; }
    throw new Error('empty');
  } catch {
    const names = ['Taylor Swift','The Weeknd','Billie Eilish','Eminem','Adele','Daft Punk','Beyoncé','Ed Sheeran','Coldplay','Bruno Mars','Dua Lipa','Kendrick Lamar'];
    box.innerHTML = names.map((n, i) => artistChipHTML({ artistId: null, name: n, cover: '' }, i)).join('');
    S._homeArtists = names.map(n => ({ artistId: null, name: n, cover: '' }));
  }
}
function artistChipHTML(a, i) {
  return `<button class="achip" data-artistcard="${i}">${a.cover ? `<img src="${esc(a.cover)}" alt="" loading="lazy" onerror="this.remove()">` : `<img src="${PLACEHOLDER}" alt="">`}<span>${esc(a.name)}</span></button>`;
}
function albumCardHTML(a, attr, i) {
  return `<button class="ccard" ${attr}="${i}">
    <span class="ccard-art"><img src="${esc(a.cover)}" alt="" loading="lazy" onerror="this.src='${PLACEHOLDER}'"><span class="ccard-play" aria-hidden="true"><svg class="ic"><use href="#i-play"/></svg></span></span>
    <h4>${esc(a.title)}</h4><p>${esc(a.artist)}${a.trackCount ? ' · ' + a.trackCount + ' tracks' : ''}</p></button>`;
}

/* ── search ────────────────────────────────────────────────────── */
function setSearchHeading(q) {
  $('#searchTitle').innerHTML = q
    ? `Search <span class="search-q">“${esc(q)}”</span>`
    : 'Search';
  const meta = $('#searchMeta'); if (meta && !q) meta.textContent = '';
}
function renderSearchFromState() {
  setSearchHeading(S.lastQuery);
  if (!S.lastQuery) { $('#searchResults').innerHTML = '<p class="dim pad">Search for a song, album or artist above.</p>'; return; }
  renderSearchTab(S.searchTab);
}
async function performSearch(q, opts = {}) {
  q = (q || '').trim(); if (!q) return;
  const desc = { page: 'search', query: q, tab: opts.tab || S.searchTab || 'songs' };
  S.view = desc; showView('search'); S.lastQuery = q; S.searchTab = desc.tab; setWindowTitle(pageLabel(desc));
  setSearchHeading(q);
  if (!opts.keepCache) { S.searchCache = {}; S.searchMeta = {}; }
  await renderSearchTab(desc.tab);
}
async function renderSearchTab(tab) {
  S.searchTab = tab;
  $$('#searchTabs .tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
  const box = $('#searchResults'); const q = S.lastQuery;
  const meta = $('#searchMeta');
  if (!q) return;
  const ticket = (S._searchSeq = (S._searchSeq || 0) + 1);
  const key = tab + ':' + q;
  if (S.searchCache[key]) {
    box.innerHTML = S.searchCache[key];
    if (meta) meta.textContent = S.searchMeta[key] || '';
    refreshRowStates();
    return;
  }
  box.innerHTML = `<p class="dim pad">Searching…</p>`;
  if (meta) meta.textContent = '';
  try {
    let html = '', m = '';
    if (tab === 'songs') {
      const ts = await searchSongs(q, 30);
      m = `${ts.length} song${ts.length === 1 ? '' : 's'}`;
      html = ts.length ? trackTableHTML(ts, 'search') : `<div class="empty-box"><p class="acc">No matches</p><p class="tiny">Try another spelling, or search for an artist.</p></div>`;
    } else if (tab === 'albums') {
      const al = await searchAlbums(q);
      S._searchAlbums = al;
      m = `${al.length} album${al.length === 1 ? '' : 's'}`;
      html = al.length ? `<div class="card-row">${al.map((a, i) => albumCardHTML(a, 'data-searchalbum', i)).join('')}</div>`
        : `<div class="empty-box"><p class="acc">No albums found</p></div>`;
    } else {
      const ar = await searchArtists(q);
      S._searchArtists = ar;
      m = `${ar.length} artist${ar.length === 1 ? '' : 's'}`;
      html = ar.length ? `<div class="artist-chips">${ar.map((a, i) => artistChipHTML(a, 's' + i)).join('')}</div>`
        : `<div class="empty-box"><p class="acc">No artists found</p></div>`;
    }
    if (ticket !== S._searchSeq) return;       // a newer search/tab already won
    S.searchCache[key] = html; S.searchMeta[key] = m;
    box.innerHTML = html;
    if (meta) meta.textContent = m;
    refreshRowStates();
  } catch {
    if (ticket === S._searchSeq) {
      box.innerHTML = `<div class="empty-box"><p class="acc">Search failed</p><p class="tiny">Check your connection and try again.</p></div>`;
      if (meta) meta.textContent = '';
    }
  }
}

/* ── detail views ──────────────────────────────────────────────── */
function shellDetail(inner) { $('#detailContent').innerHTML = inner; showView('detail'); }
async function openArtist(a, opts = {}) {
  const name = a.name, id = a.artistId;
  const desc = { page: 'detail', kind: 'artist', artist: { artistId: id ?? null, name, cover: a.cover || '', genre: a.genre || '', isDz: !!(a.isDz || a.dz) } };
  if (!opts.remote) { S.view = desc; setWindowTitle(pageLabel(desc)); }
  const ticket = (S._detailSeq = (S._detailSeq || 0) + 1);
  shellDetail(`<div class="pad dim">Loading artist…</div>`);
  const { songs, albums } = await artistCatalogue(id, name, !!(a.isDz || a.dz));
  if (ticket !== S._detailSeq) return;
  const cover = a.cover || songs[0]?.cover || PLACEHOLDER;
  shellDetail(`<div class="detail-hero">
      <img class="big-cover round" src="${esc(cover)}" loading="lazy" decoding="async" onerror="this.src='${PLACEHOLDER}'">
      <div class="detail-meta"><p class="kicker">ARTIST</p><h1>${esc(name)}</h1>
      <p>${a.genre ? esc(a.genre) + ' · ' : ''}${songs.length} top tracks · ${albums.length} albums</p>
      <div class="detail-actions"><button class="btn btn-acc" id="dPlay"><svg class="ic"><use href="#i-play"/></svg> play for the room</button>
      <button class="btn" id="dShuffle"><svg class="ic"><use href="#i-shuffle"/></svg> shuffle</button></div></div></div>
    <div class="sec-head"><h2>Top tracks</h2></div>
    <div id="dTracks">${trackTableHTML(songs, 'artistTop')}</div>
    ${albums.length ? `<div class="sec-head"><h2>Albums</h2></div>
    <div class="card-row">${albums.map((x, i) => albumCardHTML(x, 'data-albumobj', i)).join('')}</div>` : ''}`);
  S._artistAlbums = albums;
  $('#dPlay')?.addEventListener('click', () => songs.length && playFromList('artistTop', 0));
  $('#dShuffle')?.addEventListener('click', () => { if (!songs.length) return; if (!S.shuffle) toggleShuffle(); playFromList('artistTop', Math.floor(Math.random() * songs.length)); });
  refreshRowStates();
}
async function openAlbum(al, opts = {}) {
  const isDz = !!(al.dzId || al.isDz);
  const desc = { page: 'detail', kind: 'album', album: { albumId: al.albumId ?? null, dzId: al.dzId ?? null, isDz, title: al.title, artist: al.artist, artistId: al.artistId ?? null, cover: al.cover || '', link: al.link || '#', trackCount: al.trackCount ?? null } };
  if (!opts.remote) { S.view = desc; setWindowTitle(pageLabel(desc)); }
  const ticket = (S._detailSeq = (S._detailSeq || 0) + 1);
  shellDetail(`<p class="dim pad">Loading album…</p>`);
  const tracks = await albumTracks(al);
  if (ticket !== S._detailSeq) return;
  const cover = al.cover || tracks[0]?.cover || PLACEHOLDER;
  shellDetail(`<div class="detail-hero">
      <img class="big-cover" src="${esc(cover)}" loading="lazy" decoding="async" onerror="this.src='${PLACEHOLDER}'">
      <div class="detail-meta"><p class="kicker">ALBUM</p><h1>${esc(al.title)}</h1>
      <p>by <span class="t-artist" id="dArtistLink" style="cursor:pointer" data-artistname="${esc(al.artist)}">${esc(al.artist)}</span> · ${tracks.length} tracks</p>
      <div class="detail-actions"><button class="btn btn-acc" id="dPlay"><svg class="ic"><use href="#i-play"/></svg> play for the room</button>
      <button class="btn" id="dShuffle"><svg class="ic"><use href="#i-shuffle"/></svg> shuffle</button></div></div></div>
    <div id="dTracks">${trackTableHTML(tracks, 'album')}</div>`);
  $('#dPlay')?.addEventListener('click', () => tracks.length && playFromList('album', 0));
  $('#dShuffle')?.addEventListener('click', () => { if (!tracks.length) return; if (!S.shuffle) toggleShuffle(); playFromList('album', Math.floor(Math.random() * tracks.length)); });
  $('#dArtistLink')?.addEventListener('click', () => goTo({ page: 'detail', kind: 'artist', artist: { artistId: al.artistId ?? null, name: al.artist, cover: '', genre: '', isDz } }));
  refreshRowStates();
}
function renderListDetail({ title, kicker, subtitle, tracks, listId, cover, emptyMsg }) {
  shellDetail(`<div class="detail-hero">
      ${cover ? `<img class="big-cover" src="${esc(cover)}" loading="lazy" decoding="async" onerror="this.src='${PLACEHOLDER}'">` : `<img class="big-cover" src="${PLACEHOLDER}">`}
      <div class="detail-meta"><p class="kicker">${esc(kicker)}</p><h1>${esc(title)}</h1><p>${esc(subtitle)}</p>
      <div class="detail-actions">
        <button class="btn btn-acc" id="dPlay"><svg class="ic"><use href="#i-play"/></svg> play for the room</button>
        <button class="btn" id="dShuffle"><svg class="ic"><use href="#i-shuffle"/></svg> shuffle</button></div></div></div>
    ${tracks.length ? trackTableHTML(tracks, listId) : `<div class="empty-box"><p class="acc">Nothing here yet</p><p class="tiny">${esc(emptyMsg || '')}</p></div>`}`);
  $('#dPlay')?.addEventListener('click', () => tracks.length && playFromList(listId, 0));
  $('#dShuffle')?.addEventListener('click', () => { if (!tracks.length) return; if (!S.shuffle) toggleShuffle(); playFromList(listId, Math.floor(Math.random() * tracks.length)); });
  refreshRowStates();
}
function renderSharedAlbum() {
  renderListDetail({ title: 'Our album', kicker: 'Shared album', subtitle: `${S.album.length} tracks · add or remove songs from any track menu`, tracks: S.album, listId: 'sharedAlbum', cover: S.album[0]?.cover, emptyMsg: 'nothing here yet — press the music-note button on any track you both love' });
}
function renderHistory() {
  renderListDetail({ title: 'History', kicker: 'Recently played', subtitle: `${S.history.length} recent plays · shared`, tracks: S.history, listId: 'history', cover: S.history[0]?.cover, emptyMsg: 'play something together and it lands here' });
}

/* ── CLI ───────────────────────────────────────────────────────── */
const HELP = `
<span class="tl-acc">murphy room commands</span>  (plain text also searches · playback, queue, album &amp; notes are shared)
  <span class="tl-acc">help</span>              this text
  <span class="tl-acc">play</span> [song]       play for the room / resume · <span class="tl-acc">play trending</span>
  <span class="tl-acc">search</span> &lt;q&gt;      grep catalogue (your screen only)
  <span class="tl-acc">next · prev · pause</span>  shared transport
  <span class="tl-acc">shuffle [on|off]</span> · <span class="tl-acc">repeat [off|all|one]</span>
  <span class="tl-acc">queue</span> · <span class="tl-acc">queue add &lt;song&gt;</span>   shared queue
  <span class="tl-acc">lyrics</span>            synced lyrics tab
  <span class="tl-acc">note</span> &lt;text&gt;       leave a signed note on the selected/current song
  <span class="tl-acc">mic</span> [on|off]      talk to each other (voice · off by default)
  <span class="tl-acc">album</span>             toggle current song in our shared album
  <span class="tl-acc">volume</span> &lt;0-100&gt;    your device volume (local)
  <span class="tl-acc">cd ~/&lt;place&gt;</span>     home · search · our_album · history
  <span class="tl-acc">theme</span> &lt;color&gt;     white · amber · cyan · violet · pink (your screen)
  <span class="tl-acc">who · stats · about · clear</span>
<span class="tl-dim">keys: space play/pause · n/p next/prev · s shuffle · r repeat · l album · m mic · / focus prompt · ↑↓ history · esc close drawer</span>`;

async function runCommand(raw) {
  const input = raw.trim().replace(/^\/+/, '').trim(); if (!input) return;
  S.cmdHist.unshift(input); S.cmdHistIdx = -1;
  tcmd(input);
  const [cmdRaw, ...rest] = input.split(/\s+/);
  const cmd = cmdRaw.toLowerCase(); const arg = rest.join(' ').trim();
  const known = ['help','play','search','grep','find','next','prev','previous','pause','resume','toggle','stop','shuffle','repeat','queue','lyrics','note','notes','album','volume','vol','cd','goto','open','ls','dir','theme','who','whoami','stats','about','clear','echo','version','mic'];
  if (!known.includes(cmd)) {
    tlog(`<span class="tl-dim">// not a command — searching…</span>`);
    await performSearch(input);
    return;
  }
  switch (cmd) {
    case 'help': tlog(HELP); break;
    case 'about': case 'version':
      tlog(`murphy <span class="tl-acc">v2 shared room</span> — one room for two.\nPlayback: official YouTube embed only (full songs).\nPlayback, queue, album &amp; notes are shared · each screen browses at its own pace.\nLatest action wins · notes signed by author · one shared album.`); break;
    case 'who': case 'whoami': {
      const p = partnerUser();
      tlog(`you: <span class="tl-acc">${esc(ME ? ME.name : '?')}</span> · partner: <span class="tl-acc">${p ? esc(p.name) + (p.mic ? ' · mic on' : '') : 'offline'}</span>`); break; }
    case 'echo': tlog(esc(arg)); break;
    case 'clear': $('#termLog').innerHTML = ''; break;
    case 'play': case 'resume': case 'toggle':
      if (arg.toLowerCase() === 'trending' || arg.toLowerCase() === 'charts') {
        if (!S.trending?.length) await loadHome();
        if (S.trending?.length) playFromList('trending', 0);
      } else if (arg) {
        const ts = await searchSongs(arg, 20);
        if (ts.length) { S.lists['cliplay'] = ts; playFromList('cliplay', 0, { radio: true }); tlog(`tuning radio for the room: <span class="tl-acc">${esc(ts[0].title)}</span> — ${esc(ts[0].artist)}`); }
        else tlog(`<span class="tl-err">play: no results for "${esc(arg)}"</span>`);
      } else togglePlay();
      break;
    case 'pause': case 'stop':
      if (ytReady && ytPlayer) { ytPlayer.pauseVideo(); apiPost('pause', { positionSec: getPos(), trackId: S.current?.id }); }
      tlog('paused for the room.'); break;
    case 'next': advance(1); tlog(S.current ? `next → <span class="tl-acc">${esc(S.current.title)}</span>` : 'queue empty'); break;
    case 'prev': case 'previous': advance(-1); break;
    case 'shuffle':
      if (arg === 'on') { if (!S.shuffle) toggleShuffle(); }
      else if (arg === 'off') { if (S.shuffle) toggleShuffle(); }
      else toggleShuffle();
      tlog(`shuffle → <span class="tl-acc">${S.shuffle ? 'on' : 'off'}</span>`); break;
    case 'repeat': {
      const m = { off: 0, all: 1, one: 2 };
      S.repeat = arg in m ? m[arg] : (S.repeat + 1) % 3;
      apiPost('repeat', { value: S.repeat }); updatePlayerUI();
      tlog(`repeat → <span class="tl-acc">${['off', 'all', 'one'][S.repeat]}</span>`); break; }
    case 'search': case 'grep': case 'find':
      if (arg) await performSearch(arg);
      else { goTo({ page: 'search', query: S.lastQuery || '', tab: S.searchTab }); }
      break;
    case 'queue':
      if (arg.startsWith('add ')) {
        const ts = await searchSongs(arg.slice(4).trim(), 1);
        if (ts.length) { apiPost('queue_add', { track: ts[0] }); tlog(`queued for the room: <span class="tl-acc">${esc(ts[0].title)}</span>`); }
        else tlog(`<span class="tl-err">queue: no match</span>`);
      } else { openQueue(true); tlog(S.queue.length ? S.queue.map((t, i) => `${i === S.qIndex ? '<span class="tl-acc">▶</span>' : ' '} ${i + 1}. ${esc(t.title)} — ${esc(t.artist)}`).join('\n') : 'queue.log — empty'); }
      break;
    case 'lyrics': openPcTab('lyrics'); break;
    case 'note': case 'notes': {
      const t = S.selected || S.current;
      if (!t) { tlog('<span class="tl-dim">note: play or select a song first</span>'); break; }
      if (arg) { apiPost('note_add', { noteKey: noteKey(t), text: arg }); tlog(`note left on <span class="tl-acc">${esc(t.title)}</span> as ${esc(ME.name)}`); }
      openPcTab('notes');
      break; }
    case 'album': {
      const t = S.selected || S.current;
      if (!t) { tlog('<span class="tl-dim">album: nothing selected</span>'); break; }
      toggleAlbum(t);
      tlog(`${inAlbum(t) ? 'removed from' : 'added to'} <span class="tl-acc">~/our_album</span>: ${esc(t.title)}`);
      break; }
    case 'mic':
      if (arg === 'on') { if (!RTC.on) await micStart(); }
      else if (arg === 'off') { if (RTC.on) micStop(); }
      else await toggleMic();
      break;
    case 'volume': case 'vol': {
      const v = Math.max(0, Math.min(100, parseInt(arg, 10)));
      if (!isNaN(v)) { const el = $('#volume'); el.value = v; el.dispatchEvent(new Event('input')); tlog(`your volume → ${v} (local only)`); }
      else tlog(`volume: ${$('#volume').value} (usage: volume 0-100)`);
      break; }
    case 'cd': case 'goto': case 'open': {
      const dest = (arg || '~').toLowerCase().replace(/^~\//, '').replace(/\/$/, '') || '~';
      if (dest === '~' || dest === 'home' || dest === '') goTo({ page: 'home' });
      else if (dest === 'search') goTo({ page: 'search', query: S.lastQuery || '', tab: S.searchTab });
      else if (dest === 'our_album' || dest === 'album') goTo({ page: 'album' });
      else if (dest === 'history') goTo({ page: 'history' });
      else if (dest === 'queue') openQueue(true);
      else tlog(`<span class="tl-dim">cd: ~/${esc(dest)} — try home, search, our_album, history</span>`);
      break; }
    case 'ls': case 'dir':
      tlog(`<span class="tl-acc">~/</span>  home/ search/ our_album/ history/ queue.log\n<span class="tl-acc">~/our_album/</span>  ${S.album.length} tracks\n<span class="tl-acc">~/now_playing</span>  ${S.current ? esc(S.current.title + ' — ' + S.current.artist) : '(idle)'}`);
      break;
    case 'theme': {
      const v = arg.toLowerCase() === 'green' ? 'white' : arg.toLowerCase();
      if (THEMES.includes(v)) { applyTheme(v); tlog(`theme → <span class="tl-acc">${esc(v)}</span>`); }
      else tlog(`themes: white amber cyan violet pink`);
      break; }
    case 'stats': {
      const noteCount = Object.values(S.notes).reduce((a, arr) => a + arr.length, 0);
      const p = partnerUser();
      tlog(`{ seq: ${S.seq}, status: "${S.roomStatus}", queue: ${S.queue.length}, our_album: ${S.album.length}, notes: ${noteCount}, partner: "${p ? esc(p.name) : 'offline'}" }`);
      break; }
  }
}
function applyTheme(name) {
  name = THEMES.includes(name) ? name : 'cli';
  document.documentElement.dataset.theme = name;
  save('murphy_theme', name);
  $$('#themePicker .th').forEach(b => b.classList.toggle('active', b.dataset.themeVal === name));
}

/* ── global click delegation ───────────────────────────────────── */
document.addEventListener('click', e => {
  const qc = sel => e.target.closest(sel);
  let el;
  if (!qc('#trackMenu') && !qc('[data-more]')) closeTrackMenu();
  if ((el = qc('[data-more]'))) { e.stopPropagation(); openTrackMenu(el.dataset.more); return; }
  if ((el = qc('[data-notes]'))) { e.stopPropagation(); const t = trackByRef(el.dataset.notes); if (t) { setSelected(t); openPcTab('notes'); } return; }
  if ((el = qc('[data-album]'))) { e.stopPropagation(); const t = trackByRef(el.dataset.album); if (t) toggleAlbum(t); return; }
  if ((el = qc('[data-queue]'))) { e.stopPropagation(); const t = trackByRef(el.dataset.queue); if (t) { apiPost('queue_add', { track: t }); toast(`queued: ${t.title}`); } return; }
  if ((el = qc('[data-artist]'))) { e.stopPropagation(); const t = trackByRef(el.dataset.artist); if (t) goTo({ page: 'detail', kind: 'artist', artist: { artistId: t.artistId, name: t.artist, cover: '', genre: '', isDz: String(t.id).startsWith('dz') } }); return; }
  if ((el = qc('[data-albumcard]'))) { const a = S._homeAlbums?.[+el.dataset.albumcard]; if (a) goTo({ page: 'detail', kind: 'album', album: a }); return; }
  if ((el = qc('[data-searchalbum]'))) { const a = S._searchAlbums?.[+el.dataset.searchalbum]; if (a) goTo({ page: 'detail', kind: 'album', album: a }); return; }
  if ((el = qc('[data-albumobj]'))) { const a = S._artistAlbums?.[+el.dataset.albumobj]; if (a) goTo({ page: 'detail', kind: 'album', album: a }); return; }
  if ((el = qc('[data-artistcard]'))) {
    const v = el.dataset.artistcard;
    if (v.startsWith('s')) { const a = S._searchArtists?.[+v.slice(1)]; if (a) goTo({ page: 'detail', kind: 'artist', artist: a }); }
    else { const a = S._homeArtists?.[+v]; if (a) goTo({ page: 'detail', kind: 'artist', artist: a }); }
    return;
  }
  if ((el = qc('[data-qdel]'))) { e.stopPropagation(); apiPost('queue_remove', { index: +el.dataset.qdel }); return; }
  if ((el = qc('[data-qrow]'))) { const i = +el.dataset.qrow; const t = S.queue[i]; if (t) playResolvedTrack(t, null, i); return; }
  if ((el = qc('[data-navgo]'))) { if (el.dataset.navgo === 'album') goTo({ page: 'album' }); return; }
  if ((el = qc('.trow'))) { const [l, i] = el.dataset.row.split(':'); setSelected(S.lists[l]?.[+i]); playFromList(l, +i, { radio: RADIO_LISTS.has(l) }); return; }
});
document.addEventListener('keydown', e => {
  if (e.target.closest?.('button, input, textarea, select')) return;
  const row = e.target.closest?.('.trow');
  if (row && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); e.stopImmediatePropagation(); const [l, i] = row.dataset.row.split(':'); setSelected(S.lists[l]?.[+i]); playFromList(l, +i, { radio: RADIO_LISTS.has(l) }); }
});

/* ── gate / join ───────────────────────────────────────────────── */
function showGate(msg) {
  if (S.joined) { S.joined = false; S.seq = 0; S.lastOwnSeq = -1; S._stateSeen = false; }
  else S.joined = false;
  const am = $('#acctModal'); if (am) am.hidden = true;
  try { if (ytPlayer && ytReady) ytPlayer.pauseVideo(); } catch {}
  const g = $('#gate'); g.hidden = false;
  if (msg) { const e = $('#gateError'); e.hidden = false; e.textContent = msg; }
  if (ME) { $('#gateName').value = ME.name || ''; }
  setTimeout(() => $('#gateName').focus(), 60);
}

// confirmation dialog for logging out (clears saved identity → join screen on next open)
function confirmLogout() {
  return new Promise(resolve => {
    const overlay = document.createElement('div');
    overlay.style.cssText = 'position:fixed;inset:0;background:rgba(0,0,0,.7);display:flex;align-items:center;justify-content:center;z-index:60;';
    const card = document.createElement('div');
    card.style.cssText = 'background:#09090b;border:1px solid #3f3f46;border-radius:16px;padding:24px;max-width:280px;color:#e4e4e7;font-family:ui-monospace,monospace;';
    card.innerHTML =
      '<div style="font-size:13px;margin-bottom:16px;line-height:1.5">Log out of Murphy?</div>' +
      '<div style="font-size:11.5px;color:#a1a1aa;margin-bottom:16px">You will need to rejoin with your name and room code.</div>' +
      '<div style="display:flex;gap:8px;justify-content:flex-end">' +
      '<button id="logoutCancel" style="background:transparent;border:1px solid #3f3f46;color:#a1a1aa;padding:8px 16px;border-radius:8px;cursor:pointer;font-family:inherit;font-size:12px">Cancel</button>' +
      '<button id="logoutConfirm" style="background:#fff;color:#09090b;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;font-family:inherit;font-weight:bold;font-size:12px">Log out</button>' +
      '</div>';
    overlay.appendChild(card);
    document.body.appendChild(overlay);
    document.getElementById('logoutCancel').onclick = () => { document.body.removeChild(overlay); resolve(false); };
    document.getElementById('logoutConfirm').onclick = () => { document.body.removeChild(overlay); resolve(true); };
    overlay.onclick = e => { if (e.target === overlay) { document.body.removeChild(overlay); resolve(false); } };
  });
}
function enterRoom(r) {
  save('murphy_identity', ME);
  S.joined = true;
  $('#gate').hidden = true;
  applyState(r);
  apiPost('mic', { on: false });   // a fresh page never has the mic open
  if (S.current) loadCurrentVideo(r);
  tlog(`joined room as <span class="tl-acc">${esc(ME.name)}</span> · seq ${r.seq} · ${partnerUser() ? 'partner online' : 'partner offline — they will join at the current spot'}`);
  startSyncLoops();
  updatePlayerUI();
}
const RECOVERY_INTRO = 'Save this code somewhere safe. It works once to reset a forgotten passkey from the gate — a new code is issued after each use.';
function showRecoveryModal(code, intro = RECOVERY_INTRO) {
  const m = $('#recoveryModal'); if (!m) return;
  $('#recoveryCodeText').textContent = code || '';
  const sub = $('#recoveryIntro'); if (sub) sub.textContent = intro;
  m.hidden = false;
  setTimeout(() => { const b = $('#recoveryDoneBtn'); if (b) b.focus(); }, 50);
}
async function joinRoom(name, code, clientId) {
  ME = { clientId: clientId || (ME && ME.clientId) || newClientId(), name, code };
  const r = await apiPost('join', {});
  if (!r || typeof r.seq !== 'number') {
    const err = (r && r.error) || 'could not reach the room server (api/sync.php) — check the deployment & connection';
    const e = $('#gateError'); e.hidden = false; e.textContent = err;
    return false;
  }
  enterRoom(r);
  return true;
}
async function apiRaw(payload) {
  try {
    const r = await fetch('api/sync.php', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
    return await r.json().catch(() => ({}));
  } catch { return null; }
}
function gateErr(msg) { const e = $('#gateError'); if (e) { e.hidden = false; e.textContent = msg; } }
async function loginRoom(name, passkey) {
  const clientId = (ME && ME.clientId) || newClientId();
  const r = await apiRaw({ action: 'login', name, passkey, clientId });
  if (!r) { gateErr('could not reach the room server'); return false; }
  if (r.error) { gateErr(r.error); return false; }
  if (r.token) ME = { clientId, name: r.name, token: r.token };
  else if (r.legacy) ME = { clientId, name: r.name, code: r.code };   // classic shared room code
  else { gateErr('unexpected reply from the server'); return false; }
  if (r.state) enterRoom(r.state);
  return true;
}
async function createRoom(users) {
  const clientId = newClientId();
  const r = await apiRaw({ action: 'create_room', users, clientId });
  if (!r) { gateErr('could not reach the room server'); return false; }
  if (r.error) { gateErr(r.error); return false; }
  if (!r.token) { gateErr('unexpected reply from the server'); return false; }
  ME = { clientId, name: r.name, token: r.token };
  enterRoom(r.state);
  if (r.recoveryCode) showRecoveryModal(r.recoveryCode);
  return true;
}
async function claimRoom(code, users) {
  const clientId = (ME && ME.clientId) || newClientId();
  const r = await apiRaw({ action: 'claim_room', code, users, clientId });
  if (!r) { gateErr('could not reach the room server'); return false; }
  if (r.error) { gateErr(r.error); return false; }
  if (!r.token) { gateErr('unexpected reply from the server'); return false; }
  ME = { clientId, name: r.name, token: r.token };
  enterRoom(r.state);
  if (r.recoveryCode) showRecoveryModal(r.recoveryCode);
  return true;
}
async function recoverRoom(name, recoveryCode, passkey) {
  const clientId = (ME && ME.clientId) || newClientId();
  const r = await apiRaw({ action: 'recover', name, recoveryCode, passkey, clientId });
  if (!r) { gateErr('could not reach the room server'); return false; }
  if (r.error) { gateErr(r.error); return false; }
  if (!r.token) { gateErr('unexpected reply from the server'); return false; }
  ME = { clientId, name: r.name, token: r.token };
  enterRoom(r.state);
  showRecoveryModal(r.recoveryCode, 'Your old recovery code was used and replaced with a new one. Save this new code somewhere safe — it works once to reset a forgotten passkey.');
  return true;
}
async function resumeSession() {
  if (!ME) return false;
  if (ME.token) {
    const r = await apiPost('join', {});
    if (r && typeof r.seq === 'number') { enterRoom(r); return true; }
    return false;
  }
  if (ME.code) return joinRoom(ME.name, ME.code, ME.clientId);
  return false;
}
let syncTimersStarted = false;
function startSyncLoops() {
  if (syncTimersStarted) return; syncTimersStarted = true;
  setInterval(() => { apiGet(); }, 2500);
  setInterval(() => { if (RTC.on) apiGet(); }, 900);   // faster call setup while the mic is open
  setInterval(() => {
    if (!ME || !S.joined) return;
    apiPost('heartbeat', {});
  }, 4000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) apiGet(); });
}

/* ── wire up ───────────────────────────────────────────────────── */
let seeking = false;
function bindUI() {
  // blur buttons after click so Space/Enter never re-triggers them
  document.addEventListener('click', e => { const b = e.target.closest('button'); if (b && !b.disabled) b.blur(); });
  // mobile hamburger menu
  const menuBtn = $('#menuBtn');
  const setMenu = open => { document.body.classList.toggle('nav-open', open); menuBtn?.setAttribute('aria-expanded', String(open)); menuBtn?.setAttribute('aria-label', open ? 'Close menu' : 'Open menu'); };
  menuBtn?.addEventListener('click', e => { e.stopPropagation(); setMenu(!document.body.classList.contains('nav-open')); });
  document.addEventListener('click', e => {
    if (document.body.classList.contains('nav-open') && !e.target.closest('#sidebar') && !e.target.closest('#menuBtn')) setMenu(false);
  });
  $('#sidebarClose')?.addEventListener('click', () => setMenu(false));
  $('#navScrim')?.addEventListener('click', () => setMenu(false));
  $('#brandHome')?.addEventListener('click', () => { setMenu(false); goTo({ page: 'home', genre: S.genre || '' }); });
  $('#sheetClose')?.addEventListener('click', () => closePcTabs());
  $('#pcFullBtn')?.addEventListener('click', togglePlayerFull);
  $('#pcMiniExpand')?.addEventListener('click', () => setPlayerFull(true));
  // gate
  let gateMode = 'login';
  const syncGateFields = () => {
    $$('#gateLoginFields input').forEach(i => { i.disabled = gateMode !== 'login'; });
    $$('#gateCreateFields input').forEach(i => { i.disabled = gateMode !== 'create'; });
    $$('#gateClaimFields input').forEach(i => { i.disabled = gateMode !== 'claim'; });
    $$('#gateRecoverFields input').forEach(i => { i.disabled = gateMode !== 'recover'; });
  };
  const gateSubmitLabels = { login: 'Enter room', create: 'Create room', claim: 'Claim room', recover: 'Recover room' };
  const gateFirstInputs = { login: '#gateName', create: '#createName1', claim: '#claimCode', recover: '#recoverName' };
  const setGateMode = mode => {
    gateMode = mode;
    $$('#gateModes [data-gate]').forEach(x => x.classList.toggle('active', x.dataset.gate === mode));
    $('#gateLoginFields').hidden = gateMode !== 'login';
    $('#gateCreateFields').hidden = gateMode !== 'create';
    $('#gateClaimFields').hidden = gateMode !== 'claim';
    $('#gateRecoverFields').hidden = gateMode !== 'recover';
    const lbl = $('#gateSubmitLabel'); if (lbl) lbl.textContent = gateSubmitLabels[gateMode] || 'Enter room';
    $('#gateError').hidden = true;
    syncGateFields();
    setTimeout(() => $(gateFirstInputs[gateMode])?.focus(), 30);
  };
  syncGateFields();
  $$('#gateModes [data-gate]').forEach(b => b.addEventListener('click', () => setGateMode(b.dataset.gate)));
  $('#gateRecoverOpen')?.addEventListener('click', () => setGateMode('recover'));
  $('#gateRecoverBack')?.addEventListener('click', () => setGateMode('login'));
  $('#gateForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('#gateError').hidden = true;
    if (gateMode === 'create') {
      const users = [
        { name: $('#createName1').value.trim(), passkey: $('#createKey1').value },
        { name: $('#createName2').value.trim(), passkey: $('#createKey2').value },
      ];
      if (!users[0].name || !users[0].passkey || !users[1].name || !users[1].passkey) { gateErr('fill both usernames and both passkeys'); return; }
      await createRoom(users);
    } else if (gateMode === 'claim') {
      const code = $('#claimCode').value.trim();
      const users = [
        { name: $('#claimName1').value.trim(), passkey: $('#claimKey1').value },
        { name: $('#claimName2').value.trim(), passkey: $('#claimKey2').value },
      ];
      if (!code || !users[0].name || !users[0].passkey || !users[1].name || !users[1].passkey) { gateErr('fill the room code, both usernames and both passkeys'); return; }
      await claimRoom(code, users);
    } else if (gateMode === 'recover') {
      const name = $('#recoverName').value.trim(), code = $('#recoverCode').value.trim(), passkey = $('#recoverKey').value;
      if (!name || !code || !passkey) { gateErr('fill your name, recovery code and new passkey'); return; }
      if (passkey.length < 8) { gateErr('new passkey needs at least 8 characters'); return; }
      await recoverRoom(name, code, passkey);
    } else {
      const name = $('#gateName').value.trim(), passkey = $('#gateCode').value;
      if (!name || !passkey) return;
      await loginRoom(name, passkey);
    }
  });
  // recovery modal
  $('#recoveryCopyBtn')?.addEventListener('click', async () => {
    const code = $('#recoveryCodeText')?.textContent || '';
    try { await navigator.clipboard.writeText(code); toast('recovery code copied'); }
    catch { toast('select the code and copy it'); }
  });
  $('#recoveryDoneBtn')?.addEventListener('click', () => { const m = $('#recoveryModal'); if (m) m.hidden = true; });
  // account & passkeys modal
  const acctModal = $('#acctModal');
  const setAcctErr = (sel, msg) => { const el = $(sel); if (!el) return; if (msg) { el.hidden = false; el.textContent = msg; } else el.hidden = true; };
  const closeAcctModal = () => { if (acctModal) acctModal.hidden = true; };
  const openAcctModal = () => {
    if (!acctModal) return;
    const acct = !!(ME && ME.token);
    $('#acctWho').textContent = ME ? `Signed in as ${ME.name}` : '';
    $('#acctPasskeySection').hidden = !acct;
    $('#acctPartnerSection').hidden = !acct;
    $('#acctSessionsSection').hidden = !acct;
    $('#acctLegacyNote').hidden = acct;
    ['#acctCurrent', '#acctNew', '#acctNew2', '#acctPartnerNew', '#acctPartnerNew2'].forEach(s => { const el = $(s); if (el) el.value = ''; });
    setAcctErr('#acctChangeErr', ''); setAcctErr('#acctResetErr', ''); setAcctErr('#acctRevokeErr', '');
    setMenu(false);
    acctModal.hidden = false;
    if (acct) setTimeout(() => $('#acctCurrent')?.focus(), 60);
  };
  $('#accountBtn')?.addEventListener('click', openAcctModal);
  $('#acctClose')?.addEventListener('click', closeAcctModal);
  $('#acctDoneBtn')?.addEventListener('click', closeAcctModal);
  acctModal?.addEventListener('click', e => { if (e.target === acctModal) closeAcctModal(); });
  $('#acctChangeBtn')?.addEventListener('click', async () => {
    setAcctErr('#acctChangeErr', '');
    const current = $('#acctCurrent').value, n1 = $('#acctNew').value, n2 = $('#acctNew2').value;
    if (!current || !n1 || !n2) { setAcctErr('#acctChangeErr', 'fill your current passkey and the new passkey twice'); return; }
    if (n1.length < 8) { setAcctErr('#acctChangeErr', 'new passkey needs at least 8 characters'); return; }
    if (n1 !== n2) { setAcctErr('#acctChangeErr', 'the new passkeys do not match'); return; }
    const btn = $('#acctChangeBtn'); btn.disabled = true;
    const r = await apiPost('passkey_change', { currentPasskey: current, passkey: n1 });
    btn.disabled = false;
    if (r && r.passkeyChanged) {
      if (r.token) { ME.token = r.token; save('murphy_identity', ME); }   // old sessions were revoked; keep this device signed in
      $('#acctCurrent').value = ''; $('#acctNew').value = ''; $('#acctNew2').value = '';
      closeAcctModal();
      toast('your passkey was changed');
    } else {
      setAcctErr('#acctChangeErr', (r && r.error) || 'could not change your passkey');
    }
  });
  $('#acctRevokeBtn')?.addEventListener('click', async () => {
    setAcctErr('#acctRevokeErr', '');
    const btn = $('#acctRevokeBtn'); btn.disabled = true;
    const r = await apiPost('sessions_revoke', {});
    btn.disabled = false;
    if (r && r.sessionsRevoked && r.token) {
      ME.token = r.token; save('murphy_identity', ME);
      closeAcctModal();
      toast('other devices were logged out');
    } else {
      setAcctErr('#acctRevokeErr', (r && r.error) || 'could not log out other devices');
    }
  });
  $('#acctResetBtn')?.addEventListener('click', async () => {
    setAcctErr('#acctResetErr', '');
    const n1 = $('#acctPartnerNew').value, n2 = $('#acctPartnerNew2').value;
    if (!n1 || !n2) { setAcctErr('#acctResetErr', 'fill the new partner passkey twice'); return; }
    if (n1.length < 8) { setAcctErr('#acctResetErr', 'new passkey needs at least 8 characters'); return; }
    if (n1 !== n2) { setAcctErr('#acctResetErr', 'the new passkeys do not match'); return; }
    const btn = $('#acctResetBtn'); btn.disabled = true;
    const r = await apiPost('passkey_reset', { passkey: n1 });
    btn.disabled = false;
    if (r && r.resetName) {
      $('#acctPartnerNew').value = ''; $('#acctPartnerNew2').value = '';
      closeAcctModal();
      toast(`new passkey set for ${r.resetName}`);
    } else {
      setAcctErr('#acctResetErr', (r && r.error) || 'could not reset the partner passkey');
    }
  });
  $('#logoutBtn')?.addEventListener('click', async () => {
    if (await confirmLogout()) {
      localStorage.removeItem('murphy_identity');
      location.reload();
    }
  });
  // sidebar nav
  $$('.nav-item[data-nav]').forEach(b => b.addEventListener('click', () => {
    setMenu(false);
    const v = b.dataset.nav;
    if (v === 'home') goTo({ page: 'home', genre: S.genre || '' });
    else if (v === 'search') { goTo({ page: 'search', query: S.lastQuery || '', tab: S.searchTab }); setTimeout(() => $('#cliInput').focus(), 30); }
    else if (v === 'album') goTo({ page: 'album' });
    else if (v === 'history') goTo({ page: 'history' });
  }));
  $('#navQueueBtn').addEventListener('click', () => openQueue(true));
  // themes
  $$('#themePicker .th').forEach(b => b.addEventListener('click', () => { applyTheme(b.dataset.themeVal); toast(`theme → ${b.dataset.themeVal} (your screen)`); }));
  const cliInput = $('#cliInput');
  $('#cliForm').addEventListener('submit', e => {
    e.preventDefault();
    const v = cliInput.value; cliInput.value = '';
    runCommand(v);
  });
  cliInput.addEventListener('keydown', e => {
    if (e.key === 'ArrowUp') { e.preventDefault(); if (S.cmdHistIdx < S.cmdHist.length - 1) { S.cmdHistIdx++; e.target.value = S.cmdHist[S.cmdHistIdx] || ''; } }
    if (e.key === 'ArrowDown') { e.preventDefault(); if (S.cmdHistIdx > 0) { S.cmdHistIdx--; e.target.value = S.cmdHist[S.cmdHistIdx] || ''; } else { S.cmdHistIdx = -1; e.target.value = ''; } }
  });
  $('#cmdChips').addEventListener('click', e => {
    const b = e.target.closest('[data-cmd]'); if (!b) return;
    if (b.dataset.cmd === 'note ') { cliInput.value = 'note '; cliInput.focus(); return; }
    runCommand(b.dataset.cmd);
  });
  // hero
  $('#heroPlay').addEventListener('click', async () => { if (!S.trending?.length) await loadHome(); if (S.trending?.length) playFromList('trending', 0); });
  $('#heroShuffle').addEventListener('click', async () => {
    if (!S.trending?.length) await loadHome();
    if (S.trending?.length) { if (!S.shuffle) toggleShuffle(); playFromList('trending', Math.floor(Math.random() * Math.min(10, S.trending.length))); }
  });
  // genre filter (local to your screen)
  $('#genreSelect')?.addEventListener('change', e => {
    const g = e.target.value;
    S.genre = g;
    S.view = { page: 'home', genre: g };
    applyGenre(g);
  });
  // search tabs (local to your screen)
  $('#searchTabs').addEventListener('click', e => {
    const b = e.target.closest('[data-tab]'); if (!b) return;
    S.searchTab = b.dataset.tab;
    S.view = { page: 'search', query: S.lastQuery, tab: b.dataset.tab };
    renderSearchTab(b.dataset.tab);
  });
  // transport (player column)
  $$('[data-act]').forEach(b => b.addEventListener('click', () => {
    const a = b.dataset.act;
    if (a === 'play') togglePlay();
    else if (a === 'next') advance(1);
    else if (a === 'prev') advance(-1);
    else if (a === 'shuffle') toggleShuffle();
    else if (a === 'repeat') cycleRepeat();
  }));
  const seek = $('#seek');
  seek.addEventListener('pointerdown', () => seeking = true);
  seek.addEventListener('input', () => { const d = getDur() || S.current?.durationSec || 0; if (d) $('#curTime').textContent = fmt(d * seek.value / 1000); paintRange(seek, seek.value / 10); });
  seek.addEventListener('change', () => {
    seeking = false;
    S._staleHold = false;
    const d = getDur() || S.current?.durationSec || 0;
    if (d) { const v = d * seek.value / 1000; seekTo(v); apiPost('seek', { positionSec: v, trackId: S.current?.id }); }
  });
  const vol = $('#volume');
  vol.value = load('murphy_volume', 80);
  paintRange(vol, +vol.value);
  vol.addEventListener('input', () => {
    paintRange(vol, +vol.value);
    save('murphy_volume', +vol.value);
    if (ytPlayer && ytReady) { try { ytPlayer.setVolume(+vol.value); } catch {} }
  });
  $('#pcAlbumBtn').addEventListener('click', () => { if (S.current) toggleAlbum(S.current); });
  $('#pcQueueBtn').addEventListener('click', () => openQueue(true));
  $('#pcMicBtn').addEventListener('click', () => toggleMic());
  // player tabs
  const pcTab = which => e => {
    const pc = $('#playerCol');
    const btn = which === 'lyrics' ? $('#tabLyricsBtn') : $('#tabNotesBtn');
    const mobile = isMobile();
    if (mobile && pc.classList.contains('tab-open') && btn.classList.contains('active')) closePcTabs();
    else openPcTab(which);
  };
  $('#tabLyricsBtn').addEventListener('click', pcTab('lyrics'));
  $('#tabNotesBtn').addEventListener('click', pcTab('notes'));
  // track action sheet
  $('#tmPlay').addEventListener('click', () => {
    const ref = trackMenuRef; closeTrackMenu();
    if (!ref) return;
    const [listId, idx] = ref.split(':');
    const t = trackByRef(ref); if (!t) return;
    setSelected(t);
    playFromList(listId, +idx, { radio: RADIO_LISTS.has(listId) });
  });
  $('#tmQueue').addEventListener('click', () => {
    const t = trackByRef(trackMenuRef); closeTrackMenu();
    if (t) { apiPost('queue_add', { track: t }); toast('Added to queue'); }
  });
  $('#tmAlbum').addEventListener('click', () => {
    const t = trackByRef(trackMenuRef); closeTrackMenu();
    if (t) toggleAlbum(t);
  });
  $('#tmNotes').addEventListener('click', () => {
    const t = trackByRef(trackMenuRef); closeTrackMenu();
    if (t) { setSelected(t); openPcTab('notes'); }
  });
  // notes form + inline edit/delete (delegated)
  $('#noteForm').addEventListener('submit', e => {
    e.preventDefault();
    const t = S.selected || S.current;
    const inp = $('#noteInput'); const text = inp.value.trim();
    if (!t) { toast('play or select a song first'); return; }
    if (!text) return;
    inp.value = '';
    apiPost('note_add', { noteKey: noteKey(t), text });
  });
  $('#notesList').addEventListener('click', e => {
    const ed = e.target.closest('[data-noteedit]');
    const del = e.target.closest('[data-notedel]');
    const can = e.target.closest('[data-notecancel]');
    const t = S.selected || S.current; if (!t) return;
    const key = noteKey(t);
    if (ed) { S.editingNoteId = ed.dataset.noteedit; renderNotes(); $('#notesList [data-noteinput]')?.focus(); return; }
    if (can) { S.editingNoteId = null; renderNotes(); return; }
    if (del && confirm('delete your note?')) { apiPost('note_delete', { noteKey: key, noteId: del.dataset.notedel }).then(j => { if (j && j.error) renderNotes(); }); }
  });
  $('#notesList').addEventListener('submit', e => {
    const form = e.target.closest('[data-noteeditform]'); if (!form) return;
    e.preventDefault();
    const t = S.selected || S.current; if (!t) return;
    const text = form.querySelector('[data-noteinput]').value.trim();
    const id = S.editingNoteId;
    S.editingNoteId = null;
    if (text) apiPost('note_edit', { noteKey: noteKey(t), noteId: id, text }).then(j => { if (j && j.error) renderNotes(); });
    else renderNotes();
  });
  // queue drawer
  $('#closeQueue').addEventListener('click', () => openQueue(false));
  $('#scrim').addEventListener('click', () => openQueue(false));   // dim layer belongs to the queue only; it never closes lyrics
  // keep the docked lyrics/notes sheet glued under the player when the viewport changes
  const pcEl = $('#playerCol');
  const sheetTopSync = () => { if (pcEl.classList.contains('tab-open')) updateSheetTop(); };
  if ('ResizeObserver' in window) new ResizeObserver(sheetTopSync).observe(pcEl);
  window.addEventListener('resize', sheetTopSync);
  window.addEventListener('scroll', sheetTopSync, { passive: true });
  window.visualViewport?.addEventListener('resize', sheetTopSync);
  $('#clearQueue').addEventListener('click', () => { apiPost('queue_clear', {}); toast('queue cleared for the room'); });
  $('#shufflePlayQueue').addEventListener('click', () => { if (!S.shuffle) toggleShuffle(); advance(1); });
  // first-gesture autoplay unlock (shared playback may be waiting on this device)
  document.addEventListener('pointerdown', () => {
    if (ytReady && ytPlayer && S.roomStatus === 'playing' && ytPlayer.getPlayerState() === 2) { try { ytPlayer.playVideo(); } catch {} }
  });
  // keyboard shortcuts
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      const rm = $('#recoveryModal'); if (rm && !rm.hidden) return;   // don't lose the one-time code by accident
      const am = $('#acctModal'); if (am && !am.hidden) { am.hidden = true; return; }
      openQueue(false); closeTrackMenu(); document.body.classList.remove('nav-open'); $('#menuBtn')?.setAttribute('aria-expanded','false'); if (isMobile()) closePcTabs(); if (document.body.classList.contains('player-full')) setPlayerFull(false); return;
    }
    if (e.key === '/') {
      if (document.activeElement === cliInput) return;
      e.preventDefault();
      cliInput.focus();
      $('#main').scrollTo({ top: 0, behavior: 'smooth' });
      if (isMobile()) window.scrollTo({ top: 0, behavior: 'smooth' });
      return;
    }
    const typing = /INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName || '');
    if (typing || !S.joined) return;
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'n' || e.key === 'N') advance(1);
    else if (e.key === 'p' || e.key === 'P') advance(-1);
    else if (e.key === 's' || e.key === 'S') toggleShuffle();
    else if (e.key === 'r' || e.key === 'R') cycleRepeat();
    else if (e.key === 'l' || e.key === 'L') { if (S.current) toggleAlbum(S.current); }
    else if (e.key === 'm' || e.key === 'M') toggleMic();
    else if (e.key === 'f' || e.key === 'F') togglePlayerFull();
  });
}

function bootLog() {
  if (isMobile()) return;   // phones show the terminal history only while typing
  const lines = [
    ['<span class="tl-acc">murphy v2</span> — shared room for two <span class="tl-dim">(CLI theme)</span>', 'tl-out'],
    ['one queue · latest action wins · <span class="tl-dim">playback, queue, album &amp; notes are shared</span>', 'tl-out'],
    ['<span class="tl-dim">your screen is yours — browse and type freely. type</span> <span class="tl-acc">help</span> <span class="tl-dim">for commands, or just type a song name.</span>', 'tl-out'],
  ];
  lines.forEach(([h, c], i) => setTimeout(() => tlog(h, c), 120 * i));
}

/* ── init ──────────────────────────────────────────────────────── */
(async function init() {
  // bring back the clean CLI theme once, even if another theme was saved earlier
  if (!load('murphy_cli_v1', false)) { save('murphy_cli_v1', true); save('murphy_theme', 'cli'); }
  applyTheme(load('murphy_theme', 'cli'));
  bindUI();
  setPlayerFull(load(PLAYER_FULL_KEY, false), false);
  initYT();
  bootLog();
  loadHome().catch(() => { const el = $('#trendingList'); if (el) el.innerHTML = '<p class="dim pad">Couldn’t load charts — check your connection.</p>'; });
  renderPresence(); renderSidebarAlbum(); renderQueue(false);
  if (ME && ME.clientId && (ME.token || ME.code)) {
    // one-time login: reuse the saved identity, retrying once on a flaky connection
    let ok = await resumeSession();
    if (!ok && navigator.onLine) { await new Promise(r => setTimeout(r, 1500)); ok = await resumeSession(); }
    if (!ok) {
      const e = $('#gateError');
      if (e && !e.hidden) showGate(); else showGate('could not rejoin with saved details — log in again');
    }
  } else {
    showGate();
  }
})();
