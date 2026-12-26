#!/usr/bin/env node
// Re-apply this project's local divergence from upstream codex-live-compact
// onto src/projection.js. Idempotent: run it after copying fresh upstream core
// files. If upstream's target block changed so the patch no longer matches, it
// aborts WITHOUT writing and tells you a manual merge is required.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const file = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'projection.js')
const raw = fs.readFileSync(file, 'utf8')
// Match against LF regardless of the working-copy EOL (Windows autocrlf => CRLF),
// then write back using whichever EOL the file already had.
const eol = raw.includes('\r\n') ? '\r\n' : '\n'
const src = raw.replace(/\r\n/g, '\n')

const alreadyPatched = src.includes('protectedTurn') && src.includes('maxStrikes') &&
  !src.includes('lastProtectedIndex') && !src.includes('s.strikes>=2')
if (alreadyPatched) {
  console.log('[core-patch] already applied — src/projection.js is up to date, nothing to do.')
  process.exit(0)
}

const steps = [
  {
    name: 'auto guard: protect current turn only (protectedTurn replaces lastProtectedIndex)',
    from: [
      "  const active = items.findLastIndex(m=>m?.role==='user')",
      "  const lastProtectedIndex = guard==='auto' ? items.findLastIndex(signed) : -1",
    ].join('\n'),
    to: [
      "  const active = items.findLastIndex(m=>m?.role==='user')",
      "  // Magpie multi-model routing: only the current turn's signed reasoning must stay",
      "  // intact. Older signed spans are safe to fold once their turn is done, so auto",
      "  // must not lock the whole history prefix (upstream 0.2.1 did, freezing folding).",
      "  const protectedTurn = guard==='auto' && items.slice(Math.max(active,0)).some(signed)",
    ].join('\n'),
  },
  {
    name: 'lock scope: lock only the current turn when protectedTurn',
    from: [
      "    const locked = guard==='on' || first<=lastProtectedIndex || batch.some(instructions) ||",
      "      (first<=active && active<=i)",
    ].join('\n'),
    to: [
      "    const locked = guard==='on' || batch.some(instructions) ||",
      "      (first<=active && active<=i) ||",
      "      (protectedTurn && i>=active)",
    ].join('\n'),
  },
  {
    name: 'protectedPrefix reflects protectedTurn',
    from: "  return {groups,protectedPrefix:guard==='on' || lastProtectedIndex>=0}",
    to: "  return {groups,protectedPrefix:guard==='on' || protectedTurn}",
  },
  {
    name: 'project(): expose maxStrikes option (default 6)',
    from: "export function project(home,id,format,items,{instance,request,guard='auto',model,window}) {",
    to: "export function project(home,id,format,items,{instance,request,guard='auto',model,window,maxStrikes=6}) {",
  },
  {
    name: 'notice braking uses maxStrikes instead of hardcoded 2',
    from: "      if (d.shouldNotify && !(s.strikes>=2)) {",
    to: "      if (d.shouldNotify && !(s.strikes>=maxStrikes)) {",
  },
]

let out = src
const failed = []
for (const step of steps) {
  if (!out.includes(step.from)) { failed.push(step.name); continue }
  out = out.replace(step.from, step.to)
}

if (failed.length) {
  console.error('[core-patch] ABORT — could not apply these step(s) against the current src/projection.js:')
  for (const n of failed) console.error('  - ' + n)
  console.error('[core-patch] Upstream src/projection.js likely changed. Merge manually, then re-run. Nothing written.')
  process.exit(1)
}

const sane = out.includes('protectedTurn') && out.includes('maxStrikes') &&
  !out.includes('lastProtectedIndex') && !out.includes('s.strikes>=2')
if (!sane) {
  console.error('[core-patch] ABORT — result failed sanity check. Nothing written.')
  process.exit(1)
}

fs.writeFileSync(file, out.replace(/\n/g, eol))
console.log('[core-patch] applied ' + steps.length + ' step(s) to src/projection.js.')
