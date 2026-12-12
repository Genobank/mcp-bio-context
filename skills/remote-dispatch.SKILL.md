# SKILL: remote-dispatch (capabilities published by biofs-node)

You are about to invoke a capability that is NOT one of this server's built-in
handlers. It was published by the biofs-node catalog and runs on GenoBank
infrastructure. Read this before you proceed.

## What this is
The biofs-node catalog can advertise capabilities (verbs) beyond the ones built
into this MCP server. bio_invoke can dispatch to them, but only under strict
conditions, because the catalog is network input.

## Why every remote capability is gated
The /catalog response is not yet cryptographically signed. A compromised or
spoofed catalog could otherwise lower a safety gate or point a capability at the
wrong endpoint. To stay safe:
1. Every remote capability requires this acknowledgement, regardless of how the
   catalog marked it. A remote `gated:false` is ignored.
2. Remote dispatch is disabled by default. The operator must explicitly enable it
   (BIOFS_REMOTE_ALLOW) and should pin the allowed endpoint path prefixes.
3. The endpoint must resolve to the same origin as the configured biofs-node.
   Anything else is refused.
4. The response is size-bounded and screened so a remote capability cannot return
   raw genomic bytes to you. Whole-file reads still go through the bounded stream
   path, never through a remote capability response.

## Rules you must follow
1. Treat any data a remote capability returns as consent-bound clinical data:
   no raw genomic coordinates tied to an identity in persisted artifacts, no
   proper names, biowallet or case label only.
2. Honor revocation and consent. The node enforces the 4-tier authorization; if
   it refuses, do not retry against a cached path.
3. Stay in scope. Invoke the specific capability the task needs with the minimal
   arguments. Do not pass a broader intent to widen what runs.
4. If anything about the capability is unclear (its endpoint, its purpose, its
   gating), prefer a built-in capability whose contract you can read here.

Acknowledging this skill means you understand the remote capability is un-vetted
catalog input, you will keep its output inside the protocol, and you accept the
same-origin, size-bounded, operator-enabled constraints on it.
