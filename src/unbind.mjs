import fs from 'node:fs'
import path from 'node:path'
import { state } from './shadow.js'

const home = process.argv[2] || process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME || '', '.codex')
const dir = path.join(home, 'live-compact', 'state')
let cleared = 0
for (const name of fs.readdirSync(dir)) {
  if (!name.endsWith('.json')) continue
  const id = name.slice(0, -5)
  try {
    state(home, id, (s) => {
      if (s.proxy) {
        delete s.proxy
        cleared++
      }
    })
  } catch { /* skip unreadable state */ }
}
console.log(JSON.stringify({ home, cleared }))
