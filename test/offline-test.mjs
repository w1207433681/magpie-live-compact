import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawn, execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const pluginDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const tempHome = fs.mkdtempSync(path.join(os.tmpdir(), 'mlc-test-'))
process.env.CODEX_HOME = tempHome

const { onRequest, onResponse, unbindSession } = await import('../hooks.js')
const { state } = await import('../src/shadow.js')
const { context } = await import('../src/context.js')
const { handle } = await import('../src/index.js')

const sessionId = 'test-session-' + Date.now().toString(36)
const reports = []
const makeCtx = () => ({
  protocol: 'responses',
  path: '/backend-api/codex/responses',
  session: sessionId,
  agent: 'codex',
  model: 'deepseek-test',
  options: { agents: ['codex'], guard: 'auto', codexHome: tempHome },
  report: (code, bytes) => reports.push([code, bytes]),
})

const bigOutput = 'line of shell output with details\n'.repeat(1200)
function buildInput(turnCount) {
  const items = [
    { role: 'system', content: 'You are a coding agent.' },
  ]
  for (let t = 1; t <= turnCount; t++) {
    items.push({ role: 'user', content: `Task ${t}: inspect the system and report.` })
    for (let c = 1; c <= 3; c++) {
      const callId = `call_t${t}_${c}`
      items.push({ type: 'function_call', name: 'exec', call_id: callId, arguments: JSON.stringify({ command: `dir /s c:\\folder${t}_${c}` }) })
      items.push({ type: 'function_call_output', call_id: callId, output: bigOutput + `\nunique-marker-${t}-${c}` })
    }
  }
  return items
}

try {
  // 1. First request: Layer 2 should bind and archive large tool outputs.
  const input1 = buildInput(3)
  const result1 = onRequest({ model: 'deepseek-test', input: input1 }, makeCtx())
  assert.ok(result1, 'expected onRequest to rewrite large tool outputs')
  assert.ok(result1.input.length >= input1.length, 'notice may be appended')
  assert.ok(JSON.stringify(result1.input).includes('[shadow:ingress:'), 'large outputs replaced by preview')
  assert.ok(reports.at(-1)[0] === 'ready', 'report uses valid host code ready')

  let s = state(tempHome, sessionId)
  assert.equal(s.proxy.pid, process.pid, 'proxy bound to current process')
  assert.ok(s.archived >= 6, 'multiple wire outputs archived')
  console.log('[1] preview projection + report(ready) OK, archived =', s.archived)

  // 2. onResponse records usage from reply payload.
  onResponse({ response: { model: 'deepseek-test', usage: { input_tokens: 85000, output_tokens: 400, input_tokens_details: { cached_tokens: 60000 } } } }, makeCtx())
  s = state(tempHome, sessionId)
  assert.equal(s.usage.input_tokens, 85000)
  console.log('[2] onResponse usage recording OK')

  // 3. Layer 1 PostToolUse yields while proxyActive.
  const l1Out = handle(tempHome, { hook_event_name: 'PostToolUse', session_id: sessionId, tool_name: 'exec', tool_response: 'x'.repeat(20000) })
  assert.deepEqual(l1Out, {}, 'Layer 1 PostToolUse yields to active Layer 2')
  console.log('[3] Layer 1 yields while Layer 2 proxy active OK')

  // 4. Real MCP stdio server: list tools and call map + replace using the same state.
  const mcpPath = path.join(pluginDir, 'src', 'mcp-server.js')
  const mcpResult = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [mcpPath, tempHome], { stdio: ['pipe', 'pipe', 'pipe'] })
    let buffer = ''
    const replies = []
    let sentReplace = false
    const watchdog = setTimeout(() => { child.kill(); reject(new Error('MCP stdio test timed out')) }, 15000)
    child.stdout.on('data', (chunk) => {
      buffer += chunk.toString()
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        if (line.trim()) replies.push(JSON.parse(line))
      }
      const mapReply = replies.find((r) => r.id === 3)
      if (mapReply && !sentReplace) {
        sentReplace = true
        const mapText = JSON.parse(mapReply.result.content[0].text)
        const nonLocked = (mapText.groups || []).filter((g) => !g.locked)
        if (!nonLocked.length) {
          clearTimeout(watchdog)
          child.kill()
          reject(new Error('no non-locked groups to replace in test'))
          return
        }
        const startId = nonLocked[0].id
        send(4, 'tools/call', {
          name: 'live_compact_context',
          arguments: { action: 'replace', changes: [{ start_id: startId, end_id: startId, text: 'Test summary: preserved constraint and evidence.' }] },
          _meta: { threadId: sessionId },
        })
      }
      if (replies.some((r) => r.id === 4)) {
        clearTimeout(watchdog)
        child.kill()
        resolve(replies)
      }
    })
    child.on('error', reject)
    const send = (id, method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    send(1, 'initialize', {})
    send(2, 'tools/list', {})
    send(3, 'tools/call', { name: 'live_compact_context', arguments: { action: 'map' }, _meta: { threadId: sessionId } })
  })
  assert.equal(mcpResult[0].result.serverInfo.name, 'live_compact')
  const replaceReply = JSON.parse(mcpResult.find((r) => r.id === 4).result.content[0].text)
  assert.ok((replaceReply.replacements ?? state(tempHome, sessionId).replacements) >= 1, 'replace applied through real MCP stdio: ' + JSON.stringify(replaceReply))
  console.log('[4] real MCP stdio map + replace OK, state replacements =', state(tempHome, sessionId).replacements)

  // 5. Next onRequest applies the summary into outgoing input and preserves tools/model.
  const input2 = buildInput(4)
  const body2 = { model: 'deepseek-test', stream: true, tools: [{ type: 'function', name: 'exec' }], input: input2 }
  const result2 = onRequest(body2, makeCtx())
  assert.ok(result2, 'second projection rewrites body')
  assert.equal(result2.model, body2.model)
  assert.deepEqual(result2.tools, body2.tools)
  assert.ok(JSON.stringify(result2.input).includes('Test summary: preserved constraint and evidence.'), 'summary materialized in outgoing request')
  console.log('[5] summary materialized in subsequent request OK')

  // 6. Skip logging for previous_response_id and item_reference errors.
  const stateful = onRequest({ model: 'm', input: buildInput(1), previous_response_id: 'resp_123' }, makeCtx())
  assert.equal(stateful, undefined)
  const badRef = onRequest({ model: 'm', input: [{ type: 'item_reference', id: 'msg_1' }] }, makeCtx())
  assert.equal(badRef, undefined)
  const logText = fs.readFileSync(path.join(tempHome, 'live-compact', 'magpie-live-compact.log'), 'utf8')
  assert.ok(logText.includes('stateful-request'), 'stateful skip reason logged')
  assert.ok(logText.includes('project-error'), 'projection error reason logged')
  console.log('[6] skip/error logging OK')

  // 7. Disconnect returns control to Layer 1; unbind script clears all bindings.
  unbindSession(tempHome, sessionId)
  s = state(tempHome, sessionId)
  assert.equal(s.proxy, undefined, 'proxy disconnected')
  const l1After = handle(tempHome, { hook_event_name: 'UserPromptSubmit', session_id: sessionId, prompt: 'next task' })
  assert.ok(l1After.hookSpecificOutput || Object.keys(l1After).length === 0, 'Layer 1 hook runs normally after unbind')
  console.log('[7] Layer 1 handback after disconnect OK')

  // Second session bound, then cleaned by unbind.mjs script.
  onRequest({ input: buildInput(2) }, { ...makeCtx(), session: 'second-session-01' })
  const out = execFileSync(process.execPath, [path.join(pluginDir, 'src', 'unbind.mjs'), tempHome], { encoding: 'utf8' })
  assert.ok(JSON.parse(out).cleared >= 1, 'unbind.mjs clears proxy state')
  console.log('[8] unbind.mjs cleanup OK:', out.trim())

  console.log('ALL OFFLINE TESTS PASSED')
} finally {
  fs.rmSync(tempHome, { recursive: true, force: true })
}
