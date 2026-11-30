# Tommy Margarita photo sharing

The `/photos/` pages are static GitHub Pages assets. The API is a separate Cloudflare Worker. Original photo bytes live only in the private `tommy-margarita-photos` R2 bucket; D1 stores metadata and salted PBKDF2 album password hashes.

## Current Cloudflare resources

- Worker: `black-cloud-10f9`
- R2 binding `PHOTO_BUCKET`: `tommy-margarita-photos`
- D1 binding `PHOTO_DB`: `tommy-margarita-photos-db`
- Worker secrets: `ADMIN_PASSWORD` and `SESSION_SECRET`
- Site origin: `https://tommymargarita.com`
- API hostname configured in `photos/js/config.js`: `https://photos-api.tommymargarita.com`

Do not enable public R2 access, add public bucket URLs, or put a secret in the `photos/` directory. The Worker checks album/admin sessions before every private photo read and generates object keys itself.

## Existing D1 schema and compatibility migration

I inspected the configured production database with read-only `PRAGMA table_info` and row-count queries. It currently has zero albums and zero photos. Its existing columns are:

```sql
-- albums: id, slug, title, description, password_hash, created_at
-- photos: id, album_id, filename, object_key, content_type, file_size, uploaded_at
```

The Worker needs per-album password salts and session-version timestamps, plus normalized photo filename, size, and timestamp fields. Migration `0002_photo_sharing_columns.sql` adds those fields and copies `filename`/`file_size`/`uploaded_at` into `original_filename`/`byte_size`/`created_at`; it does not drop or replace existing data. The inspected tables are empty, so there are no existing album passwords to migrate.

If albums are created before applying migration `0002`, stop and review their password hashes before continuing: old rows have no salt, so those passwords cannot be carried forward automatically.

To inspect the database again, use Cloudflare Dashboard → D1 → `tommy-margarita-photos-db` → Console:

```sql
PRAGMA table_info(albums);
PRAGMA table_info(photos);
```

After the migrations, confirm the Worker columns listed above are present and keep `idx_photos_album_id` and `idx_albums_slug`.

## Safe local setup and checks

1. The existing D1 database ID is already set in `worker/wrangler.toml`. For a clean local D1, apply migrations `0000` through `0002`; together they create the baseline schema, auth/audit tables, and photo-sharing compatibility columns.
2. From `worker/`, run `npm install` and `npm run typecheck`.
3. For local development, add `ADMIN_PASSWORD` and a random `SESSION_SECRET` of at least 32 characters to `worker/.dev.vars`. Never commit this file. Use a separate local D1 database and bucket for local tests; do not point a local development server at production photo storage.
4. Run `npm run dev` and browse `http://127.0.0.1:8787`. The Pages origin is locked down in production; for local browser testing, temporarily add the local origin to the local-only CORS allowlist and do not commit that change.
5. Test wrong and correct admin passwords, wrong and correct album passwords, upload/download byte equality (SHA-256), ZIP extraction, delete confirmation, rate limiting, and logged-out reads. Test from a phone-sized viewport and a mobile Safari device before release.

The Worker accepts JPEG, PNG, WebP, HEIC, HEIF and DNG uploads up to 25 MB each. It rejects mismatched file signatures, sets R2 `Content-Type` from the validated extension/signature pair, and does not decode or recompress photos. Whole-album ZIPs are streamed from R2 through the Worker using the ZIP stored (uncompressed) method, so photo bytes remain unchanged without buffering the whole album. ZIP32 supports up to 65,535 files and 4 GB total archive size.

## Cloudflare release steps (perform only after approving the pull request)

These steps change Cloudflare resources. No production deployment or database command is run by this repository change.

1. Confirm albums and photos are still empty before the first migration. The inspected database was empty; migration `0002` adds the required columns and backfills existing photo filename/size fields if needed.
2. In the Cloudflare dashboard, open R2 → `tommy-margarita-photos` → Settings. Confirm public access is disabled. Do not enable the S3 API public endpoint or `r2.dev` access. Check bucket lifecycle rules and make sure none expire or delete these objects automatically.
3. In the Worker dashboard, confirm `PHOTO_BUCKET` and `PHOTO_DB` point to the named resources and that `ADMIN_PASSWORD` and `SESSION_SECRET` are encrypted secrets. Use a long unique admin password and a randomly generated session secret with at least 32 bytes of entropy.
4. Configure R2 CORS for only `https://tommymargarita.com` and `https://www.tommymargarita.com`, allowing required `GET`, `PUT`, `HEAD` methods and headers only if direct R2 access is later introduced. This implementation proxies uploads and reads through the Worker, so no browser-to-R2 CORS rule is required at launch.
5. Add a Worker custom domain/route for `photos-api.tommymargarita.com`, with HTTPS enabled. Keep the bucket private; the Worker hostname is the only API entry point.
6. Apply the D1 migrations to the existing D1 database:

   ```powershell
   npx wrangler d1 migrations apply tommy-margarita-photos-db --remote
   ```

   Run it from `worker/` after the schema review. The initial migration uses `CREATE TABLE IF NOT EXISTS` so existing `albums`/`photos` are preserved; the additive migration creates `auth_attempts` and `admin_audit_log`.
7. Deploy the Worker from `worker/` using `npx wrangler deploy`, then confirm its custom domain is active. Keep secrets configured through the dashboard (or `wrangler secret put` prompts); never pass secret values as command-line arguments.
8. Open `https://tommymargarita.com/photos/` and repeat the acceptance checks from logged-out, wrong-password, album-viewer and admin sessions. Upload a test image, compare SHA-256 before/after individual download and after extracting the ZIP, then delete the test album explicitly.

## Admin and visitor behavior

- The public hub lists album titles and descriptions only; it never returns photo names, counts, or object keys. Album details and photos require the album password.
- Admin login uses the `ADMIN_PASSWORD` Worker secret, PBKDF2 work, IP-scoped D1 rate limits and an 8-hour signed `HttpOnly; Secure; SameSite=Strict` session cookie.
- Album passwords are per album, stored as salted PBKDF2 hashes, and never returned by the API. Their session also expires after 8 hours.
- Admin creates/edits albums, uploads original files (25 MB maximum each), copies share links, and explicitly deletes photos/albums. Album passwords should be shared out of band.
- Visitors can view browser-supported formats and download the individual original files or a ZIP. HEIC/HEIF and DNG previews depend on browser support, while downloads retain original bytes and extensions.

## Operations and limitations

- Keep the configured Cloudflare secrets private. Rotating `SESSION_SECRET` invalidates active sessions.
- `auth_attempts` stores an HMAC of the source IP and the album/admin scope, never the IP itself. The counter is shared through D1 and uses a 15-minute window.
- D1 and R2 are separate writes. The Worker removes an R2 upload if recording its D1 metadata fails. For deletion, the object is removed before the D1 row.
- Permanent retention means photos remain until explicitly deleted. Keep an independent export/backup process for any irreplaceable originals; this feature does not add automatic expiration or recovery of deleted content.
- The Worker buffers each accepted upload up to 25 MB to validate the signature before storing it. Large-file multipart/resumable uploads are outside this release.
- ZIP entries are streamed by the Worker and stored without compression, so archive creation does not change photo bytes or require browser memory for the entire album. The ZIP32 format limit is 65,535 files and just under 4 GB per archive; individual original downloads remain available.

