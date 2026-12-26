'use strict'
require('dotenv').config({ path: require('path').join(__dirname, '..', '.env'), quiet: true })
const fs = require('fs')
const pool = require('../lib/zoom-pool')
const { repair, selectHosts } = require('../lib/zoom1000-repair')
const { zoomRequest } = require('../lib/zoom-client')
async function main() {
  const apply = process.argv.includes('--apply')
  const mappingPath = require('path').join(__dirname, '..', 'config', 'zoom1000-repair-parents.json')
  const mapping = fs.existsSync(mappingPath) ? JSON.parse(fs.readFileSync(mappingPath, 'utf8')) : { parents: [] }
  if (!Array.isArray(mapping.parents) || mapping.parents.some(p => typeof p !== 'string' || !p)) throw new Error('INVALID_PARENT_MAPPING')
  const pools = Object.fromEntries([300, 500, 1000].map(tier => [tier, pool.loadPool(tier)]))
  const scope = selectHosts(pools, mapping.parents)
  const results = await repair(scope.hosts, { request: zoomRequest, apply, eligible: h => pool.getHostExpiryStatus(h).ok })
  const snapshot = { at: new Date().toISOString(), apply, scope: { poolCounts: Object.fromEntries(Object.entries(pools).map(([tier, hosts]) => [tier, hosts.length])), selectedRecords: scope.hosts.length, excluded: scope.excluded }, total: results.length, verified: results.filter(r => r.ok).length, results }
  const dir = '/var/lib/bot-wa-zoom1000-repair'
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 })
  if (apply && (!results.length || results.some(r => !r.ok))) {
    const { sendOperationalAlert } = require('../lib/telegram-notifier')
    snapshot.alertDelivered = await sendOperationalAlert(`Zoom1000 pool repair: ${snapshot.verified}/${snapshot.total} verified; inspect bot-wa-zoom1000-repair.service and private latest.json`)
  }
  const text = JSON.stringify(snapshot)
  const name = apply ? 'latest.json' : 'discovery.json'
  fs.writeFileSync(`${dir}/${name}.tmp`, text + '\n', { mode: 0o600 })
  fs.renameSync(`${dir}/${name}.tmp`, `${dir}/${name}`)
  fs.appendFileSync(`${dir}/history.jsonl`, text + '\n', { mode: 0o600 })
  console.log(text)
  process.exit(results.length && results.every(r => r.ok) ? 0 : 2)
}
main().catch(() => { console.error('ZOOM1000_REPAIR_RUNTIME_FAILURE'); process.exit(1) })
