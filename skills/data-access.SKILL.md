# SKILL: data-access (resolve, stream_chunk)

You are about to touch consented biodata through GenoBank's biorouter. Read this
before you proceed.

## What these capabilities do
- `resolve` probes a single BioCID against the live 4-tier authorization and
  returns one of: `authorized` (presigned URL + TTL), `payment_required`,
  `license_required`, `revoked`. It does NOT download bytes.
- `stream_chunk` streams a bounded Range (8MB cap per call) of an
  already-authorized BioCID, base64 encoded.

## Rules you must follow
1. Authorization is per BioCID and revocable. If `resolve` returns `revoked`
   (GDPR Article 17, right to erasure), STOP. Do not retry, do not cache, do not
   reason about the contents. Revocation is final.
2. Honor the manifest. If the manifest defines `skillsAllow`, your `purpose` must
   be in it. If it is in `skillsDeny`, you may not proceed. The server enforces
   this; do not try to route around it.
3. Never bulk-download. `stream_chunk` is for small, targeted reads (a header, a
   region index, a few KB of metadata). For anything large, especially WGS BAM,
   FASTQ, CRAM, or VCF, use `run_skill` so the computation runs next to the data
   and the bytes never leave the bucket.
4. Never write raw biodata to disk or echo raw bytes back to the user. Stream
   only what the task needs, work with it in memory, and discard.
5. Purpose honesty. The `purpose` you declare is recorded. Declare the real
   analytical purpose, not a broader one to widen access.

## When NOT to use these
`acmg-classification`, `variant-calling`, `bulk-download`, and `wgs-download`
intents belong to `run_skill`, not to `resolve`/`stream_chunk`. If you pass one
of those as `intent`, bio_invoke will route you to the right tool.

Acknowledging this skill means you will treat every byte as revocable,
consent-bound clinical data and keep it inside the protocol.
