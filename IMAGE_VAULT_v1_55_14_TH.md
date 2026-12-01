# AI-CODE-CHAT v1.55.14 — Image Vault media and quota

Base: v1.55.13. No changes to RunPod, FaceFusion, provider or public access policy.

- Admin Studio (both routes): archive PNG/JPEG/WebP/MP4/WebM, 50 MiB per file. Cloud quota shown under settings; HTTP 507 reports insufficient cloud space. The local file is never removed by the archive action.
- The archive receipt (time and size) is saved to the existing per-owner Studio state.json, not browser memory. It records the last successful upload, not a live guarantee that the remote file still exists if it is manually deleted later. Older archives without a receipt can be archived again using the same UUID and timestamp.
- Cloud picker lists media with pagination. Images can be copied back as a new local reference upload; video is listed but not imported as an image reference. Re-archiving a newly imported local copy uses its new ID. No automatic migration or deletion is enabled.
- Quota is measured by the Worker across the R2 bucket, including index/album objects: cap 9,990,000,000 bytes; reserved 10,000,000 bytes. The Worker is authoritative; a displayed quota is a snapshot.
- Service routes require admin session; secrets remain server-side. HTTPS, redirect error, bounded transfer, 45s request deadline.

## Deploy order
1. Review, test and merge https://github.com/tanawutmalirum29-ux/image-save/pull/1; deploy the Worker with existing IMAGE_BUCKET and VAULT_QUOTA bindings. The branch adds GET /internal/v1/storage, media PUT to the existing /internal/v1/users/:owner/images/:id and optional ?media=all. It counts net growth for replacement writes and rejects different object keys for an already indexed UUID. Existing viewer APIs remain.
2. Deploy this ZIP at the Elastic Beanstalk root; retain existing IMAGE_VAULT_URL and IMAGE_VAULT_TOKEN (same as VAULT_SERVICE_TOKEN). No new secret or database setup.
3. As admin, open Studio, open settings, check remaining quota, archive an image and a video, refresh and verify the receipt and gallery, import an image from the Cloud picker. Confirm local media still loads after failed archive. Public visitors must not see or call the Cloud routes.

## QA (Node 22.16.0)
- npm run check: passed syntax, Acorn undeclared-name check skipped because dependency missing.
- Image Vault route/unit/UI tests: 11 pass, 1 optional real Worker integration skipped (no local checkout). Mock upstream used for archive, HTTP 507, persistence after restart, ownership, quota/list/import byte equality.
- Full npm test: 385 pass, 14 fail, 7 skip (406 total). Baseline v1.55.13 in same runtime: 383 pass, 14 fail, 7 skip (404 total), same failing test names. Missing dependencies/HTTP integration restrictions remain.
- Chromium picker with simulated API at 320x720, 390x844 and 820x1180 passed: quota display, dialog fits, image selection and disabled video import. Not a full deployed browser or Safari test.
- Worker PR includes tests but was not executed against the exact Worker source locally; GitHub connector was used to read/write code because direct network fetch in the container failed. PR not merged; neither production service deployed.
