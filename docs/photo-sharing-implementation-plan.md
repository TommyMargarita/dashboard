# Tommy Margarita Photo Sharing — Implementation Plan

## Product decisions

- Route: `/photos/` for the public-facing photo hub and album links.
- Album access: password-protected. Each album has its own password.
- Upload permissions: owner/admin only.
- Downloads: individual original files and whole-album ZIP.
- Retention: permanent until the owner explicitly deletes an album or photo.
- Originals: store and serve the exact uploaded bytes. Never resize, recompress, strip metadata, or overwrite the original.
- Website: retain the existing GitHub Pages site and visual identity (navy, lime, cream).
- Storage: private Cloudflare R2 bucket.
- API: Cloudflare Worker.
- Metadata: Cloudflare D1.

## Current repository baseline

The existing repository is a static HTML/CSS/JavaScript site. The home page is `index.html`, global styles are in `css/style.css`, and existing browser behavior is in `js/app.js`. The current site also links to `fishing.html`. There is no existing server-side application or package manifest. Keep the current home page and fishing dashboard intact; add the photo feature alongside them.

## Architecture

1. GitHub Pages serves the static branded interface.
2. A Cloudflare Worker at a dedicated API hostname (recommended: `photos-api.tommymargarita.com`) handles authentication, album metadata, authorization, upload grants, and download grants.
3. A private R2 bucket stores original image objects. Do not enable public bucket access or expose the R2 S3 credentials in browser code.
4. D1 stores album records, password hashes, photo metadata, and audit timestamps. It does not store image bytes.
5. Browser uploads/downloads go directly to R2 using short-lived, object-specific presigned URLs issued only after the Worker authorizes the request.

Suggested object key format:
`albums/{albumId}/{photoId}/{safeOriginalFilename}`

Use generated IDs for album/photo paths. Treat original filenames as display metadata, not trusted paths.

## Security model

### Album viewing
- Album password is verified by the Worker, never in client-side JavaScript.
- Store only a salted password hash using a deliberately slow password-hashing method (PBKDF2 via Web Crypto, or an appropriately supported password-hashing library). Never store plaintext passwords.
- On success, issue a signed, HttpOnly, Secure, SameSite=Lax session cookie scoped to the photo API. Keep sessions short-lived and re-authenticate after expiry.
- Rate-limit failed password attempts by album and source IP; return generic failure messages.
- Every metadata, thumbnail/preview, and original-download request must verify the album session. A hidden/unlisted URL is not authorization.
- Keep private image objects inaccessible without a short-lived signed GET URL issued after authorization. Signed URLs are bearer credentials; use short expirations and do not log them.

### Admin uploads and management
- Require a separate admin identity, preferably Cloudflare Access in front of the admin interface/API, with the Worker also checking the authenticated identity/allowlist.
- Never put admin passwords, API tokens, R2 credentials, or signing secrets in GitHub Pages files or browser JavaScript.
- Validate MIME type, extension, size, and file signature. Allow common photo formats (JPEG, PNG, HEIC/HEIF, WebP, and DNG) only after testing browser and download support.
- Generate object keys server-side. Do not let the browser choose arbitrary R2 keys.
- Issue short-lived presigned PUT URLs for individual files; bind the expected content type and size where supported. Use multipart/resumable uploads for large files.
- Add explicit delete controls for the owner. Deletion must remove the R2 object and its D1 metadata, with confirmation.

### Original quality and metadata
- Upload the original file bytes unchanged. Do not run images through a canvas, image CDN transformation, compression pipeline, or automatic format conversion.
- Preserve EXIF metadata in the original download, including capture details and GPS if present. Warn the uploader that originals may contain location/device metadata.
- Generate optional small previews separately. Previews are conveniences only; all download links must point to the untouched original.
- Set download response headers with the original filename and correct content type.

## Core user experience

### Public photo hub
- Add a “Photos” link to the existing site navigation.
- The hub explains that albums are private and require a password.
- An album link opens an album password screen; do not reveal photo names, counts, or previews before authentication.

### Album gallery
- After password verification, show a responsive thumbnail grid, album title/date, and clear “Download original” action for each photo.
- Provide “Download entire album” as a ZIP. For ordinary family albums, assemble the ZIP in the browser from authorized, short-lived original download URLs using a ZIP library. For large albums, use a server-side/background ZIP job rather than buffering a huge archive in a Worker request.
- Include accessible loading, progress, retry, and error states.

### Admin
- Admin login is protected by Cloudflare Access.
- Create/edit album title and description, set/change album password, upload multiple photos, review upload progress, copy the album share link, and delete selected photos/albums.
- Album passwords are distributed out-of-band by the owner. Do not email passwords automatically in the first release.

## API outline

- `POST /api/admin/albums` — create album.
- `PATCH /api/admin/albums/{albumId}` — edit album details/password.
- `DELETE /api/admin/albums/{albumId}` — delete album and its objects.
- `POST /api/admin/albums/{albumId}/uploads` — validate upload intent and return short-lived PUT URL(s).
- `POST /api/admin/albums/{albumId}/uploads/complete` — verify object exists and save photo metadata.
- `GET /api/albums/{albumId}` — return album metadata only after valid album session.
- `POST /api/albums/{albumId}/unlock` — verify password and issue album session.
- `POST /api/albums/{albumId}/photos/{photoId}/download` — authorize and return a short-lived GET URL.
- `POST /api/albums/{albumId}/photos/{photoId}/delete` — admin-only delete.

All endpoints must validate HTTP method, origin/CSRF protections where cookies are used, input shape, and authorization. Return no R2 credentials to the browser.

## Suggested repository layout

```
photos/
  index.html
  album.html
  admin.html
  css/photos.css
  js/gallery.js
  js/admin.js
worker/
  src/index.ts
  wrangler.toml
  migrations/0001_initial.sql
  package.json
docs/
  photo-sharing-implementation-plan.md
```

Keep the Worker as a separately deployed Cloudflare project. GitHub Pages must contain only public frontend assets and the public API base URL.

## D1 data model (initial)

- `albums`: id, slug, title, description, password_hash, password_salt, created_at, updated_at, deleted_at.
- `photos`: id, album_id, object_key, original_filename, content_type, byte_size, width, height, captured_at, created_at.
- `admin_audit_log`: id, actor, action, album_id, photo_id, created_at.

Do not store album passwords, session tokens, or R2 secrets in plaintext. Consider a separate sessions table only if server-side revocation is required; otherwise use signed, expiring cookies with key rotation.

## Deployment and setup checklist

1. Create a private R2 bucket (suggested name: `tommy-margarita-photos`).
2. Create a D1 database and apply the initial schema migration.
3. Create a Cloudflare Worker and bind the private R2 bucket and D1 database.
4. Configure Worker secrets for session signing and admin authorization. Store secrets only with Cloudflare.
5. Put the admin route behind Cloudflare Access and configure the allowed admin identity.
6. Configure R2 CORS for the exact GitHub Pages/custom website origin and only the required methods/headers.
7. Deploy the Worker to a dedicated API hostname and configure HTTPS.
8. Add the static photo pages to GitHub Pages and set the public API base URL.
9. Test from a logged-out browser, an incorrect album password, a valid album password, a non-admin account, and an admin account.
10. Verify original-file SHA-256 before upload and after download to prove byte-for-byte preservation.
11. Test large files, interrupted uploads, ZIP download limits, mobile Safari, HEIC, and DNG.
12. Enable monitoring/alerts and document recovery/export procedures.

## Acceptance criteria

- No album contents or object URLs are disclosed before password verification.
- A wrong password cannot retrieve album metadata or images.
- A normal album viewer cannot upload, replace, or delete anything.
- Only the configured admin can create albums, upload, or delete.
- An individual download is byte-identical to the uploaded original (SHA-256 matches).
- ZIP downloads contain the same original files, without image recompression.
- No credentials or signing secrets appear in the repository, static assets, browser storage, or logs.
- Existing homepage, signup form, soundtrack player, and fishing dashboard continue working.
- Albums and photos remain available until explicitly deleted by the owner.

## Scope boundary for release 1

This plan does not create accounts for family members, public browsing, automatic expiration, image editing, AI enhancement, or automatic sharing by email/text. Password-protected album links plus owner-managed uploads and original downloads are the first release.
