import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import worker from "../src/index.ts";

class LocalD1 {
  db = new DatabaseSync(":memory:");
  constructor() {
    for (const migration of ["0000_initial.sql", "0001_auth_attempts.sql", "0002_photo_sharing_columns.sql"]) {
      this.db.exec(readFileSync(new URL("../migrations/" + migration, import.meta.url), "utf8"));
    }
  }
  prepare(sql) {
    let values = [];
    const statement = this.db.prepare(sql);
    const wrapper = {
      bind(...args) { values = args; return wrapper; },
      async first() { return statement.get(...values) || null; },
      async all() { return { results: statement.all(...values) }; },
      async run() { return statement.run(...values); }
    };
    return wrapper;
  }
  async batch(statements) { for (const statement of statements) await statement.run(); }
}

class LocalR2 {
  objects = new Map();
  async put(key, bytes, options) { this.objects.set(key, { bytes: new Uint8Array(bytes), options }); }
  async get(key) {
    const saved = this.objects.get(key); if (!saved) return null;
    return { size: saved.bytes.length, body: new ReadableStream({ start(controller) { controller.enqueue(saved.bytes); controller.close(); } }) };
  }
  async delete(keys) { for (const key of Array.isArray(keys) ? keys : [keys]) this.objects.delete(key); }
}

const env = { PHOTO_DB: new LocalD1(), PHOTO_BUCKET: new LocalR2(), ADMIN_PASSWORD: crypto.randomUUID() + crypto.randomUUID(), SESSION_SECRET: crypto.randomUUID() + crypto.randomUUID() + crypto.randomUUID(), SITE_ORIGIN: "https://tommymargarita.com" };
const origin = { Origin: env.SITE_ORIGIN };
async function call(path, { method = "GET", body, headers = {}, cookie } = {}) {
  const requestHeaders = new Headers({ ...origin, ...headers });
  if (cookie) requestHeaders.set("Cookie", cookie);
  const request = new Request("https://photos-api.tommymargarita.com" + path, { method, headers: requestHeaders, body });
  return worker.fetch(request, env);
}
function sessionCookie(response) { return response.headers.get("Set-Cookie").split(";", 1)[0]; }

test("photo API protects album data and preserves upload bytes through download and ZIP source reads", async () => {
  const loginFail = await call("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "wrong" }) });
  assert.equal(loginFail.status, 401);
  const login = await call("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) });
  assert.equal(login.status, 200);
  const adminCookie = sessionCookie(login, "tm_admin_session");

  const create = await call("/api/admin/albums", { method: "POST", cookie: adminCookie, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: "Summer Lake Day", description: "A test album", password: "family-album-password" }) });
  assert.equal(create.status, 201);
  const album = await create.json();
  assert.match(album.slug, /^summer-lake-day-[a-f0-9]{6}$/);

  const listing = await (await call("/api/albums")).json();
  assert.equal(listing.length, 1);
  assert.equal("photos" in listing[0], false);
  assert.equal("password_hash" in listing[0], false);

  const locked = await call("/api/albums/" + album.slug);
  assert.equal(locked.status, 401);
  const badUnlock = await call("/api/albums/" + album.slug + "/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "nope" }) });
  assert.equal(badUnlock.status, 401);
  const unlock = await call("/api/albums/" + album.slug + "/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "family-album-password" }) });
  assert.equal(unlock.status, 200);
  const albumCookie = sessionCookie(unlock, "tm_album_session");

  const original = Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10, 42, 13, 10, 3]);
  const upload = await call("/api/admin/albums/" + album.id + "/photos", { method: "PUT", cookie: adminCookie, headers: { "X-File-Name": encodeURIComponent("lake-photo.png"), "X-File-Size": String(original.byteLength), "Content-Type": "image/png" }, body: original });
  assert.equal(upload.status, 201);
  const photo = await upload.json();

  const albumData = await (await call("/api/albums/" + album.slug, { cookie: albumCookie })).json();
  assert.equal(albumData.photos.length, 1);
  const denied = await call("/api/albums/" + album.slug + "/photos/" + photo.id);
  assert.equal(denied.status, 401);

  const download = await call("/api/albums/" + album.slug + "/photos/" + photo.id + "?download=1", { cookie: albumCookie });
  assert.equal(download.status, 200);
  assert.equal(download.headers.get("Content-Disposition").includes("attachment"), true);
  assert.deepEqual(new Uint8Array(await download.arrayBuffer()), original);

  const zipDenied = await call("/api/albums/" + album.slug + "/download.zip");
  assert.equal(zipDenied.status, 401);
  const zipResponse = await call("/api/albums/" + album.slug + "/download.zip", { cookie: albumCookie });
  assert.equal(zipResponse.status, 200);
  assert.equal(zipResponse.headers.get("Content-Type"), "application/zip");
  const zipBytes = new Uint8Array(await zipResponse.arrayBuffer()); const zipView = new DataView(zipBytes.buffer);
  assert.equal(zipView.getUint32(0, true), 0x04034b50);
  assert.equal(zipView.getUint16(6, true), 0x0808);
  const nameLength = zipView.getUint16(26, true); const dataStart = 30 + nameLength;
  assert.deepEqual(zipBytes.slice(dataStart, dataStart + original.length), original);
  assert.equal(zipView.getUint32(dataStart + original.length, true), 0x08074b50);
  assert.equal(zipView.getUint32(zipBytes.length - 22, true), 0x06054b50);

  const audited = env.PHOTO_DB.db.prepare("SELECT action FROM admin_audit_log ORDER BY rowid").all().map((row) => row.action);
  assert.deepEqual(audited, ["create_album", "upload_photo"]);
  const remove = await call("/api/admin/albums/" + album.id + "/photos/" + photo.id, { method: "DELETE", cookie: adminCookie });
  assert.equal(remove.status, 200);
  assert.equal(env.PHOTO_BUCKET.objects.size, 0);
  const empty = await (await call("/api/albums/" + album.slug, { cookie: albumCookie })).json();
  assert.equal(empty.photos.length, 0);
  const edit = await call("/api/admin/albums/" + album.id, { method: "PATCH", cookie: adminCookie, headers: { "Content-Type": "application/json" }, body: JSON.stringify({ title: album.title, description: album.description, password: "new-family-password" }) });
  assert.equal(edit.status, 200);
  const revoked = await call("/api/albums/" + album.slug, { cookie: albumCookie });
  assert.equal(revoked.status, 401);
  const newUnlock = await call("/api/albums/" + album.slug + "/unlock", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ password: "new-family-password" }) });
  assert.equal(newUnlock.status, 200);
});

test("API applies credentialed CORS only to the configured site origin", async () => {
  const allowed = await call("/api/albums");
  assert.equal(allowed.headers.get("Access-Control-Allow-Origin"), env.SITE_ORIGIN);
  const denied = await worker.fetch(new Request("https://photos-api.tommymargarita.com/api/albums", { headers: { Origin: "https://not-tommymargarita.example" } }), env);
  assert.equal(denied.status, 403);
  const originlessMutation = await worker.fetch(new Request("https://photos-api.tommymargarita.com/api/admin/login", { method: "POST", body: "{}" }), env);
  assert.equal(originlessMutation.status, 403);
});

test("admin login rate limit is shared and blocks the first attempt over the limit", async () => {
  const ip = "192.0.2.44";
  for (let attempt = 1; attempt <= 12; attempt++) {
    const response = await call("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify({ password: "incorrect-password" }) });
    assert.equal(response.status, 401, "attempt " + attempt + " should be checked normally");
  }
  const blocked = await call("/api/admin/login", { method: "POST", headers: { "Content-Type": "application/json", "CF-Connecting-IP": ip }, body: JSON.stringify({ password: env.ADMIN_PASSWORD }) });
  assert.equal(blocked.status, 429);
});

test("D1 migrations create the local schema and preserve existing tables on reapply", () => {
  const db = new DatabaseSync(":memory:");
  const initial = readFileSync(new URL("../migrations/0000_initial.sql", import.meta.url), "utf8");
  const additional = readFileSync(new URL("../migrations/0001_auth_attempts.sql", import.meta.url), "utf8");
  const compatibility = readFileSync(new URL("../migrations/0002_photo_sharing_columns.sql", import.meta.url), "utf8");
  db.exec(initial); db.exec(additional);
  db.exec("INSERT INTO albums (id, slug, title, password_hash, created_at) VALUES ('a1', 'test', 'Test album', 'hash', '2026-01-01T00:00:00Z')");
  db.exec("INSERT INTO photos (id, album_id, filename, object_key, content_type, file_size, uploaded_at) VALUES ('p1', 'a1', 'original.jpg', 'albums/a1/p1/original.jpg', 'image/jpeg', 123, '2026-01-01T00:00:00Z')");
  db.exec(compatibility);
  db.exec(initial); db.exec(additional);
  const names = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map((row) => row.name);
  assert.deepEqual(names, ["admin_audit_log", "albums", "auth_attempts", "photos"]);
  assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE type='index' AND name='idx_photos_album_id'").get().name, "idx_photos_album_id");
  const migratedPhoto = db.prepare("SELECT original_filename, byte_size FROM photos WHERE id='p1'").get();
  assert.equal(migratedPhoto.original_filename, "original.jpg");
  assert.equal(migratedPhoto.byte_size, 123);
  assert.equal(db.prepare("SELECT updated_at FROM albums WHERE id='a1'").get().updated_at, "2026-01-01T00:00:00Z");
});

