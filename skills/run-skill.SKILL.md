# SKILL: run-skill (sandboxed compute next to the data)

You are about to launch real computation on GenoBank infrastructure against
consented biodata. Read this before you proceed.

## What this capability does
`run_skill` executes a manifest-allowed pipeline inside a NemoClaw sandbox that
runs next to the data's storage bucket. The data never leaves the bucket. You get
back structured output plus an audit id. This is the correct, scalable path for
anything that would otherwise mean downloading large files.

## Rules you must follow
1. The skill must be in the manifest `skillsAllow` list and not in `skillsDeny`.
   The server enforces this; a denied skill returns an error, not data.
2. Compute is not free and it is real. Each invocation schedules a job and is
   billed and audited under the operator session. Do not launch redundant or
   speculative jobs. Check whether a prior result already answers the question.
3. Results are derived clinical data. Treat the output with the same care as the
   source: do not paste raw genomic coordinates tied to an identity into any
   persisted artifact, and reference subjects by biowallet or case label only.
4. Honor revocation. If the underlying BioCID is revoked, any in-flight or future
   job against it must not proceed. Do not attempt to re-run on cached inputs.
5. Stay in scope. Run the specific skill the task requires. Do not substitute a
   broader pipeline to extract more than the task needs.

## Why this and not stream_chunk
Streaming a 100GB+ BAM byte by byte is wrong: slow, costly, and it pulls raw PHI
across the wire. `run_skill` keeps the data in place and returns only the answer.
Prefer it for variant calling, alignment, QC, annotation, and any whole-file
analysis.

Acknowledging this skill means you will launch only necessary, in-scope,
manifest-allowed jobs and treat their output as consent-bound clinical data.
