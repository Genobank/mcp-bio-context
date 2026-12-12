# SKILL: anchor (ws_anchor, on-chain commitment)

You are about to commit a digest of the shared case record toward an immutable,
on-chain anchor. Read this before you proceed.

## What this capability does
`ws_anchor` computes the segment hash of the case turn-log up to a chosen seq and
records it for anchoring on Sequentia. Once anchored, the commitment is permanent
and publicly verifiable. It proves that this exact record existed at this time.

## Rules you must follow
1. Anchor settled work, not drafts. Anchor a segment only when the turns it
   covers are final. An anchor over half-finished reasoning permanently certifies
   half-finished reasoning.
2. Verify the chain first. Run `ws_replay` and confirm `chain_valid` is true and
   there is no `break_at_seq` before you anchor. Never anchor a broken or
   tampered chain.
3. Anchor a digest, never raw data. Only the segment hash is recorded. No
   biodata, no PHI, no presigned URLs, and no proper names go on-chain. The
   anchor is a fingerprint of the record, not the record itself.
4. Immutability is the point and the risk. You cannot unpublish an anchor. This
   is the right tool when you want tamper-evidence and the wrong tool for
   anything you might need to erase. Erasure obligations (GDPR Article 17) apply
   to the underlying data, never to the hash, so make sure no identifying content
   is reconstructable from what you anchor.
5. Pick `up_to_seq` deliberately. Anchoring too early leaves later turns
   unprotected; anchoring mid-edit certifies an inconsistent state.

Acknowledging this skill means you will anchor only verified, settled,
PHI-free segments and you understand the commitment is permanent.
