/**
 * skill_gate.ts — the bio_invoke skill-gated single dispatcher.
 *
 * In slim mode (BIOFS_MCP_SLIM=1) the only sensitive surface the model sees is
 * `bio_invoke`. Every call passes four gates IN ORDER before anything executes:
 *
 *   1. schema gate    — if biofs-node's catalog schema is newer than this build,
 *                       refuse with mcp_upgrade_required (don't dispatch a
 *                       contract we can't interpret).
 *   2. guardrail gate — routing guardrails returned AS DATA: if args.intent is
 *                       in the capability's not_for list, return wrong_tool +
 *                       use_instead rather than running the wrong tool.
 *   3. skill gate     — clinical / compute / on-chain capabilities require a
 *                       skill_ack equal to the CURRENT skill-doc hash. Until then
 *                       return needs_skill with the doc text inline (forces the
 *                       safety doc into context) + the ack_token to echo back.
 *   4. dispatch       — local => the in-process handler; remote => a same-origin
 *                       biofs-node endpoint only (SSRF guard). The underlying
 *                       handler still enforces session + manifest + 4-tier
 *                       consent; bio_invoke adds gating, it never removes it.
 */

import {
  Capability,
  findCap,
  getSkillDoc,
  fetchRemoteCatalog,
  checkSchemaVersion,
  listCapabilities,
  remoteCatalogAgeMs,
  remoteDispatchPolicy,
  BIOFS_NODE_BASE,
  SchemaState
} from './catalog_client.js';

export type LocalHandler = (args: any) => Promise<string>;

export interface InvokeCtx {
  /** capability.tool -> the existing in-process handler. */
  localHandlers: Record<string, LocalHandler>;
  /** POST {args} to a same-origin biofs-node endpoint, return the body as text. */
  remoteDispatch: (endpoint: string, args: any) => Promise<string>;
}

function j(payload: any): string {
  return JSON.stringify(payload);
}

// Throttle the version probe; refetch the full catalog only when it actually moved.
let lastSchemaCheckMs = 0;
let lastSchemaState: SchemaState = 'unknown';
const SCHEMA_CHECK_TTL_MS = 60_000;

async function schemaGate(): Promise<SchemaState> {
  // `too_new` is STICKY: once the node advertises a schema this build cannot
  // interpret, stay refusing until a fresh check confirms it is back to a
  // version we understand. A throttled / 'unknown' result must never silently
  // downgrade an active too_new state into a dispatchable one.
  const now = Date.now();
  if (now - lastSchemaCheckMs < SCHEMA_CHECK_TTL_MS) return lastSchemaState;
  lastSchemaCheckMs = now;
  const state = await checkSchemaVersion();
  if (lastSchemaState === 'too_new' && state !== 'current') {
    // keep refusing unless we positively re-confirm 'current'
    return lastSchemaState;
  }
  lastSchemaState = state;
  if (state === 'needs_reparse') {
    await fetchRemoteCatalog();
  }
  return state;
}

/** Background heartbeat called from index.ts; refreshes the catalog on drift. */
export async function schemaHeartbeat(): Promise<void> {
  const state = await checkSchemaVersion();
  lastSchemaCheckMs = Date.now();
  lastSchemaState = state;
  if (state === 'needs_reparse' || remoteCatalogAgeMs() > 5 * 60_000) {
    await fetchRemoteCatalog();
  }
}

export async function handleBioInvoke(args: any, ctx: InvokeCtx): Promise<string> {
  const capability = String(args?.capability ?? '').trim();

  if (!capability) {
    return j({
      status: 'error',
      error: 'capability is required',
      hint: "call bio_invoke({capability:'catalog'}) to list capabilities",
      available: listCapabilities()
    });
  }

  // Meta: enumerate the catalog (free, ungated).
  if (capability === 'catalog' || capability === 'list' || capability === 'help') {
    return j({ status: 'ok', schema_state: lastSchemaState, capabilities: listCapabilities() });
  }

  // 1. schema gate
  const sv = await schemaGate();
  if (sv === 'too_new') {
    return j({
      status: 'mcp_upgrade_required',
      why: 'biofs-node advertises a catalog schema newer than this MCP build understands. Upgrade @genobank/mcp-bio-context before invoking remote capabilities.',
      capability
    });
  }

  // resolve capability (one refetch in case it is a freshly-published remote cap)
  let cap: Capability | null = findCap(capability);
  if (!cap) {
    await fetchRemoteCatalog();
    cap = findCap(capability);
  }
  if (!cap) {
    return j({
      status: 'unknown_capability',
      capability,
      available: listCapabilities().map(c => c.capability)
    });
  }

  // 2. routing guardrail returned AS DATA
  const intent = args?.intent ? String(args.intent) : '';
  if (intent && cap.not_for && cap.not_for.includes(intent)) {
    return j({
      status: 'wrong_tool',
      capability,
      intent,
      not_for: cap.not_for,
      use_instead: cap.use_instead || null,
      why: `'${intent}' is out of scope for '${capability}'.${
        cap.use_instead ? ` Use '${cap.use_instead}' instead.` : ''
      }`
    });
  }

  // 3. skill gate (version-pinned acknowledgement of the safety doc).
  // NOTE on the trust model: the ack_token is a VERSION PIN, not a proof of
  // comprehension. Its real value is (a) forcing the current safety doc into the
  // model's context before a sensitive op, and (b) invalidating stale acks when
  // the doc changes. A hard, comprehension-grade consent gate would have to live
  // server-side at biofs-node, tied to the wallet session.
  if (cap.gated) {
    // A gated capability with no skill, or whose skill doc is missing, is
    // MISCONFIGURED. Fail closed: never emit a guessable/ackable token. The
    // capability is simply not dispatchable until its doc exists.
    if (!cap.skill) {
      return j({
        status: 'misconfigured_capability',
        capability,
        why: `'${capability}' is gated but advertises no skill doc; it cannot be dispatched.`
      });
    }
    const doc = getSkillDoc(cap.skill);
    if (doc.missing || !doc.hash) {
      return j({
        status: 'skill_unavailable',
        capability,
        skill: cap.skill,
        skill_uri: doc.uri,
        why: `'${capability}' is gated but its safety doc (${cap.skill}.SKILL.md) is missing. Failing closed; not dispatchable.`
      });
    }
    const ack = args?.skill_ack ? String(args.skill_ack) : '';
    if (ack !== doc.hash) {
      const reasons = [
        cap.clinical && 'PHI/clinical',
        cap.mutating && 'mutating/compute',
        cap.onchain && 'on-chain (immutable)',
        cap.dispatch === 'remote' && 'remote/un-vetted catalog'
      ].filter(Boolean);
      return j({
        status: 'needs_skill',
        capability,
        skill: cap.skill,
        skill_uri: doc.uri,
        why: `'${capability}' is gated (${reasons.join(', ') || 'sensitive'}). Read the skill below, then re-call bio_invoke with skill_ack set to ack_token. The ack pins the current doc version; it is not a substitute for understanding it.`,
        ack_token: doc.hash,
        skill_text: doc.text
      });
    }
  }

  // 4. dispatch — the underlying handler still enforces auth/consent/manifest.
  const callArgs = args?.args && typeof args.args === 'object' ? args.args : {};

  if (cap.dispatch === 'local') {
    const handler = cap.tool ? ctx.localHandlers[cap.tool] : undefined;
    if (!handler) {
      return j({ status: 'error', error: `no local handler registered for '${capability}'` });
    }
    return await handler(callArgs);
  }

  // remote: secure default is OFF. The operator must opt in (BIOFS_REMOTE_ALLOW)
  // and may pin allowed endpoint path prefixes.
  if (!cap.endpoint) {
    return j({ status: 'error', error: `remote capability '${capability}' has no endpoint` });
  }
  const policy = remoteDispatchPolicy();
  if (!policy.enabled) {
    return j({
      status: 'remote_dispatch_disabled',
      capability,
      why: 'Remote (biofs-node catalog) capabilities are disabled by default. Set BIOFS_REMOTE_ALLOW to enable, ideally pinned to specific endpoint path prefixes.'
    });
  }
  // SSRF guard — only same-origin biofs-node endpoints are dispatchable.
  const resolved = resolveSameOriginEndpoint(cap.endpoint);
  if (!resolved) {
    return j({
      status: 'error',
      error: `refusing to dispatch '${capability}': endpoint is not a same-origin biofs-node URL`,
      endpoint: cap.endpoint
    });
  }
  // Optional prefix pinning on the resolved path.
  if (policy.prefixes.length && !policy.prefixes.some(p => resolved.pathname.startsWith(p))) {
    return j({
      status: 'error',
      error: `refusing to dispatch '${capability}': endpoint path not in BIOFS_REMOTE_ALLOW prefix list`,
      endpoint: resolved.pathname,
      allowed: policy.prefixes
    });
  }
  return await ctx.remoteDispatch(cap.endpoint, callArgs);
}

/**
 * Resolve an endpoint against BIOFS_NODE_BASE and return the URL iff its origin
 * matches the base origin. Returns null on any cross-origin / malformed input.
 * Using new URL(endpoint, base) closes the relative-path bypasses (a scheme-
 * bearing or protocol-relative string is resolved, not blindly trusted).
 */
export function resolveSameOriginEndpoint(endpoint: string): URL | null {
  if (typeof endpoint !== 'string') return null;
  const ep = endpoint.trim();
  if (!ep || ep !== endpoint) return null; // reject leading/trailing whitespace
  if (ep.includes('\\') || ep.includes('..')) return null; // backslash / traversal
  if (ep.startsWith('//')) return null; // protocol-relative authority
  let base: URL;
  try {
    base = new URL(BIOFS_NODE_BASE);
  } catch {
    return null;
  }
  let resolved: URL;
  try {
    resolved = new URL(ep, base);
  } catch {
    return null;
  }
  if (resolved.protocol !== base.protocol) return null;
  if (resolved.host.toLowerCase() !== base.host.toLowerCase()) return null;
  // Path scope: the origin check alone would let a poisoned catalog point this server (which
  // forwards the user's signature) at any other app on the same host, so the endpoint must also
  // sit under the biofs-node base path.
  const basePath = base.pathname.replace(/\/+$/, '');
  if (basePath && resolved.pathname !== basePath && !resolved.pathname.startsWith(basePath + '/')) return null;
  return resolved;
}

/** Back-compat boolean wrapper around resolveSameOriginEndpoint. */
export function isSameOriginEndpoint(endpoint: string): boolean {
  return resolveSameOriginEndpoint(endpoint) !== null;
}
