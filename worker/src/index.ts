interface Env {
  PHOTO_BUCKET: R2Bucket;
  PHOTO_DB: D1Database;
  ADMIN_PASSWORD: string;
  SESSION_SECRET: string;
  SITE_ORIGIN: string;
}

const SESSION_SECONDS = 8 * 60 * 60;
const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
// Cloudflare Workers rejects PBKDF2 derivations above 100,000 iterations.
const PBKDF2_ITERATIONS = 100_000;
const enc = new TextEncoder();

function json(data: unknown, status = 200, headers: HeadersInit = {}) {
  return new Response(JSON.stringify(data), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", ...headers } });
}

function cors(request: Request, env: Env): Headers {
  const headers = new Headers({ "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS", "Access-Control-Allow-Headers": "Content-Type, X-File-Name, X-File-Size", "Access-Control-Allow-Credentials": "true", "Access-Control-Max-Age": "600", "Vary": "Origin" });
  const origin = request.headers.get("Origin");
  const allowed = new Set([env.SITE_ORIGIN, "https://www.tommymargarita.com"].filter(Boolean));
  if (origin && allowed.has(origin)) headers.set("Access-Control-Allow-Origin", origin);
  return headers;
}

function withCors(response: Response, headers: Headers): Response {
  const merged = new Headers(response.headers); headers.forEach((value, key) => merged.set(key, value));
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers: merged });
}

function isAllowedOrigin(request: Request, env: Env): boolean {
  const origin = request.headers.get("Origin");
  if (!origin) return ["GET", "HEAD"].includes(request.method);
  return origin === env.SITE_ORIGIN || origin === "https://www.tommymargarita.com";
}

async function hmac(secret: string, value: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", key, enc.encode(value)));
}

function b64url(bytes: Uint8Array): string {
  let binary = ""; for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/=/g, "").replace(/\+/g, "-").replace(/\//g, "_");
}

function fromB64url(value: string): Uint8Array {
  const normal = value.replace(/-/g, "+").replace(/_/g, "/");
  const binary = atob(normal + "=".repeat((4 - normal.length % 4) % 4));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

async function sessionToken(env: Env, payload: Record<string, string | number>): Promise<string> {
  const body = b64url(enc.encode(JSON.stringify(payload)));
  return body + "." + b64url(await hmac(env.SESSION_SECRET, body));
}

async function readSession(request: Request, env: Env, type: string, id?: string, version?: string): Promise<boolean> {
  const cookie = request.headers.get("Cookie") || "";
  const cookieName = type === "admin" ? "tm_admin_session" : "tm_album_session";
  const token = cookie.split(";").map((part) => part.trim()).find((part) => part.startsWith(cookieName + "="))?.slice(cookieName.length + 1);
  if (!token) return false;
  const [body, signature] = token.split("."); if (!body || !signature) return false;
  try {
    const expected = await hmac(env.SESSION_SECRET, body);
    const actual = fromB64url(signature);
    if (expected.length !== actual.length) return false;
    let difference = 0; for (let i = 0; i < expected.length; i++) difference |= expected[i] ^ actual[i];
    if (difference) return false;
    const payload = JSON.parse(new TextDecoder().decode(fromB64url(body)));
    return payload.type === type && (!id || payload.id === id) && (version === undefined || payload.version === version) && Number(payload.exp) > Math.floor(Date.now() / 1000);
  } catch { return false; }
}

function sessionCookie(token: string, name: string, maxAge = SESSION_SECONDS): string {
  return `${name}=${token}; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=${maxAge}`;
}

async function derivePassword(password: string, salt: Uint8Array): Promise<string> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), { name: "PBKDF2" }, false, ["deriveBits"]);
  const saltBuffer = new ArrayBuffer(salt.byteLength); new Uint8Array(saltBuffer).set(salt);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: saltBuffer, iterations: PBKDF2_ITERATIONS, hash: "SHA-256" }, key, 256);
  return b64url(new Uint8Array(bits));
}

async function constantEqual(left: string, right: string): Promise<boolean> {
  const a = await crypto.subtle.digest("SHA-256", enc.encode(left)); const b = await crypto.subtle.digest("SHA-256", enc.encode(right));
  const av = new Uint8Array(a), bv = new Uint8Array(b); let difference = 0;
  for (let i = 0; i < av.length; i++) difference |= av[i] ^ bv[i];
  return difference === 0;
}

async function rateKey(env: Env, request: Request, scope: string): Promise<string> {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  return b64url(await hmac(env.SESSION_SECRET, scope + ":" + ip));
}

async function allowedAttempt(env: Env, key: string, limit: number): Promise<boolean> {
  const now = Math.floor(Date.now() / 1000); const windowStart = now - 900;
  const row = await env.PHOTO_DB.prepare(`INSERT INTO auth_attempts (key, window_started, attempts) VALUES (?, ?, 1)
    ON CONFLICT(key) DO UPDATE SET
      attempts = CASE WHEN auth_attempts.window_started <= ? THEN 1 ELSE auth_attempts.attempts + 1 END,
      window_started = CASE WHEN auth_attempts.window_started <= ? THEN excluded.window_started ELSE auth_attempts.window_started END
    RETURNING attempts`).bind(key, now, windowStart, windowStart).first<{ attempts: number }>();
  return Number(row?.attempts || 0) <= limit;
}

function safeFilename(raw: string): string {
  const base = raw.split(/[\\/]/).pop() || "photo";
  return base.replace(/[\u0000-\u001f\u007f"<>:|?*]/g, "_").trim().slice(0, 180) || "photo";
}

function slugify(value: string): string {
  return value.normalize("NFKD").replace(/[\u0300-\u036f]/g, "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 64) || "album";
}

function validAlbumSlug(slug: string): boolean { return /^[a-z0-9][a-z0-9-]{0,79}$/.test(slug); }

function detectImage(bytes: Uint8Array, ext: string): string | null {
  if (ext === "jpg" || ext === "jpeg") return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[bytes.length - 2] === 0xff && bytes[bytes.length - 1] === 0xd9 ? "image/jpeg" : null;
  if (ext === "png") return bytes.length > 8 && [137,80,78,71,13,10,26,10].every((v, i) => bytes[i] === v) ? "image/png" : null;
  if (ext === "webp") return bytes.length > 12 && String.fromCharCode(...bytes.slice(0, 4)) === "RIFF" && String.fromCharCode(...bytes.slice(8, 12)) === "WEBP" ? "image/webp" : null;
  if (["heic", "heif"].includes(ext)) {
    if (bytes.length < 12 || String.fromCharCode(...bytes.slice(4, 8)) !== "ftyp") return null;
    const brands = String.fromCharCode(...bytes.slice(8, Math.min(bytes.length, 32)));
    return /hei[cfmx]|mif1|msf1/.test(brands) ? (ext === "heic" ? "image/heic" : "image/heif") : null;
  }
  if (ext === "dng") {
    const little = bytes[0] === 0x49 && bytes[1] === 0x49 && bytes[2] === 0x2a && bytes[3] === 0;
    const big = bytes[0] === 0x4d && bytes[1] === 0x4d && bytes[2] === 0 && bytes[3] === 0x2a;
    return little || big ? "image/x-adobe-dng" : null;
  }
  return null;
}

function contentDisposition(filename: string): string {
  const fallback = filename.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encodeURIComponent(filename)}`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) { let value = n; for (let bit = 0; bit < 8; bit++) value = (value & 1) ? (0xedb88320 ^ (value >>> 1)) : (value >>> 1); table[n] = value >>> 0; }
  return table;
})();

async function* zipChunks(env: Env, entries: Array<{ object_key: string; original_filename: string; byte_size: number; filename: string; nameBytes: Uint8Array }>, dosDate: number, setReader: (reader?: ReadableStreamDefaultReader<Uint8Array>) => void): AsyncGenerator<Uint8Array> {
  const centralParts: Uint8Array[] = []; let offset = 0;
  for (const entry of entries) {
    const object = await env.PHOTO_BUCKET.get(entry.object_key);
    if (!object || object.size !== Number(entry.byte_size)) throw new Error("An original photo is unavailable.");
    const local = new Uint8Array(30 + entry.nameBytes.length); const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true); lv.setUint16(4, 20, true); lv.setUint16(6, 0x0808, true); lv.setUint16(8, 0, true); lv.setUint16(10, 0, true); lv.setUint16(12, dosDate, true); lv.setUint32(14, 0, true); lv.setUint32(18, 0, true); lv.setUint32(22, 0, true); lv.setUint16(26, entry.nameBytes.length, true); lv.setUint16(28, 0, true); local.set(entry.nameBytes, 30);
    yield local; const localOffset = offset; offset += local.length;
    let crc = 0xffffffff; let actualSize = 0; const reader = object.body.getReader(); setReader(reader);
    try {
      while (true) {
        const part = await reader.read(); if (part.done) break;
        actualSize += part.value.length;
        for (const byte of part.value) crc = CRC32_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8);
        yield part.value; offset += part.value.length;
      }
    } finally { setReader(); reader.releaseLock(); }
    if (actualSize !== Number(entry.byte_size)) throw new Error("An original photo has an unexpected size.");
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = new Uint8Array(16); const dv = new DataView(descriptor.buffer);
    dv.setUint32(0, 0x08074b50, true); dv.setUint32(4, crc, true); dv.setUint32(8, actualSize, true); dv.setUint32(12, actualSize, true); yield descriptor; offset += descriptor.length;
    const central = new Uint8Array(46 + entry.nameBytes.length); const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true); cv.setUint16(4, 20, true); cv.setUint16(6, 20, true); cv.setUint16(8, 0x0808, true); cv.setUint16(10, 0, true); cv.setUint16(12, 0, true); cv.setUint16(14, dosDate, true); cv.setUint32(16, crc, true); cv.setUint32(20, actualSize, true); cv.setUint32(24, actualSize, true); cv.setUint16(28, entry.nameBytes.length, true); cv.setUint16(30, 0, true); cv.setUint16(32, 0, true); cv.setUint16(34, 0, true); cv.setUint16(36, 0, true); cv.setUint32(38, 0, true); cv.setUint32(42, localOffset, true); central.set(entry.nameBytes, 46); centralParts.push(central);
  }
  const centralOffset = offset; const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  for (const part of centralParts) { yield part; offset += part.length; }
  const end = new Uint8Array(22); const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true); ev.setUint16(4, 0, true); ev.setUint16(6, 0, true); ev.setUint16(8, entries.length, true); ev.setUint16(10, entries.length, true); ev.setUint32(12, centralSize, true); ev.setUint32(16, centralOffset, true); ev.setUint16(20, 0, true); yield end;
}

function zipAlbum(env: Env, slug: string, photos: Array<{ object_key: string; original_filename: string; byte_size: number }>): Response {
  if (photos.length > 65535) return json({ error: "This album has too many files for a ZIP archive." }, 413);
  const names = new Set<string>();
  const entries = photos.map((photo) => {
    let filename = safeFilename(photo.original_filename); const dot = filename.lastIndexOf("."); const stem = dot > 0 ? filename.slice(0, dot) : filename; const extension = dot > 0 ? filename.slice(dot) : "";
    let suffix = 2; while (names.has(filename.toLowerCase())) { filename = `${stem} (${suffix++})${extension}`; }
    names.add(filename.toLowerCase()); return { ...photo, filename, nameBytes: enc.encode(filename) };
  });
  const dataSize = entries.reduce((sum, entry) => sum + Number(entry.byte_size), 0);
  const overhead = entries.reduce((sum, entry) => sum + 30 + 16 + 46 + entry.nameBytes.length * 2, 22);
  if (!Number.isSafeInteger(dataSize) || dataSize + overhead >= 0xffffffff) return json({ error: "This album exceeds the ZIP32 size limit. Download the original photos individually." }, 413);

  const dosDate = (() => { const now = new Date(); return ((Math.max(1980, now.getFullYear()) - 1980) << 9) | ((now.getMonth() + 1) << 5) | now.getDate(); })();
  let activeReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const iterator = zipChunks(env, entries, dosDate, (reader) => { activeReader = reader; });
  const archive = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try { const part = await iterator.next(); if (part.done) controller.close(); else controller.enqueue(part.value); }
      catch (error) { controller.error(error); }
    },
    cancel() { if (activeReader) void activeReader.cancel(); void iterator.return(undefined); }
  });
  return new Response(archive, { headers: { "Content-Type": "application/zip", "Content-Disposition": contentDisposition(`${slug}.zip`), "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
}

async function handle(request: Request, env: Env): Promise<Response> {
  if (!env.ADMIN_PASSWORD || !env.SESSION_SECRET || env.SESSION_SECRET.length < 32) return json({ error: "Photo service is not configured." }, 503);
  const url = new URL(request.url); const path = url.pathname.replace(/\/$/, "") || "/"; const method = request.method;
  if (method === "OPTIONS") return new Response(null, { status: 204 });
  if (!isAllowedOrigin(request, env)) return json({ error: "Origin not allowed." }, 403);

  if (path === "/api/albums" && method === "GET") {
    const result = await env.PHOTO_DB.prepare("SELECT slug, title, description FROM albums ORDER BY created_at DESC").all();
    return json(result.results || []);
  }

  if (path === "/api/admin/login" && method === "POST") {
    const key = await rateKey(env, request, "admin");
    if (!await allowedAttempt(env, key, 12)) return json({ error: "Too many attempts. Try again later." }, 429);
    let body: { password?: string }; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
    const salt = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode("tommy-margarita-admin-v1:" + env.SESSION_SECRET)));
    const correct = await derivePassword(env.ADMIN_PASSWORD, salt); const submitted = typeof body.password === "string" && body.password.length <= 1024 ? await derivePassword(body.password, salt) : "invalid";
    if (!await constantEqual(correct, submitted)) return json({ error: "Sign-in failed." }, 401);
    const token = await sessionToken(env, { type: "admin", exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS });
    return json({ ok: true }, 200, { "Set-Cookie": sessionCookie(token, "tm_admin_session") });
  }
  if (path === "/api/admin/logout" && method === "POST") return json({ ok: true }, 200, { "Set-Cookie": sessionCookie("", "tm_admin_session", 0) });
  if (path.startsWith("/api/admin/")) {
    if (!await readSession(request, env, "admin")) return json({ error: "Administrator sign-in required." }, 401);
    if (path === "/api/admin/albums" && method === "GET") {
      const albums = await env.PHOTO_DB.prepare("SELECT id, slug, title, description, created_at FROM albums ORDER BY created_at DESC").all<any>();
      const allPhotos = await env.PHOTO_DB.prepare("SELECT id, album_id, original_filename, byte_size, created_at FROM photos ORDER BY created_at DESC").all<any>();
      return json((albums.results || []).map((album: any) => ({ ...album, photos: (allPhotos.results || []).filter((photo: any) => photo.album_id === album.id) })));
    }
    if (path === "/api/admin/albums" && method === "POST") {
      let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
      const title = typeof body.title === "string" ? body.title.trim() : ""; const description = typeof body.description === "string" ? body.description.trim() : ""; const password = typeof body.password === "string" ? body.password : "";
      if (!title || title.length > 120 || description.length > 1000 || password.length < 8 || password.length > 1024) return json({ error: "Enter a title, description under 1,000 characters and password of at least 8 characters." }, 400);
      const id = crypto.randomUUID(); const salt = crypto.getRandomValues(new Uint8Array(16)); const passwordHash = await derivePassword(password, salt);
      const base = slugify(title); const suffix = Array.from(crypto.getRandomValues(new Uint8Array(3)), (byte) => byte.toString(16).padStart(2, "0")).join(""); const slug = base + "-" + suffix; const now = new Date().toISOString();
      await env.PHOTO_DB.prepare("INSERT INTO albums (id, slug, title, description, password_hash, password_salt, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").bind(id, slug, title, description, passwordHash, b64url(salt), now, now).run();
      await env.PHOTO_DB.prepare("INSERT INTO admin_audit_log (id, actor, action, album_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), "admin", "create_album", id, now).run();
      return json({ id, slug, title, description, created_at: now }, 201);
    }
    const albumMatch = path.match(/^\/api\/admin\/albums\/([a-f0-9-]+)(?:\/photos(?:\/([a-f0-9-]+))?)?$/);
    if (albumMatch) {
      const albumId = albumMatch[1]; const photoId = albumMatch[2];
      const isPhotosPath = path.endsWith("/photos") || Boolean(photoId);
      const album = await env.PHOTO_DB.prepare("SELECT id FROM albums WHERE id = ?").bind(albumId).first<{ id: string }>();
      if (!album) return json({ error: "Album not found." }, 404);
      if (method === "PUT" && isPhotosPath && !photoId) return await uploadPhoto(request, env, albumId);
      if (method === "PATCH" && !isPhotosPath) {
        let body: any; try { body = await request.json(); } catch { return json({ error: "Invalid request." }, 400); }
        const title = typeof body.title === "string" ? body.title.trim() : "";
        const description = typeof body.description === "string" ? body.description.trim() : "";
        if (!title || title.length > 120 || description.length > 1000) return json({ error: "Enter a title and description under 1,000 characters." }, 400);
        if (typeof body.password === "string" && body.password.length) {
          if (body.password.length < 8 || body.password.length > 1024) return json({ error: "The album password must be at least 8 characters." }, 400);
          const salt = crypto.getRandomValues(new Uint8Array(16)); const hash = await derivePassword(body.password, salt);
          await env.PHOTO_DB.prepare("UPDATE albums SET title = ?, description = ?, password_hash = ?, password_salt = ?, updated_at = ? WHERE id = ?").bind(title, description, hash, b64url(salt), new Date().toISOString(), albumId).run();
        } else {
          await env.PHOTO_DB.prepare("UPDATE albums SET title = ?, description = ?, updated_at = ? WHERE id = ?").bind(title, description, new Date().toISOString(), albumId).run();
        }
        await env.PHOTO_DB.prepare("INSERT INTO admin_audit_log (id, actor, action, album_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), "admin", "update_album", albumId, new Date().toISOString()).run();
        return json({ ok: true });
      }
      if (method === "DELETE" && photoId) {
        const photo = await env.PHOTO_DB.prepare("SELECT object_key FROM photos WHERE id = ? AND album_id = ?").bind(photoId, albumId).first<{ object_key: string }>();
        if (!photo) return json({ error: "Photo not found." }, 404);
        await env.PHOTO_BUCKET.delete(photo.object_key);
        await env.PHOTO_DB.prepare("DELETE FROM photos WHERE id = ? AND album_id = ?").bind(photoId, albumId).run();
        await env.PHOTO_DB.prepare("INSERT INTO admin_audit_log (id, actor, action, album_id, photo_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), "admin", "delete_photo", albumId, photoId, new Date().toISOString()).run();
        return json({ ok: true });
      }
      if (method === "DELETE" && !isPhotosPath) {
        const photos = await env.PHOTO_DB.prepare("SELECT object_key FROM photos WHERE album_id = ?").bind(albumId).all<{ object_key: string }>();
        const keys = (photos.results || []).map((photo) => photo.object_key);
        for (let i = 0; i < keys.length; i += 1000) await env.PHOTO_BUCKET.delete(keys.slice(i, i + 1000));
        await env.PHOTO_DB.prepare("INSERT INTO admin_audit_log (id, actor, action, album_id, created_at) VALUES (?, ?, ?, ?, ?)").bind(crypto.randomUUID(), "admin", "delete_album", albumId, new Date().toISOString()).run();
        await env.PHOTO_DB.batch([
          env.PHOTO_DB.prepare("DELETE FROM photos WHERE album_id = ?").bind(albumId),
          env.PHOTO_DB.prepare("DELETE FROM albums WHERE id = ?").bind(albumId)
        ]);
        return json({ ok: true });
      }
    }
    return json({ error: "Not found." }, 404);
  }

  const publicMatch = path.match(/^\/api\/albums\/([a-z0-9-]+)(?:\/(unlock|download\.zip)|\/photos\/([a-f0-9-]+))?$/);
  if (publicMatch) {
    const slug = publicMatch[1]; if (!validAlbumSlug(slug)) return json({ error: "Album not found." }, 404);
    const album = await env.PHOTO_DB.prepare("SELECT id, slug, title, description, password_hash, password_salt, updated_at FROM albums WHERE slug = ?").bind(slug).first<any>();
    if (!album) return json({ error: "Album not found." }, 404);
    if (path.endsWith("/unlock") && method === "POST") {
      const key = await rateKey(env, request, "album:" + album.id);
      if (!await allowedAttempt(env, key, 10)) return json({ error: "Too many attempts. Try again later." }, 429);
      let body: { password?: string }; try { body = await request.json(); } catch { return json({ error: "Password could not be verified." }, 401); }
      const password = typeof body.password === "string" && body.password.length <= 1024 ? body.password : "invalid";
      let salt: Uint8Array; try { salt = fromB64url(album.password_salt); } catch { return json({ error: "Photo service is not configured." }, 500); }
      const submitted = await derivePassword(password, salt);
      if (!await constantEqual(submitted, album.password_hash)) return json({ error: "Password could not be verified." }, 401);
      const token = await sessionToken(env, { type: "album", id: album.id, version: album.updated_at, exp: Math.floor(Date.now() / 1000) + SESSION_SECONDS });
      const response = json({ ok: true }); response.headers.set("Set-Cookie", sessionCookie(token, "tm_album_session")); return response;
    }
    if (!await readSession(request, env, "album", album.id, album.updated_at)) return json({ error: "Album password required." }, 401);
    if (path === `/api/albums/${slug}/download.zip` && method === "GET") {
      const photos = await env.PHOTO_DB.prepare("SELECT object_key, original_filename, byte_size FROM photos WHERE album_id = ? ORDER BY created_at").bind(album.id).all<{ object_key: string; original_filename: string; byte_size: number }>();
      return zipAlbum(env, slug, photos.results || []);
    }
    if (path === `/api/albums/${slug}` && method === "GET") {
      const photos = await env.PHOTO_DB.prepare("SELECT id, original_filename AS filename, content_type, byte_size, created_at FROM photos WHERE album_id = ? ORDER BY created_at").bind(album.id).all();
      return json({ id: album.id, slug: album.slug, title: album.title, description: album.description, photos: photos.results || [] });
    }
    const photoId = publicMatch[3];
    if (photoId && method === "GET") {
      const photo = await env.PHOTO_DB.prepare("SELECT object_key, original_filename, content_type FROM photos WHERE id = ? AND album_id = ?").bind(photoId, album.id).first<any>();
      if (!photo) return json({ error: "Photo not found." }, 404);
      const object = await env.PHOTO_BUCKET.get(photo.object_key); if (!object) return json({ error: "Photo not found." }, 404);
      const disposition = url.searchParams.has("download") ? contentDisposition(photo.original_filename) : `inline; filename="${photo.original_filename.replace(/["\\\r\n]/g, "_")}"`;
      return new Response(object.body, { headers: { "Content-Type": photo.content_type, "Content-Length": String(object.size), "Content-Disposition": disposition, "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff" } });
    }
    return json({ error: "Not found." }, 404);
  }
  return json({ error: "Not found." }, 404);
}

async function uploadPhoto(request: Request, env: Env, albumId: string): Promise<Response> {
  if (!request.body) return json({ error: "Choose a photo to upload." }, 400);
  const declaredSize = Number(request.headers.get("X-File-Size"));
  if (!Number.isFinite(declaredSize) || declaredSize < 1 || declaredSize > MAX_UPLOAD_BYTES) return json({ error: "Photos must be smaller than 25 MB." }, 413);
  const filename = safeFilename(decodeURIComponent(request.headers.get("X-File-Name") || "photo"));
  const ext = filename.includes(".") ? filename.split(".").pop()!.toLowerCase() : "";
  const allowedExt = new Set(["jpg", "jpeg", "png", "webp", "heic", "heif", "dng"]);
  if (!allowedExt.has(ext)) return json({ error: "Use a JPEG, PNG, WebP, HEIC, HEIF or DNG photo." }, 415);
  const bytes = new Uint8Array(await request.arrayBuffer());
  if (bytes.length !== declaredSize || bytes.length > MAX_UPLOAD_BYTES) return json({ error: "The upload size did not match the selected file." }, 400);
  const detected = detectImage(bytes, ext); if (!detected) return json({ error: "The file does not appear to be a supported photo." }, 415);
  const id = crypto.randomUUID(); const key = `albums/${albumId}/${id}/${filename}`;
  await env.PHOTO_BUCKET.put(key, bytes, { httpMetadata: { contentType: detected }, customMetadata: { originalFilename: filename } });
  const now = new Date().toISOString();
  try {
    await env.PHOTO_DB.prepare("INSERT INTO photos (id, album_id, filename, object_key, original_filename, content_type, file_size, byte_size, uploaded_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").bind(id, albumId, filename, key, filename, detected, bytes.length, bytes.length, now, now).run();
    await env.PHOTO_DB.prepare("INSERT INTO admin_audit_log (id, actor, action, album_id, photo_id, created_at) VALUES (?, ?, ?, ?, ?, ?)").bind(crypto.randomUUID(), "admin", "upload_photo", albumId, id, now).run();
  } catch (error) { await env.PHOTO_BUCKET.delete(key); await env.PHOTO_DB.prepare("DELETE FROM photos WHERE id = ?").bind(id).run(); throw error; }
  return json({ id, filename, content_type: detected, byte_size: bytes.length }, 201);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const headers = cors(request, env);
    try { return withCors(await handle(request, env), headers); }
    catch (error) {
      console.error("Photo API request failed", error instanceof Error ? error.name : "unknown");
      return withCors(json({ error: "The photo service could not complete that request." }, 500), headers);
    }
  }
};


