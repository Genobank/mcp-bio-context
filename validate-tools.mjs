#!/usr/bin/env node
/**
 * validate-tools.mjs — the dist-only-commands build guard for mcp-bio-context.
 *
 * `npm run build` (tsc) can silently drop a tool registration, leave a switch
 * case without a matching tool def, or (in slim mode, where bio_invoke is the
 * ENTIRE sensitive surface) break the bio_invoke dispatch graph. This guard
 * FAILS the build (exit 1) on any of:
 *
 *   TOOL/CASE integrity (src and dist):
 *     - a tool in the TOOLS array has no matching dispatch `case`,
 *     - a `case` has no matching tool def (dead / duplicate case),
 *     - a tool name or case appears more than once (duplicate),
 *     - the TOOLS name set differs between src/index.ts and dist/index.js
 *       (the compile stripped or mangled a registration).
 *
 *   bio_invoke DISPATCH GRAPH (dist):
 *     - a LOCAL_CAPS capability whose `tool` has no LOCAL_HANDLERS entry,
 *     - a LOCAL_HANDLERS entry referenced by no capability,
 *     - a referenced skill doc (incl. the remote-dispatch fallback) with no
 *       skills/<skill>.SKILL.md on disk.
 *
 * Bounding the TOOLS array is done over a STRING-MASKED copy so brackets inside
 * description/pattern string literals cannot truncate the block.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SRC_INDEX = path.join(__dirname, 'src', 'index.ts');
const DIST_INDEX = path.join(__dirname, 'dist', 'index.js');
const DIST_CATALOG = path.join(__dirname, 'dist', 'catalog_client.js');
const SKILLS_DIR = path.join(__dirname, 'skills');

let failed = false;
const fail = m => { console.error('  ✗ ' + m); failed = true; };
const ok = m => console.log('  ✓ ' + m);

// Length-preserving mask of string CONTENTS, line comments, and block comments
// (replaced with spaces, newlines kept), so brackets/quotes inside any of them
// cannot affect structural scanning. Crucially this skips comments BEFORE
// treating quotes as string starts, so an apostrophe in a comment ("agent's")
// is never mistaken for a string delimiter.
function maskStrings(text) {
  const out = text.split('');
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    // line comment
    if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') { out[i] = ' '; i++; }
      continue;
    }
    // block comment
    if (c === '/' && text[i + 1] === '*') {
      out[i] = ' '; out[i + 1] = ' '; i += 2;
      while (i < n && !(text[i] === '*' && text[i + 1] === '/')) { if (text[i] !== '\n') out[i] = ' '; i++; }
      if (i < n) { out[i] = ' '; out[i + 1] = ' '; i += 2; }
      continue;
    }
    // string literal
    if (c === "'" || c === '"' || c === '`') {
      const quote = c;
      i++;
      while (i < n) {
        if (text[i] === '\\') { out[i] = ' '; if (i + 1 < n) out[i + 1] = ' '; i += 2; continue; }
        if (text[i] === quote) break;
        if (text[i] !== '\n') out[i] = ' ';
        i++;
      }
      i++;
      continue;
    }
    i++;
  }
  return out.join('');
}

function toolArrayBounds(text) {
  const masked = maskStrings(text);
  const decl = masked.indexOf('const TOOLS');
  if (decl < 0) return null;
  const open = masked.indexOf('[', decl);
  if (open < 0) return null;
  let depth = 0;
  for (let i = open; i < masked.length; i++) {
    if (masked[i] === '[') depth++;
    else if (masked[i] === ']') { depth--; if (depth === 0) return [open, i]; }
  }
  return null;
}

function toolNames(text) {
  const b = toolArrayBounds(text);
  if (!b) return null;
  const block = text.slice(b[0], b[1] + 1);
  return [...block.matchAll(/name:\s*'([a-z0-9_]+)'/g)].map(m => m[1]); // RAW (dups kept)
}

function caseNames(text) {
  return [...text.matchAll(/case\s+'([a-z0-9_]+)':/g)].map(m => m[1]); // RAW (dups kept)
}

function dupsOf(arr) {
  const seen = new Set(), dups = new Set();
  for (const x of arr) { if (seen.has(x)) dups.add(x); else seen.add(x); }
  return [...dups];
}
const uniq = a => [...new Set(a)];
const diff = (a, b) => a.filter(x => !b.includes(x));

console.log('validate-tools: mcp-bio-context tool/case + dispatch-graph integrity');

// ── TOOL/CASE integrity (src + dist) ──
for (const file of [SRC_INDEX, DIST_INDEX]) {
  const label = path.relative(__dirname, file);
  if (!fs.existsSync(file)) { fail(`${label} not found (did tsc run?)`); continue; }
  const text = fs.readFileSync(file, 'utf8');
  const toolsRaw = toolNames(text);
  const casesRaw = caseNames(text);
  if (!toolsRaw) { fail(`${label}: could not locate the TOOLS array`); continue; }
  const tools = uniq(toolsRaw), cases = uniq(casesRaw);
  const dupTools = dupsOf(toolsRaw), dupCases = dupsOf(casesRaw);
  if (dupTools.length) fail(`${label}: duplicate tool definitions: ${dupTools.join(', ')}`);
  if (dupCases.length) fail(`${label}: duplicate dispatch cases: ${dupCases.join(', ')}`);
  const toolsNoCase = diff(tools, cases);
  const casesNoTool = diff(cases, tools);
  if (toolsNoCase.length) fail(`${label}: tools with no dispatch case: ${toolsNoCase.join(', ')}`);
  if (casesNoTool.length) fail(`${label}: dispatch cases with no tool def: ${casesNoTool.join(', ')}`);
  if (!dupTools.length && !dupCases.length && !toolsNoCase.length && !casesNoTool.length)
    ok(`${label}: ${tools.length} tools, all dispatchable, no dups, no orphan cases`);
}

// ── src ↔ dist parity (strip detector) ──
if (fs.existsSync(SRC_INDEX) && fs.existsSync(DIST_INDEX)) {
  const s = uniq(toolNames(fs.readFileSync(SRC_INDEX, 'utf8')) || []);
  const d = uniq(toolNames(fs.readFileSync(DIST_INDEX, 'utf8')) || []);
  const dropped = diff(s, d), extra = diff(d, s);
  if (dropped.length) fail(`tools in src MISSING from dist (build stripped them): ${dropped.join(', ')}`);
  if (extra.length) fail(`tools in dist but not in src (stale dist): ${extra.join(', ')}`);
  if (!dropped.length && !extra.length) ok(`src ↔ dist tool sets match (${s.length})`);
}

// ── bio_invoke dispatch graph (dist) ──
if (fs.existsSync(DIST_INDEX) && fs.existsSync(DIST_CATALOG)) {
  const idx = fs.readFileSync(DIST_INDEX, 'utf8');
  const cat = fs.readFileSync(DIST_CATALOG, 'utf8');

  // LOCAL_HANDLERS keys: `key: handle_...` inside the LOCAL_HANDLERS object.
  const lhStart = idx.indexOf('LOCAL_HANDLERS');
  const handlerKeys = lhStart >= 0
    ? uniq([...idx.slice(lhStart, lhStart + 2000).matchAll(/(\w+):\s*handle_/g)].map(m => m[1]))
    : [];

  // LOCAL_CAPS capability tools + referenced skills (from catalog_client).
  const capTools = uniq([...cat.matchAll(/tool:\s*'([a-z0-9_]+)'/g)].map(m => m[1]));
  const referencedSkills = uniq([...cat.matchAll(/skill:\s*'([a-z][a-z-]*)'/g)].map(m => m[1]));
  // The remote-dispatch fallback doc must always exist (security fallback).
  if (cat.includes("'remote-dispatch'")) referencedSkills.push('remote-dispatch');

  if (!handlerKeys.length) fail('could not extract LOCAL_HANDLERS keys from dist/index.js');
  if (!capTools.length) fail('could not extract LOCAL_CAPS tool fields from dist/catalog_client.js');

  const capNoHandler = diff(capTools, handlerKeys);
  const handlerNoCap = diff(handlerKeys, capTools);
  if (capNoHandler.length) fail(`LOCAL_CAPS tools with no LOCAL_HANDLERS entry: ${capNoHandler.join(', ')}`);
  if (handlerNoCap.length) fail(`LOCAL_HANDLERS entries referenced by no capability: ${handlerNoCap.join(', ')}`);
  if (!capNoHandler.length && !handlerNoCap.length && capTools.length)
    ok(`dispatch graph: ${capTools.length} caps ↔ ${handlerKeys.length} handlers all matched`);

  const missingDocs = uniq(referencedSkills).filter(
    s => !fs.existsSync(path.join(SKILLS_DIR, `${s}.SKILL.md`))
  );
  if (missingDocs.length) fail(`gated capabilities reference missing skill docs: ${missingDocs.map(s => s + '.SKILL.md').join(', ')}`);
  else if (referencedSkills.length) ok(`all ${uniq(referencedSkills).length} referenced skill docs present`);
}

if (failed) {
  console.error('\nvalidate-tools: FAILED — build blocked.');
  process.exit(1);
}
console.log('validate-tools: OK');
