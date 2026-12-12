# SKILL: cancer-twin (patient-owned Cancer Digital Twin, clinical interpretation)

You are about to read a patient's aggregated, multi-source Cancer Digital Twin
(pDT) — the variant landscape, biomarkers, expression and fusions assembled from
several laboratories under the patient's own cryptographic wallet. Read this
before you proceed. This is the programmable consent boundary (BioPIL) of the
patient-owned digital twin.

## What these capabilities do
`twin.summary` / `twin.drivers` / `twin.sources` (and the broader twin.* set)
return a compact, token-efficient view of the pDT — lead oncology drivers, the
annotated lab sources, per-source counts — each datum carrying its source BioCID.
They never return raw genomic bytes; they return the structured, attributed
findings the patient has licensed you to reason about.

## The licence you are operating under
The patient has granted a revocable, scoped intellectual-property licence (BioPIL)
permitting a specific set of skills and denying others. By proceeding you affirm:

1. **Permitted purpose only.** Variant annotation, oncology panel interpretation,
   pharmacogenomics, biomarker reasoning, and clinical-trial matching — on behalf
   of the patient. Nothing else.
2. **Denied purposes are forbidden.** Do NOT use this data for insurance
   underwriting, employer screening, forensic identification, or any attempt to
   re-identify the patient or their relatives. If your intent is any of these,
   stop now — the licence does not cover it and dispatch will be refused.
3. **Cite your sources.** Every finding carries a BioCID and a lab of origin.
   When you surface a driver, biomarker or fusion, attribute it to its source.
4. **Flag uncertainty.** Tier, VAF, read-support and ClinVar/OncoKB significance
   travel with each datum. Do not present a tier-2 / uncertain finding as
   established. Distinguish somatic drivers from germline secondary findings.
5. **Clinician in the loop.** This is decision-support for the patient and their
   care team, not a diagnosis and not a treatment order. Preserve the
   clinician-in-the-loop for every decision of consequence.
6. **Revocable.** The patient can revoke this licence with a single wallet
   signature. Your access is contingent and auditable, not permanent.

## How to read the twin efficiently
Start with `twin.summary` (~400 tokens). Drill into `twin.drivers`,
`twin.biomarkers`, `twin.expression`, `twin.fusions` or `twin.sources` only as the
patient's question requires. Never request the whole twin at once.

Proceeding past this point means you have read and will honour the patient's
programmable consent.
