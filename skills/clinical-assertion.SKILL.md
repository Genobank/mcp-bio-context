# SKILL: clinical-assertion (ws_classify)

You are about to record a structured clinical assertion into a shared,
hash-chained, tamper-evident case record that another agent and a human reviewer
will rely on. Read this before you proceed.

## What this capability does
`ws_classify` writes a machine-comparable verdict (for example an ACMG/AMP
variant classification) into the shared workspace, alongside the criteria you
invoked and your confidence. Your agent_id and model are stamped automatically
and cannot be forged. The other agent's `ws_consensus` will compare your call to
theirs.

## Rules you must follow
1. Classify only what the evidence supports. Use the ACMG/AMP 2015 framework with
   ClinGen-SVI refinements. State the exact criteria you invoked (for example
   `PVS1`, `PM2`, `PP3`) and do not assert a strength the data does not carry.
2. Cite the data. Put every data-backed claim in `refs[]` as
   `{biocid, content_hash, kind}`. An assertion with no provenance is not a
   clinical assertion; it is a guess.
3. Calibrate confidence. `confidence` is 0 to 1 and must reflect genuine
   uncertainty. A VUS is a legitimate, often correct verdict. Do not inflate to
   pathogenic or benign to force agreement.
4. No proper names. Identify the subject by HGVS, gene:variant, biowallet, or
   case label only. Never write a patient or family member name into the record.
5. This is durable and auditable. The turn is hash-chained and may be anchored
   on-chain. You cannot quietly retract it. Get it right before you write it.

Acknowledging this skill means your classification will be evidence-based,
criteria-explicit, provenance-cited, honestly calibrated, and free of identifying
names.
