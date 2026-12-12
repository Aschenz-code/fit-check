// EVE Fit Check — local, zero-dependency server.
// Keeps the skills of all your characters and checks pasted fits against them.
// Run: node server.js   (then open http://localhost:3210)

"use strict";
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const crypto = require("node:crypto");

const PORT = Number(process.env.PORT) || 3210;
const ORIGIN = `http://localhost:${PORT}`;
const CALLBACK_URL = `${ORIGIN}/callback`;
const QUEUE_SCOPE = "esi-skills.read_skillqueue.v1";
const SCOPES = `esi-skills.read_skills.v1 ${QUEUE_SCOPE}`;
const ESI = "https://esi.evetech.net/latest";
const SSO_AUTHORIZE = "https://login.eveonline.com/v2/oauth/authorize";
const SSO_TOKEN = "https://login.eveonline.com/v2/oauth/token";
const USER_AGENT = "eve-fit-check/0.1 (local personal tool)";

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, "data");
fs.mkdirSync(DATA_DIR, { recursive: true });

// ---------------------------------------------------------------- storage --

function loadJson(name, fallback) {
  try {
    return JSON.parse(fs.readFileSync(path.join(DATA_DIR, name), "utf8"));
  } catch {
    return fallback;
  }
}
function saveJson(name, value) {
  const file = path.join(DATA_DIR, name);
  fs.writeFileSync(file + ".tmp", JSON.stringify(value));
  fs.renameSync(file + ".tmp", file);
}

const config = loadJson("config.json", { clientId: "" });
let characters = loadJson("characters.json", []);
let fits = loadJson("fits.json", []); // saved fits: [{ name, text, ship, cls }]
// Static game data fetched from ESI on demand and cached forever.
const cache = loadJson("cache.json", { types: {}, groups: {}, names: {}, skillIds: null });

const saveCharacters = () => saveJson("characters.json", characters);
let cacheTimer = null;
function saveCacheSoon() {
  if (cacheTimer) return;
  cacheTimer = setTimeout(() => {
    cacheTimer = null;
    saveJson("cache.json", cache);
  }, 1500);
}

// -------------------------------------------------------------------- ESI --

let active = 0;
const waiting = [];
async function limited(fn) {
  if (active >= 16) await new Promise((r) => waiting.push(r));
  active++;
  try {
    return await fn();
  } finally {
    active--;
    const next = waiting.shift();
    if (next) next();
  }
}

async function esi(pathname, init = {}) {
  return limited(async () => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const res = await fetch(ESI + pathname, {
          ...init,
          headers: { "User-Agent": USER_AGENT, Accept: "application/json", ...(init.headers || {}) },
        });
        if (res.ok) return await res.json();
        const body = await res.text();
        lastErr = new Error(`ESI ${res.status} on ${pathname}: ${body.slice(0, 200)}`);
        lastErr.status = res.status;
        if (res.status < 500 && res.status !== 420 && res.status !== 429) throw lastErr;
        if (res.status === 420 || res.status === 429) await sleep(10000);
      } catch (err) {
        lastErr = err;
        if (err.status && err.status < 500 && err.status !== 420 && err.status !== 429) throw err;
      }
      await sleep(600 * (attempt + 1));
    }
    throw lastErr;
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Dogma attributes: requiredSkillN -> requiredSkillNLevel, and the skill rank.
const REQ_ATTRS = [[182, 277], [183, 278], [184, 279], [1285, 1286], [1289, 1287], [1290, 1288]];
const RANK_ATTR = 275;

async function getGroup(id) {
  if (cache.groups[id]) return cache.groups[id];
  const g = await esi(`/universe/groups/${id}/`);
  cache.groups[id] = { name: g.name, cat: g.category_id, types: g.category_id === 16 ? g.types : undefined };
  saveCacheSoon();
  return cache.groups[id];
}

/** Type record: { n: name, g: groupId, c: categoryId, p: [[skillId, level]], r: rank, pub } */
async function getType(id) {
  if (cache.types[id]) return cache.types[id];
  const t = await esi(`/universe/types/${id}/`);
  const attrs = new Map((t.dogma_attributes || []).map((a) => [a.attribute_id, a.value]));
  const p = [];
  for (const [skillAttr, levelAttr] of REQ_ATTRS) {
    const skill = attrs.get(skillAttr);
    const level = attrs.get(levelAttr);
    if (skill && level) p.push([Math.round(skill), Math.round(level)]);
  }
  const group = await getGroup(t.group_id);
  const rec = { n: t.name, g: t.group_id, c: group.cat, p, pub: !!t.published };
  if (attrs.has(RANK_ATTR)) rec.r = attrs.get(RANK_ATTR);
  cache.types[id] = rec;
  saveCacheSoon();
  return rec;
}

// Skill catalogue: every published skill, loaded once in the background.
const catalog = { ready: false, done: 0, total: 0, error: null };
async function loadCatalog() {
  try {
    catalog.error = null;
    if (!cache.skillIds) {
      const cat = await esi("/universe/categories/16/");
      const groups = await Promise.all(cat.groups.map(getGroup));
      cache.skillIds = groups.flatMap((g) => g.types || []);
      saveCacheSoon();
    }
    catalog.total = cache.skillIds.length;
    catalog.done = 0;
    await Promise.all(
      cache.skillIds.map(async (id) => {
        await getType(id);
        catalog.done++;
      }),
    );
    catalog.ready = true;
    loadRelated();
  } catch (err) {
    catalog.error = String(err.message || err);
    console.error("Skill catalogue load failed:", catalog.error);
  }
}

// Optional ("related") skills: which skills improve which modules. ESI lists each skill's effects but not
// the group or skill an effect targets, so the effect details come from EVE Ref's public reference data.
// Loaded once in the background and cached: { skillId: [["g", groupId] | ["s", skillId] | ["ship", 0]] }.
const REF_DATA = "https://ref-data.everef.net";
const related = { ready: false, loading: false, done: 0, total: 0, error: null };
async function refJson(pathname) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const res = await fetch(REF_DATA + pathname, { headers: { "User-Agent": USER_AGENT, Accept: "application/json" } });
      if (res.ok) return await res.json();
      if (res.status === 404) return {};
      lastErr = new Error(`EVE Ref ${res.status} on ${pathname}`);
    } catch (err) {
      lastErr = err;
    }
    await sleep(800 * (attempt + 1));
  }
  throw lastErr;
}
function modifierTarget(m) {
  if (m.domain === "itemID") return null; // changes the skill itself
  if (m.func === "LocationGroupModifier") return m.group_id ? ["g", m.group_id] : null;
  if (m.func === "LocationRequiredSkillModifier" || m.func === "OwnerRequiredSkillModifier") return m.skill_type_id ? ["s", m.skill_type_id] : null;
  if ((m.func === "ItemModifier" || m.func === "LocationModifier") && m.domain === "shipID") return ["ship", 0];
  return null;
}
async function loadRelated() {
  if (related.loading || related.ready) return;
  if (cache.related && cache.related.v === 1) { related.ready = true; return; }
  if (!catalog.ready) return;
  related.loading = true;
  try {
    related.error = null;
    const ids = cache.skillIds.filter((id) => cache.types[id] && cache.types[id].pub);
    related.total = ids.length;
    related.done = 0;
    const effects = new Map(); // effect id -> promise of targets
    const effect = (id) => {
      if (!effects.has(id)) effects.set(id, limited(() => refJson(`/dogma_effects/${id}`)).then((e) => (e.modifiers || []).map(modifierTarget).filter(Boolean)));
      return effects.get(id);
    };
    const skills = {};
    await Promise.all(ids.map(async (id) => {
      const t = await esi(`/universe/types/${id}/`);
      const targets = (await Promise.all((t.dogma_effects || []).map((e) => effect(e.effect_id)))).flat();
      const uniq = [...new Set(targets.map((x) => x.join(":")))].map((x) => [x.split(":")[0], Number(x.split(":")[1])]);
      if (uniq.length) skills[id] = uniq;
      related.done++;
    }));
    cache.related = { v: 1, skills };
    saveCacheSoon();
    related.ready = true;
  } catch (err) {
    related.error = String(err.message || err);
    console.error("Optional-skill data load failed:", related.error);
  }
  related.loading = false;
}

/** Skills that improve the fitted items without being required: [{ id, by: [item names], general }] or null while loading. */
const SHIP_COMMAND_GROUP = 257; // ship-class skills: only bonus their own hulls, and those are already required
const GENERAL_KEEP = new Set(["Spaceship Command", "Evasive Maneuvering"]);
const GENERAL_DROP = new Set(["Cloning Facility Operation", "Research Project Management", "Survey", "Fighter Hangar Management", "Capital Jump Portal Generation"]);
function relatedSkills(items, requiredIds) {
  if (!related.ready) { loadRelated(); return null; }
  const jumpCapable = [...requiredIds].some((id) => cache.types[id] && cache.types[id].n === "Jump Drive Operation");
  const fitted = items.filter((i) => i.kind !== "hull");
  const out = [];
  for (const [sid, targets] of Object.entries(cache.related.skills)) {
    const by = new Set();
    let ship = false;
    for (const [kind, key] of targets) {
      if (kind === "ship") ship = true;
      else for (const it of fitted) {
        if (kind === "g" ? cache.types[it.id].g === key : it.req.some(([r]) => r === key)) by.add(it.name);
      }
    }
    if (!by.size && ship) {
      const t = cache.types[sid];
      if (!t || GENERAL_DROP.has(t.n)) continue;
      if (t.g === SHIP_COMMAND_GROUP && !GENERAL_KEEP.has(t.n)) continue;
      if (/^Jump /.test(t.n) && !jumpCapable) continue;
    }
    if (by.size || ship) out.push({ id: Number(sid), by: [...by], general: !by.size });
  }
  return out;
}

function skillCatalog() {
  const skills = {};
  const groups = {};
  for (const id of cache.skillIds || []) {
    const t = cache.types[id];
    if (!t || !t.pub) continue;
    skills[id] = { n: t.n, g: t.g, r: t.r || 1, p: t.p };
    if (cache.groups[t.g]) groups[t.g] = cache.groups[t.g].name;
  }
  return { skills, groups };
}

async function resolveNames(names) {
  const unknown = [...new Set(names.map((n) => n.toLowerCase()))].filter((n) => !(n in cache.names));
  for (let i = 0; i < unknown.length; i += 400) {
    const chunk = unknown.slice(i, i + 400);
    const res = await esi("/universe/ids/", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(chunk),
    });
    const found = new Map((res.inventory_types || []).map((t) => [t.name.toLowerCase(), t.id]));
    for (const n of chunk) cache.names[n] = found.get(n) ?? null;
  }
  if (unknown.length) saveCacheSoon();
}
const idOf = (name) => cache.names[name.toLowerCase()] ?? null;

// ------------------------------------------------------------ fit parsing --

const CATEGORY_KIND = { 6: "hull", 7: "module", 32: "module", 8: "charge", 18: "drone", 87: "drone", 20: "implant" };

/** Accepts EFT blocks, multibuy lists ("Item x3", "Item<TAB>3") or bare item names. */
async function checkFit(text) {
  const lines = String(text).split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let ship = null;
  let fitName = null;
  const entries = []; // { raw, full, parts, qty }
  for (const line of lines) {
    const header = line.match(/^\[([^,\]]+),\s*(.*)\]$/);
    if (header) {
      if (!ship) {
        ship = header[1].trim();
        fitName = header[2].trim();
      }
      continue;
    }
    if (/^\[.*\]$/.test(line)) continue; // [Empty High slot] etc.
    let name = line.replace(/\s+\/offline$/i, "");
    let qty = 1;
    const tab = name.split("\t");
    if (tab.length > 1) {
      name = tab[0].trim();
      const n = parseInt(tab[1].replace(/[,.\s]/g, ""), 10);
      if (n > 0) qty = n;
    }
    const x = name.match(/^(.*?)\s+x\s?(\d+)$/i);
    if (x) {
      name = x[1].trim();
      qty = parseInt(x[2], 10);
    }
    name = name.replace(/[,\s]+$/, "");
    if (!name) continue;
    // "Module, Charge" — some tools write it without the space after the comma.
    const comma = name.indexOf(",");
    const parts = comma > 0 && name.slice(comma + 1).trim() ? [name.slice(0, comma).trim(), name.slice(comma + 1).trim()] : null;
    entries.push({ raw: line, full: name, parts, qty });
  }

  const names = entries.flatMap((e) => [e.full, ...(e.parts || [])]);
  if (ship) names.push(ship);
  await resolveNames(names);

  const byId = new Map();
  const unresolved = [];
  const add = (id, qty, forceKind) => {
    const item = byId.get(id) || { id, qty: 0, forceKind };
    item.qty += qty;
    byId.set(id, item);
  };
  if (ship) {
    const id = idOf(ship);
    if (id) add(id, 1, "hull");
    else unresolved.push(ship);
  }
  for (const e of entries) {
    const full = idOf(e.full);
    if (full) add(full, e.qty);
    else if (e.parts && e.parts.some((p) => idOf(p))) {
      for (const p of e.parts) {
        const id = idOf(p);
        if (id) add(id, e.qty);
        else unresolved.push(p);
      }
    } else unresolved.push(e.full);
  }

  const items = await Promise.all(
    [...byId.values()].map(async (it) => {
      const t = await getType(it.id);
      return { id: it.id, name: t.n, qty: it.qty, kind: it.forceKind || CATEGORY_KIND[t.c] || "other", req: t.p };
    }),
  );
  // No header: treat a lone ship in the list as the hull.
  const hull = items.find((i) => i.kind === "hull");
  if (!ship && hull) ship = hull.name;

  // Make sure every referenced skill (and its prerequisites) is known to the client.
  const extraSkills = {};
  const seen = new Set();
  const walk = async (id) => {
    if (seen.has(id)) return;
    seen.add(id);
    const t = await getType(id);
    extraSkills[id] = { n: t.n, g: t.g, r: t.r || 1, p: t.p };
    await Promise.all(t.p.map(([pid]) => walk(pid)));
  };
  await Promise.all(items.flatMap((i) => i.req.map(([id]) => walk(id))));
  const rel = relatedSkills(items, new Set(seen));
  if (rel) await Promise.all(rel.map((x) => walk(x.id)));

  const order = { hull: 0, module: 1, drone: 2, charge: 3, implant: 4, other: 5 };
  items.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name));
  const hullType = hull && cache.types[hull.id];
  const shipClass = hullType && cache.groups[hullType.g] ? cache.groups[hullType.g].name : null;
  return { ship, shipClass, fitName, items, unresolved: [...new Set(unresolved)], skills: extraSkills,
    related: rel, relatedState: { done: related.done, total: related.total, error: related.error } };
}

// -------------------------------------------------------------------- SSO --

const pendingLogins = new Map(); // state -> { verifier, at }
const b64url = (buf) => Buffer.from(buf).toString("base64url");

function loginUrl() {
  const state = b64url(crypto.randomBytes(16));
  const verifier = b64url(crypto.randomBytes(32));
  pendingLogins.set(state, { verifier, at: Date.now() });
  for (const [k, v] of pendingLogins) if (Date.now() - v.at > 15 * 60e3) pendingLogins.delete(k);
  const q = new URLSearchParams({
    response_type: "code",
    redirect_uri: CALLBACK_URL,
    client_id: config.clientId,
    scope: SCOPES,
    state,
    code_challenge: b64url(crypto.createHash("sha256").update(verifier).digest()),
    code_challenge_method: "S256",
  });
  return `${SSO_AUTHORIZE}?${q}`;
}

async function tokenRequest(params) {
  const res = await fetch(SSO_TOKEN, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "User-Agent": USER_AGENT },
    body: new URLSearchParams({ ...params, client_id: config.clientId }),
  });
  const body = await res.text();
  if (!res.ok) {
    const err = new Error(`SSO ${res.status}: ${body.slice(0, 200)}`);
    err.status = res.status;
    throw err;
  }
  return JSON.parse(body);
}

function applyTokens(ch, tokens) {
  ch.accessToken = tokens.access_token;
  if (tokens.refresh_token) ch.refreshToken = tokens.refresh_token;
  ch.expires = Date.now() + (tokens.expires_in || 1200) * 1000;
}

async function completeLogin(code, state) {
  const pending = pendingLogins.get(state);
  if (!pending) throw new Error("Login expired or state mismatch — start again.");
  pendingLogins.delete(state);
  const tokens = await tokenRequest({ grant_type: "authorization_code", code, code_verifier: pending.verifier });
  // The token came straight from CCP over TLS, so decoding (not verifying) the JWT is enough.
  const claims = JSON.parse(Buffer.from(tokens.access_token.split(".")[1], "base64url").toString("utf8"));
  const id = Number(String(claims.sub).split(":").pop());
  if (!id) throw new Error("Could not read character id from token.");
  let ch = characters.find((c) => c.id === id);
  if (!ch) {
    ch = { id, account: "" };
    characters.push(ch);
  }
  ch.name = claims.name;
  applyTokens(ch, tokens);
  saveCharacters();
  await refreshSkills(ch);
  return ch;
}

async function accessToken(ch) {
  if (ch.accessToken && ch.expires - Date.now() > 60e3) return ch.accessToken;
  if (!ch.refreshToken) throw new Error("No token — log this character in again.");
  const tokens = await tokenRequest({ grant_type: "refresh_token", refresh_token: ch.refreshToken });
  applyTokens(ch, tokens);
  saveCharacters();
  return ch.accessToken;
}

async function refreshSkills(ch) {
  try {
    const token = await accessToken(ch);
    const data = await esi(`/characters/${ch.id}/skills/`, { headers: { Authorization: `Bearer ${token}` } });
    ch.skills = {};
    for (const s of data.skills || []) {
      ch.skills[s.skill_id] = [s.trained_skill_level, s.active_skill_level, s.skillpoints_in_skill];
    }
    ch.totalSp = data.total_sp || 0;
    ch.unallocatedSp = data.unallocated_sp || 0;
    // Skill queue: only if this character's login granted the scope (null = not granted).
    const claims = JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8"));
    const granted = [].concat(claims.scp || []);
    if (granted.includes(QUEUE_SCOPE)) {
      const queue = await esi(`/characters/${ch.id}/skillqueue/`, { headers: { Authorization: `Bearer ${token}` } });
      const ms = (d) => (d ? Date.parse(d) : null);
      ch.queue = queue
        .sort((a, b) => a.queue_position - b.queue_position)
        .map((q) => [q.skill_id, q.finished_level, ms(q.start_date), ms(q.finish_date)]);
    } else ch.queue = null;
    ch.fetchedAt = Date.now();
    ch.error = null;
  } catch (err) {
    ch.error = String(err.message || err);
  }
  saveCharacters();
}

// ------------------------------------------------------------------- HTTP --

function publicState() {
  return {
    configured: !!config.clientId,
    clientId: config.clientId,
    callbackUrl: CALLBACK_URL,
    scopes: SCOPES,
    catalog,
    fits,
    ...skillCatalog(),
    characters: characters.map((c) => ({
      id: c.id,
      name: c.name,
      account: c.account || "",
      totalSp: c.totalSp || 0,
      unallocatedSp: c.unallocatedSp || 0,
      fetchedAt: c.fetchedAt || null,
      error: c.error || null,
      skills: c.skills || {},
      queue: c.queue === undefined ? null : c.queue,
    })),
  };
}

function send(res, status, body, headers = {}) {
  const isJson = typeof body !== "string" && !Buffer.isBuffer(body);
  res.writeHead(status, {
    "Content-Type": isJson ? "application/json" : "text/html; charset=utf-8",
    "Cache-Control": "no-store",
    ...headers,
  });
  res.end(isJson ? JSON.stringify(body) : body);
}

async function readJson(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 5e6) throw new Error("Body too large");
    chunks.push(c);
  }
  return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};
}

const ALLOWED_HOSTS = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`]);

const server = http.createServer(async (req, res) => {
  try {
    // Local-only tool: refuse other hosts (DNS rebinding) and cross-site writes.
    if (!ALLOWED_HOSTS.has(req.headers.host)) return send(res, 403, { error: "Bad host" });
    const url = new URL(req.url, ORIGIN);
    const route = `${req.method} ${url.pathname}`;
    if (req.method !== "GET") {
      const origin = req.headers.origin;
      if (origin && !ALLOWED_HOSTS.has(origin.replace(/^http:\/\//, ""))) return send(res, 403, { error: "Bad origin" });
      if (!String(req.headers["content-type"] || "").includes("application/json")) {
        return send(res, 415, { error: "JSON only" });
      }
    }

    if (route === "GET /") return send(res, 200, fs.readFileSync(path.join(__dirname, "index.html")));
    if (route === "GET /api/state") return send(res, 200, publicState());

    if (route === "POST /api/config") {
      const body = await readJson(req);
      config.clientId = String(body.clientId || "").trim();
      saveJson("config.json", config);
      return send(res, 200, { ok: true });
    }

    if (route === "GET /login") {
      if (!config.clientId) return send(res, 302, "", { Location: "/#characters" });
      return send(res, 302, "", { Location: loginUrl() });
    }

    if (route === "GET /callback") {
      const err = url.searchParams.get("error");
      try {
        if (err) throw new Error(err);
        const ch = await completeLogin(url.searchParams.get("code"), url.searchParams.get("state"));
        return send(res, 302, "", { Location: `/?added=${encodeURIComponent(ch.name)}#characters` });
      } catch (e) {
        console.error("Login failed:", e.message);
        return send(res, 302, "", { Location: `/?login_error=${encodeURIComponent(e.message)}#characters` });
      }
    }

    if (route === "POST /api/refresh") {
      const body = await readJson(req);
      const targets = body.id ? characters.filter((c) => c.id === body.id) : characters;
      await Promise.all(targets.map(refreshSkills));
      if (!catalog.ready) loadCatalog();
      return send(res, 200, publicState());
    }

    if (route === "POST /api/character") {
      const body = await readJson(req);
      const ch = characters.find((c) => c.id === body.id);
      if (!ch) return send(res, 404, { error: "Unknown character" });
      if (body.remove) characters = characters.filter((c) => c !== ch);
      else ch.account = String(body.account || "").trim().slice(0, 40);
      saveCharacters();
      return send(res, 200, { ok: true });
    }

    if (route === "POST /api/check") {
      const body = await readJson(req);
      return send(res, 200, await checkFit(body.text || ""));
    }

    // Ship name -> ship class (e.g. "Gila" -> "Cruiser"), for grouping saved fits.
    if (route === "POST /api/fits") {
      const body = await readJson(req);
      if (!Array.isArray(body.fits)) return send(res, 400, { error: "fits must be a list" });
      const str = (v, max) => (typeof v === "string" ? v.slice(0, max) : "");
      fits = body.fits.slice(0, 2000)
        .map((f) => ({ name: str(f && f.name, 200), text: str(f && f.text, 20000), ship: str(f && f.ship, 100), cls: str(f && f.cls, 100) }))
        .filter((f) => f.name && f.text);
      saveJson("fits.json", fits);
      return send(res, 200, { fits });
    }

    if (route === "POST /api/classes") {
      const body = await readJson(req);
      const names = (body.names || []).map(String).slice(0, 300);
      await resolveNames(names);
      const out = {};
      for (const n of names) {
        const id = idOf(n);
        if (!id) continue;
        const t = await getType(id);
        out[n] = (await getGroup(t.g)).name;
      }
      return send(res, 200, out);
    }

    return send(res, 404, { error: "Not found" });
  } catch (err) {
    console.error(err);
    send(res, 500, { error: String(err.message || err) });
  }
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`EVE Fit Check running at ${ORIGIN}`);
  loadCatalog();
});
