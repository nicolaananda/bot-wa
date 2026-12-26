'use strict'
// No user enumeration, reassignment, pool edits or shared license-cache access.
async function repair(hosts, { request, apply = false, eligible = () => true } = {}) {
  const results = []; const seen = new Set()
  for (const host of hosts) {
    if (host.disabledAt || !eligible(host)) continue
    const result = { userId: host.userId, ok: false, actions: [] }
    results.push(result)
    try {
      if (!host.userId || host.userId === 'me') throw Object.assign(new Error(), { repairCode: 'EXPLICIT_USER_REQUIRED' })
      const call = (method, url, data) => request(method, url, { creds: host, ...(data ? { data } : {}) })
      let user = await call('GET', `/users/${encodeURIComponent(host.userId)}`)
      if (!user.id || user.status !== 'active') throw Object.assign(new Error(), { repairCode: 'USER_NOT_ACTIVE' })
      if (host.userId.includes('@') && String(user.email || '').toLowerCase() !== host.userId.toLowerCase()) throw Object.assign(new Error(), { repairCode: 'IDENTITY_MISMATCH' })
      const identity = `${host.accountId}:${user.id}`
      if (seen.has(identity)) { results.pop(); continue }
      seen.add(identity)
      const base = `/users/${encodeURIComponent(user.id)}`
      let settings = await call('GET', `${base}/settings`)
      const ready = () => [2, 3].includes(Number(user.type)) && settings.feature?.large_meeting === true && Number(settings.feature.large_meeting_capacity) >= 1000
      result.before = { type: user.type, largeMeeting: settings.feature?.large_meeting === true, capacity: Number(settings.feature?.large_meeting_capacity) || 0 }
      if (apply && ![2, 3].includes(Number(user.type))) {
        if (Number(user.type) !== 1) throw Object.assign(new Error(), { repairCode: 'UNSUPPORTED_USER_TYPE' })
        await call('PATCH', base, { type: 2 }); result.actions.push('assign_paid_base')
        user = await call('GET', base)
        if (![2, 3].includes(Number(user.type))) throw Object.assign(new Error(), { repairCode: 'BASE_READBACK_FAILED' })
      }
      if (apply && (settings.feature?.large_meeting !== true || Number(settings.feature.large_meeting_capacity) < 1000)) {
        await call('PATCH', `${base}/settings`, { feature: { large_meeting: true, large_meeting_capacity: Math.max(1000, Number(settings.feature?.large_meeting_capacity) || 0) } })
        result.actions.push('assign_large_meeting')
      }
      if (apply) { user = await call('GET', base); settings = await call('GET', `${base}/settings`) }
      result.after = { type: user.type, largeMeeting: settings.feature?.large_meeting === true, capacity: Number(settings.feature?.large_meeting_capacity) || 0 }
      result.ok = ready(); result.reason = result.ok ? null : (apply ? 'FINAL_READBACK_FAILED' : 'NEEDS_REPAIR')
    } catch (e) {
      result.reason = e.repairCode || 'API_ERROR'
      result.httpStatus = Number(e.status || e.response?.status) || null
      result.apiCode = typeof e.response?.code === 'number' ? e.response.code : null
      // Never persist exception text, response payloads, credentials or Axios config.
    }
  }
  return results
}
// Pool placement is not entitlement evidence. Only a 1000-pool parent or an
// operator-approved durable parent mapping permits the 1000-capacity target.
function selectHosts(pools, approvedParents = []) {
  const parents = new Set(approvedParents.filter(p => typeof p === 'string' && p))
  for (const h of pools[1000] || []) if (h.accountId) parents.add(h.accountId)
  const hosts = []; const excluded = []
  for (const tier of [300, 500, 1000]) for (const host of pools[tier] || []) {
    if (host.accountId && parents.has(host.accountId)) hosts.push(host)
    else excluded.push({ tier, reason: 'NO_1000_PARENT_EVIDENCE' })
  }
  return { hosts, excluded }
}
module.exports = { repair, selectHosts }
