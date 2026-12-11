// Dylan Worker: serves ./site and proxies setlist.fm with a KV cache.
// Secrets (Worker settings, never in the repo): SETLISTFM_KEY, ANTHROPIC_API_KEY.
// KV: DYLAN_CACHE.

const MBID = "72c536dc-7137-4477-a521-567eeb840fa8"; // Bob Dylan on MusicBrainz / setlist.fm
const SFM = "https://api.setlist.fm/rest/1.0";
const UA = "bobdylan.app/1.0 (+https://github.com/richardmcallister-personal/dylan)";

// Wikipedia articles the album builder may read (tools/build_albums.py). Allow-listed so this is not an open proxy.
import WIKI_TITLES from "./tools/wiki_titles.json";
const WIKI_OK = new Set(Object.values(WIKI_TITLES).filter(Boolean));

const json = (data, status = 200, maxAge = 0) =>
  new Response(JSON.stringify(data), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": maxAge ? `public, max-age=${maxAge}` : "no-store",
    },
  });

// One setlist.fm GET, cached in KV for `ttl` seconds. Returns parsed JSON or throws {status}.
async function sfm(env, path, ttl) {
  const key = "sfm:v1:" + path;
  if (env.DYLAN_CACHE) {
    const hit = await env.DYLAN_CACHE.get(key, "json");
    if (hit) return hit;
  }
  if (!env.SETLISTFM_KEY) throw { status: 503, msg: "SETLISTFM_KEY not set" };
  const r = await fetch(SFM + path, {
    headers: { "x-api-key": env.SETLISTFM_KEY, accept: "application/json", "accept-language": "en", "user-agent": UA },
  });
  if (r.status === 404) {
    const empty = { setlist: [], total: 0, page: 0, itemsPerPage: 20 };
    return empty;
  }
  if (!r.ok) throw { status: r.status, msg: "setlist.fm " + r.status };
  const data = await r.json();
  if (env.DYLAN_CACHE) await env.DYLAN_CACHE.put(key, JSON.stringify(data), { expirationTtl: Math.max(60, ttl) });
  return data;
}

// Compact form of a setlist.fm setlist: what the pages need, nothing more.
function slim(s) {
  const [dd, mm, yyyy] = (s.eventDate || "").split("-");
  const v = s.venue || {};
  const city = v.city || {};
  const sets = ((s.sets || {}).set || []).map((set) => ({
    e: set.encore || 0,
    n: set.name || "",
    s: (set.song || [])
      .filter((x) => x.name && !x.tape)
      .map((x) => {
        const o = { n: x.name };
        if (x.cover && x.cover.name) o.c = x.cover.name;
        if (x.info) o.i = x.info;
        if (x.with && x.with.name) o.w = x.with.name;
        return o;
      }),
  }));
  return {
    id: s.id,
    d: `${yyyy}-${mm}-${dd}`,
    v: v.name || "",
    c: city.name || "",
    st: city.stateCode || "",
    cc: (city.country || {}).code || "",
    cn: (city.country || {}).name || "",
    t: (s.tour || {}).name || "",
    u: s.url || "",
    sets,
  };
}

async function health(env) {
  const out = { setlistfm: { ok: false }, anthropic: { ok: false }, kv: !!env.DYLAN_CACHE };
  if (!env.SETLISTFM_KEY) out.setlistfm.error = "secret SETLISTFM_KEY not set";
  else {
    try {
      const r = await fetch(`${SFM}/artist/${MBID}`, {
        headers: { "x-api-key": env.SETLISTFM_KEY, accept: "application/json", "user-agent": UA },
      });
      out.setlistfm.status = r.status;
      out.setlistfm.ok = r.ok;
      if (r.ok) out.setlistfm.artist = (await r.json()).name;
    } catch (e) {
      out.setlistfm.error = String(e);
    }
  }
  if (!env.ANTHROPIC_API_KEY) out.anthropic.error = "secret ANTHROPIC_API_KEY not set";
  else {
    try {
      const r = await fetch("https://api.anthropic.com/v1/models?limit=1", {
        headers: { "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2023-06-01" },
      });
      out.anthropic.status = r.status;
      out.anthropic.ok = r.ok;
    } catch (e) {
      out.anthropic.error = String(e);
    }
  }
  out.discogs = { ok: false };
  try {
    const d = await discogs(env, "/masters/1083?_health=" + Math.floor(Date.now() / 3600000), 60);
    out.discogs.ok = !!d.id;
    out.discogs.auth = discogsAuth(env).how;
  } catch (e) {
    out.discogs.error = e.msg || String(e);
    out.discogs.auth = discogsAuth(env).how;
  }
  out.spotify = { ok: false };
  try {
    await spotifyToken(env);
    out.spotify.ok = true;
  } catch (e) {
    out.spotify.error = e.msg || String(e);
  }
  return json(out);
}

// Discogs: refuses requests without a descriptive User-Agent. Auth from a personal token or a consumer key/secret,
// whichever secret name Richard used.
function discogsAuth(env) {
  const tok = env.DISCOGS_TOKEN || env.DISCOGS_API_TOKEN || env.DISCOGS_USER_TOKEN || env.DISCOGS_PERSONAL_ACCESS_TOKEN || env.DISCOGS_API_KEY;
  if (tok) return { how: "token", header: `Discogs token=${tok}` };
  const key = env.DISCOGS_KEY || env.DISCOGS_CONSUMER_KEY, secret = env.DISCOGS_SECRET || env.DISCOGS_CONSUMER_SECRET;
  if (key && secret) return { how: "key+secret", header: `Discogs key=${key}, secret=${secret}` };
  return { how: "none" };
}
async function discogs(env, path, ttl) {
  const key = "discogs:v1:" + path;
  if (env.DYLAN_CACHE) {
    const hit = await env.DYLAN_CACHE.get(key, "json");
    if (hit) return hit;
  }
  const auth = discogsAuth(env);
  const headers = { "user-agent": "BobDylanApp/1.0 +https://bobdylan.app", accept: "application/vnd.discogs.v2.discogs+json" };
  if (auth.header) headers.authorization = auth.header;
  const r = await fetch("https://api.discogs.com" + path, { headers });
  if (r.status === 429) throw { status: 429, msg: "Discogs rate limit" };
  if (!r.ok) throw { status: r.status === 404 ? 404 : 502, msg: "Discogs " + r.status + " (" + auth.how + ")" };
  const d = await r.json();
  if (env.DYLAN_CACHE) await env.DYLAN_CACHE.put(key, JSON.stringify(d), { expirationTtl: Math.max(60, ttl) });
  return d;
}

// Spotify: app token via client credentials (secrets SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET), cached in KV.
async function spotifyToken(env) {
  if (!env.SPOTIFY_CLIENT_ID || !env.SPOTIFY_CLIENT_SECRET) throw { status: 503, msg: "Spotify not configured" };
  const cached = env.DYLAN_CACHE && (await env.DYLAN_CACHE.get("spotify:token"));
  if (cached) return cached;
  const r = await fetch("https://accounts.spotify.com/api/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic " + btoa(env.SPOTIFY_CLIENT_ID + ":" + env.SPOTIFY_CLIENT_SECRET) },
    body: "grant_type=client_credentials",
  });
  if (!r.ok) throw { status: 502, msg: "Spotify token " + r.status };
  const t = await r.json();
  if (env.DYLAN_CACHE) await env.DYLAN_CACHE.put("spotify:token", t.access_token, { expirationTtl: Math.max(60, (t.expires_in || 3600) - 120) });
  return t.access_token;
}

// Best Bob Dylan recording of a song title on Spotify. Cached 30 days (misses 7 days).
async function spotifyTrack(env, title) {
  const clean = title.replace(/\s*\(.*?\)\s*/g, " ").trim() || title;
  const key = "spotify:track:v1:" + clean.toLowerCase();
  if (env.DYLAN_CACHE) {
    const hit = await env.DYLAN_CACHE.get(key, "json");
    if (hit) return hit;
  }
  const token = await spotifyToken(env);
  const q = encodeURIComponent(`track:"${clean}" artist:"Bob Dylan"`);
  const r = await fetch(`https://api.spotify.com/v1/search?type=track&limit=10&q=${q}`, { headers: { authorization: "Bearer " + token } });
  if (!r.ok) throw { status: 502, msg: "Spotify search " + r.status };
  const items = ((await r.json()).tracks || {}).items || [];
  const norm = (s) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
  const dylan = items.filter((t) => (t.artists || []).some((a) => a.name === "Bob Dylan"));
  // Prefer an exact title match on a studio album, then any exact match, then the first Dylan track.
  const exact = dylan.filter((t) => norm(t.name.replace(/\s*-\s.*$/, "")) === norm(clean));
  const pick = exact.find((t) => t.album && t.album.album_type === "album") || exact[0] || dylan[0] || null;
  const out = pick ? { id: pick.id, name: pick.name, album: pick.album && pick.album.name } : { id: null };
  if (env.DYLAN_CACHE) await env.DYLAN_CACHE.put(key, JSON.stringify(out), { expirationTtl: pick ? 86400 * 30 : 86400 * 7 });
  return out;
}

async function api(url, env) {
  const p = url.pathname;
  try {
    // Wikipedia wikitext for an allow-listed album article (builder use only). Cached 7 days.
    // Discogs, for the album builder: search (Bob Dylan only), masters, master versions, releases. Cached 7 days.
    if (p === "/api/discogs") {
      const path = url.searchParams.get("path") || "";
      const ok =
        /^\/masters\/\d+(\/versions\?page=\d+&per_page=\d+)?$/.test(path) ||
        /^\/releases\/\d+$/.test(path) ||
        /^\/database\/search\?type=(master|release)&artist=Bob(%20|\+)Dylan&release_title=[^&]{1,200}(&per_page=\d+)?$/.test(path);
      if (!ok) return json({ error: "path not allowed" }, 403);
      try {
        return json(await discogs(env, path, 86400 * 7), 200, 3600);
      } catch (e) {
        return json({ error: e.msg || String(e) }, e.status || 502);
      }
    }
    if (p === "/api/wiki") {
      const t = url.searchParams.get("t") || "";
      if (!WIKI_OK.has(t)) return json({ error: "title not allowed" }, 403);
      const key = "wiki:v1:" + t;
      if (env.DYLAN_CACHE) {
        const hit = await env.DYLAN_CACHE.get(key, "json");
        if (hit) return json(hit, 200, 3600);
      }
      const api = `https://en.wikipedia.org/w/api.php?action=parse&format=json&formatversion=2&redirects=1&prop=wikitext|revid&page=${encodeURIComponent(t)}`;
      const r = await fetch(api, { headers: { "user-agent": UA + " album-builder; contact via github", "api-user-agent": UA } });
      if (!r.ok) return json({ error: "wikipedia " + r.status }, 502);
      const d = await r.json();
      if (!d.parse) return json({ error: (d.error && d.error.info) || "not found" }, 404);
      const out = { title: d.parse.title, revid: d.parse.revid, wikitext: d.parse.wikitext };
      if (env.DYLAN_CACHE) await env.DYLAN_CACHE.put(key, JSON.stringify(out), { expirationTtl: 86400 * 7 });
      return json(out, 200, 3600);
    }
    if (p === "/api/spotify") {
      const q = (url.searchParams.get("q") || "").slice(0, 120);
      if (!q) return json({ error: "q required" }, 400);
      // Always 200: pages simply show no player when there is no match or Spotify isn't configured.
      try {
        const t = await spotifyTrack(env, q);
        return json(t, 200, t.id ? 86400 : 3600);
      } catch (e) {
        return json({ id: null, error: e.msg || String(e) }, 200);
      }
    }
    // Latest Dylan news: Expecting Rain's RSS feed (fixed address), headlines only, cached 1 hour.
    // The feed is third-party data: plain text fields and http(s) links only; pages escape everything.
    if (p === "/api/news") {
      const key = "news:v1";
      if (env.DYLAN_CACHE) {
        const hit = await env.DYLAN_CACHE.get(key, "json");
        if (hit) return json(hit, 200, 900);
      }
      const r = await fetch("https://expectingrain.com/rss.php", { headers: { "user-agent": UA } });
      if (!r.ok) return json({ items: [], error: "feed " + r.status }, 200, 300);
      const xml = (await r.text()).slice(0, 400000);
      const ent = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]*>/g, "")
        .replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#0?39;|&apos;/g, "'")
        .replace(/&#(\d+);/g, (m, n) => String.fromCodePoint(+n)).trim();
      const tag = (s, t) => { const m = s.match(new RegExp(`<${t}>([\\s\\S]*?)</${t}>`)); return m ? ent(m[1]) : ""; };
      const items = [];
      for (const m of xml.matchAll(/<item>([\s\S]*?)<\/item>/g)) {
        const link = tag(m[1], "link");
        if (!/^https?:\/\//i.test(link)) continue;
        const desc = tag(m[1], "description");
        const src = (desc.match(/\(([^()]{1,80})\)/) || [])[1] || "";
        const d = new Date(tag(m[1], "pubDate"));
        items.push({
          t: tag(m[1], "title").replace(/^\d+\.\s*/, "").slice(0, 200),
          u: link.slice(0, 600),
          s: src.slice(0, 80),
          d: isNaN(d) ? "" : d.toISOString().slice(0, 10),
        });
        if (items.length >= 30) break;
      }
      const out = { items, src: "https://expectingrain.com/" };
      if (env.DYLAN_CACHE && items.length) await env.DYLAN_CACHE.put(key, JSON.stringify(out), { expirationTtl: 3600 });
      return json(out, 200, 900);
    }
    // Newest shows (page 1), slimmed. Used by the home and concerts pages.
    if (p === "/api/latest") {
      const d = await sfm(env, `/artist/${MBID}/setlists?p=1`, 1800);
      return json({ total: d.total, shows: (d.setlist || []).map(slim) }, 200, 600);
    }
    // One page of the full history, slimmed. Used by tools/build_setlists.py.
    if (p === "/api/setlists") {
      const page = Math.max(1, Math.min(500, parseInt(url.searchParams.get("p") || "1", 10) || 1));
      const d = await sfm(env, `/artist/${MBID}/setlists?p=${page}`, page === 1 ? 1800 : 86400 * 3);
      return json({ total: d.total, page: d.page, per: d.itemsPerPage, shows: (d.setlist || []).map(slim) }, 200, 600);
    }
    // One show by setlist.fm id.
    if (p === "/api/setlist") {
      const id = (url.searchParams.get("id") || "").replace(/[^a-z0-9]/gi, "");
      if (!id) return json({ error: "id required" }, 400);
      const d = await sfm(env, `/setlist/${id}`, 86400 * 7);
      if (!d.id) return json({ error: "not found" }, 404);
      return json(slim(d), 200, 3600);
    }
    return json({ error: "not found" }, 404);
  } catch (e) {
    return json({ error: e.msg || String(e) }, e.status || 500);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.hostname === "www.bobdylan.app") {
      url.hostname = "bobdylan.app";
      return Response.redirect(url.toString(), 301);
    }
    if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405 });
    if (url.pathname === "/health") return health(env);
    if (url.pathname.startsWith("/api/")) return api(url, env);
    return env.ASSETS.fetch(request);
  },
};
