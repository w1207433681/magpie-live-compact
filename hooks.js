import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { project, disconnect } from './src/projection.js'
import { normalizeUsage, recordUsage, readTelemetry } from './src/telemetry.js'
import { state, directory, session } from './src/shadow.js'

const instance = randomUUID()
const boundSessions = new Set()
const rolloutCache = new Map()

function agentOf(ctx) {
  return String(ctx?.caller?.agent || ctx?.agent || 'magpie').trim().toLowerCase()
}

function allowed(ctx) {
  const agents = ctx?.options?.agents
  if (!Array.isArray(agents) || agents.length === 0) return true
  return agents.some((agent) => typeof agent === 'string' && agent.trim().toLowerCase() === agentOf(ctx))
}

function homeOf(ctx) {
  if (typeof ctx?.options?.codexHome === 'string' && ctx.options.codexHome.trim()) {
    const value = ctx.options.codexHome.trim()
    return value === '~/.codex' ? path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex') : value
  }
  return process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex')
}

function guardOf(ctx) {
  const value = ctx?.options?.guard ?? process.env.CODEX_LIVE_COMPACT_APPEND_ONLY_GUARD ?? 'auto'
  return value === 'on' || value === 'off' || value === 'auto' ? value : 'auto'
}

function maxStrikesOf(ctx) {
  const value = Number(ctx?.options?.maxStrikes)
  return Number.isSafeInteger(value) && value > 0 ? value : 6
}

function sessionIdOf(body, ctx) {
  const candidates = [
    body?.metadata?.thread_id,
    body?.metadata?.session_id,
    body?.prompt_cache_key,
    ctx?.session,
    ctx?.thread_id,
  ]
  for (const value of candidates) {
    if (typeof value !== 'string' || !value.trim()) continue
    try { return session(value.trim()) } catch { /* try next candidate */ }
  }
  return undefined
}

function findRollout(home, id) {
  const cached = rolloutCache.get(id)
  if (cached) {
    try { if (fs.statSync(cached).isFile()) return cached } catch { /* refresh */ }
  }
  const root = path.join(home, 'sessions')
  const targetSuffix = '-' + id + '.jsonl'
  const walk = (dir, depth) => {
    if (depth > 4) return undefined
    let entries
    try { entries = fs.readdirSync(dir, { withFileTypes: true }) } catch { return undefined }
    for (const entry of entries) {
      if (entry.isFile() && entry.name.startsWith('rollout-') && entry.name.endsWith(targetSuffix)) {
        return path.join(dir, entry.name)
      }
    }
    for (const entry of entries.filter((e) => e.isDirectory()).reverse()) {
      const found = walk(path.join(dir, entry.name), depth + 1)
      if (found) return found
    }
    return undefined
  }
  const found = walk(root, 0)
  if (found) rolloutCache.set(id, found)
  return found
}

function localTelemetry(home, id) {
  try {
    const transcript = findRollout(home, id)
    if (!transcript) return {}
    return readTelemetry(home, { transcript_path: transcript, session_id: id })
  } catch {
    return {}
  }
}

function logLine(home, entry) {
  try {
    const dir = path.join(home, 'live-compact')
    directory(dir)
    const file = path.join(dir, 'magpie-live-compact.log')
    try {
      if (fs.statSync(file).size > 2 * 1024 * 1024) fs.writeFileSync(file, '')
    } catch { /* missing log file is fine */ }
    fs.appendFileSync(file, JSON.stringify({ t: new Date().toISOString(), instance: instance.slice(0, 8), ...entry }) + '\n')
  } catch { /* logging is best-effort */ }
}

function extractReplyPayload(reply) {
  if (!reply || typeof reply !== 'object') return undefined
  if (reply.response && typeof reply.response === 'object') return reply.response
  if (reply.output || reply.usage || reply.id) return reply
  if (Array.isArray(reply.events)) {
    for (let i = reply.events.length - 1; i >= 0; i--) {
      const candidate = extractReplyPayload(reply.events[i])
      if (candidate?.usage) return candidate
    }
  }
  return reply
}

export function onRequest(body, ctx) {
  if (!body || typeof body !== 'object') return undefined
  if (!allowed(ctx)) return undefined

  const protocol = String(ctx?.protocol || (String(ctx?.path || '').includes('/responses') ? 'responses' : '')).toLowerCase()
  const field = protocol === 'responses' ? 'input' : protocol === 'chat' ? 'messages' : undefined
  const home = homeOf(ctx)
  const sessionId = sessionIdOf(body, ctx)

  if (!field || !Array.isArray(body[field])) {
    logLine(home, { session: sessionId, outcome: 'skipped', reason: 'unsupported-protocol', protocol: protocol || 'unknown' })
    return undefined
  }
  if (body.previous_response_id || body.conversation) {
    logLine(home, { session: sessionId, outcome: 'skipped', reason: 'stateful-request' })
    return undefined
  }
  if (!sessionId) {
    logLine(home, { outcome: 'skipped', reason: 'no-session', rawSession: String(ctx?.session || '').slice(0, 64) })
    return undefined
  }

  try {
    directory(home)
    const original = body[field]
    let format = field
    if (field === 'input' && original.some((item) => item && item.role === 'tool')) {
      format = 'messages'
    }
    const telemetry = localTelemetry(home, sessionId)
    const window = body.model_context_window ?? telemetry.window
    const requestId = randomUUID()
    const projected = project(home, sessionId, format, original, {
      instance,
      request: requestId,
      guard: guardOf(ctx),
      maxStrikes: maxStrikesOf(ctx),
      model: typeof ctx?.model === 'string' ? ctx.model : typeof body.model === 'string' ? body.model : undefined,
      window,
    })
    boundSessions.add(home + '\0' + sessionId)

    const changed = projected.length !== original.length || projected.some((item, index) => item !== original[index])
    if (!changed) {
      logLine(home, { session: sessionId, outcome: 'unchanged', groups: projected.length })
      return undefined
    }

    const bytesBefore = Buffer.byteLength(JSON.stringify(original))
    const bytesAfter = Buffer.byteLength(JSON.stringify(projected))
    logLine(home, { session: sessionId, outcome: 'projected', format, bytesBefore, bytesAfter, groups: projected.length })
    ctx?.report?.('ready', Math.min(32768, Math.max(0, bytesBefore - bytesAfter)))
    return { ...body, [field]: projected }
  } catch (error) {
    logLine(home, { session: sessionId, outcome: 'skipped', reason: 'project-error', message: String(error?.message || error).slice(0, 200) })
    return undefined
  }
}

export function onResponse(reply, ctx) {
  if (!reply || typeof reply !== 'object' || !allowed(ctx)) return
  const home = homeOf(ctx)
  let sessionId
  try {
    sessionId = session(ctx?.session)
  } catch {
    try { sessionId = session(ctx?.request?.metadata?.thread_id) } catch { return }
  }
  const payload = extractReplyPayload(reply)
  const usage = normalizeUsage(payload?.usage)
  const telemetry = usage ? {} : localTelemetry(home, sessionId)
  if (!usage && !telemetry.usage) return
  try {
    state(home, sessionId, (sessionState) => {
      if (sessionState.proxy?.instance !== instance) return
      recordUsage(
        sessionState,
        usage || telemetry.usage,
        payload?.model ?? telemetry.model ?? ctx?.model,
        payload?.model_context_window ?? telemetry.window,
      )
    })
  } catch {
    // Telemetry is best-effort.
  }
}

export function unbindSession(home, id, ownerInstance = instance) {
  try { disconnect(home, id, ownerInstance) } catch { /* ignore */ }
}

process.once('exit', () => {
  for (const token of boundSessions) {
    const index = token.indexOf('\0')
    const home = token.slice(0, index)
    const id = token.slice(index + 1)
    try { disconnect(home, id, instance) } catch { /* ignore */ }
  }
})
