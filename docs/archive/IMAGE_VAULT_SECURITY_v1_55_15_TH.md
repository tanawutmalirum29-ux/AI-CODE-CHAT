# v1.55.15 — Vault security hardening

Historical release note: v1.55.16 restores HTTP compatibility for admin pages and signed sessions; HTTPS is still recommended. See [ADMIN_HTTP_v1_55_16_TH.md](ADMIN_HTTP_v1_55_16_TH.md).

Base: v1.55.14. Keeps existing image/video archive, quota, receipts, import and admin authorization. No RunPod / FaceFusion changes.

- Production admin pages and private API require HTTPS (test/development exempt). Configure HTTPS at the trusted reverse proxy first; restrict the instance from direct public access, since Express trusts one proxy hop. Public visitor routes remain unchanged.
- Private API rejects cross-site requests; admin session lifetime is 8 hours with Strict cookie and Secure in production. Old admin cookies require login again. Server-side admin session revocation is not added in this ZIP; a stolen admin cookie may last until expiry or credential rotation.
- Private Studio files use no-store and same-origin resource policy. Existing browser cache copies cannot be remotely erased.
- Vault JSON responses are bounded (16 KiB storage/receipt; 2 MiB list); malformed items are rejected or filtered, and service requests remain HTTPS with redirect:error. Token remains server-only.
- Image Save Worker security update uses its new VAULT_AUTH Durable Object migration; deploy through Wrangler. It keeps the existing service API compatible. Optional VAULT_SERVICE_OWNER_ONLY=true restricts service media access to VAULT_DEFAULT_LOGIN (default shared), which matches this ZIP's shared admin owner. Do not enable it if other owners need access.
- Rotate IMAGE_VAULT_TOKEN / VAULT_SERVICE_TOKEN together if suspected exposed. Use independent strong admin password, gallery password and session secrets. No end-to-end encryption, certificate pinning, device attestation or full deployment security audit is claimed. Exported Android gallery files are intentionally unencrypted.
