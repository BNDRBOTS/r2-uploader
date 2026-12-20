# R2 Uploader

A small web app for uploading files to a Cloudflare R2 bucket and managing them from a browser. It supports multi-file uploads, a searchable and sortable library, previews, public file links, rename, and delete.

## Requirements

- Node.js 20 or newer
- A Cloudflare R2 bucket and an R2 API token with object read/write access

## Run locally

```sh
git clone https://github.com/BNDRBOTS/r2-uploader.git
cd r2-uploader
npm ci
```

Set the required environment variables in your shell (or your hosting provider's environment settings):

```sh
export R2_ENDPOINT="https://<account-id>.r2.cloudflarestorage.com"
export R2_ACCESS_KEY_ID="<access-key-id>"
export R2_SECRET_ACCESS_KEY="<secret-access-key>"
export R2_BUCKET_NAME="<bucket-name>"
export ACCESS_PASSWORD="<long, unique password>"
```

Start the app and open <http://localhost:3000>:

```sh
npm start
```

For a deployed site, set `PUBLIC_BASE_URL` to its public origin (for example, `https://assets.example.com`). Set `NODE_ENV=production` when serving over HTTPS so the login cookies receive the `Secure` attribute.

## Configuration

| Variable | Required | Default | Purpose |
| --- | --- | --- | --- |
| `R2_ENDPOINT` | Yes | — | Cloudflare account endpoint, `https://<account-id>.r2.cloudflarestorage.com` |
| `R2_ACCESS_KEY_ID` | Yes | — | R2 API token access key |
| `R2_SECRET_ACCESS_KEY` | Yes | — | R2 API token secret |
| `R2_BUCKET_NAME` | No | `bndrllc-store-images` | Bucket to use |
| `ACCESS_PASSWORD` | Recommended | — | Password for the management interface and write/list API. If omitted, the management API is open. |
| `PUBLIC_BASE_URL` | No | Request origin | Public origin used in copied file links. Set it behind a reverse proxy or custom domain. |
| `MAX_FILE_SIZE_MB` | No | `5000` | Per-file upload limit, from 1 to 5000 MB |
| `PORT` | No | `3000` | HTTP listen port |
| `NODE_ENV` | No | — | Set to `production` for a deployed HTTPS service |

Images (JPEG, PNG, GIF, WebP), videos (MP4, WebM, OGG, MOV, AVI), PDF, and ZIP files are accepted. SVG is intentionally excluded because it can contain active content. Each upload request accepts up to 20 files.

## Access and file links

With `ACCESS_PASSWORD` set, the management UI asks for the password before enabling listing and changes. Sessions are stored in the running process, expire after 30 days, and are revoked on logout. Uploads accept an optional `Idempotency-Key`; completed results are replayed for 24 hours to avoid duplicate objects after a retry. Restarting the app or deploying multiple independent instances will invalidate or isolate sessions and upload request records.

Files are deliberately served without login so their links can be used in other sites and applications. Anyone with a file URL can read that object. Use a private bucket policy and a separate signed-URL design if assets must not be public; this app's file proxy is not a private-download service.

Do not omit `ACCESS_PASSWORD` on an internet-facing deployment: without it, upload, listing, rename, and delete endpoints are open. Keep the R2 API token limited to the bucket this service needs.

## Tests

The test suite starts a local S3-compatible server and the app as separate processes. It exercises login, CSRF checks, input validation, idempotent uploads, real HTTP upload/list/read/range/rename/delete flows, filename round trips, deterministic sort/search/pagination, file-count and file-size boundaries, unsupported-format rejection, and logout revocation. A jsdom-backed HTTP test also exercises the real library controls and pagination.

```sh
npm test
```

Run the repeatable 10,001-object HTTP listing and DOM benchmark on its own:

```sh
npm run benchmark
```

It prints the cold listing time, five warm-cache timings and median, verifies all 11 API pages contain the complete unique object set, and checks the rendered UI's first-page ordering, global sorting, search, and 201-page navigation. The test seeds the local S3 emulator's filesystem directly to avoid spending benchmark time on thousands of setup requests; listing still runs through the live S3-compatible API and both app processes. Timings are local emulator measurements, not production R2 latency guarantees.

The API loads the full bucket inventory by S3 ListObjects pages, then filters and sorts globally before slicing requested pages. It keeps a short-lived in-memory inventory and sorted views, updates that cache on app mutations, and signs continuation cursors that refer to a stable snapshot. Snapshots and caches are process-local; external bucket changes become visible after the cache TTL, and multiple app instances do not share cache state.

The emulator is for local tests only. Production requests go to the R2 endpoint configured above.
