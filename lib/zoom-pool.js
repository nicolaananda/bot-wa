const hostIdentity = (host) => JSON.stringify([String(host.accountId || '').trim(), String(host.userId || 'me').trim().toLowerCase()])
/**
 * Zoom Host Pool — manage Zoom Server-to-Server OAuth account pools per
 * meeting tier (100p, 300p, 500p, 1000p), and find the first host that
 * is free at a requested time window.
 *
 * Pool files (per tier):
 *   config/zoom-pool-100.json   (100 participants)
 *   config/zoom-pool-300.json   (300 participants)
 *   config/zoom-pool-500.json   (500 participants)
 *   config/zoom-pool-1000.json  (1000 participants)
 *
 * Backwards compat: if config/zoom-pool-100.json doesn't exist but
 * config/zoom-pool.json does, the legacy file is used for tier 100.
 *
 * Per-pool entry format:
 *   { label, accountId, clientId, clientSecret, userId?, timezone?,
 *     concurrentMeetings?, exp?, notes? }
 *
 * concurrentMeetings (optional) — how many concurrent meetings the host
 * licence allows. Default: see TIER_DEFAULT_CONCURRENT below. Zoom 300p
 * licences ship with 2 concurrent slots; 100p/500p/1000p with 1.
 */

const fs = require('fs')
const path = require('path')
const zoomClient = require('./zoom-client')
const zoomLicense = require('./zoom-license')
const zoomBackdate = require('./zoom-backdate')

const VALID_TIERS = [100, 300, 500, 1000]

// How many concurrent meetings each tier's licence usually supports.
// Zoom 300p licence: 2 concurrent. Others: 1.
const TIER_DEFAULT_CONCURRENT = {
  100: 1,
  300: 2,
  500: 1,
  1000: 1,
}

const CONFIG_DIR = path.join(__dirname, '..', 'config')
const LEGACY_POOL_FILE = path.join(CONFIG_DIR, 'zoom-pool.json')

function poolFileForTier(tier) {
  return path.join(CONFIG_DIR, `zoom-pool-${tier}.json`)
}

function isValidTier(tier) {
  return VALID_TIERS.includes(Number(tier))
}

// Per-tier cache
const cacheByTier = new Map() // tier -> { pool, mtimeMs, file }
const inFlightHostAccounts = new Set()
const hostLatency = new Map()

function latencyFor(accountId) {
  return hostLatency.has(accountId) ? hostLatency.get(accountId) : Number.MAX_SAFE_INTEGER
}

function stableFirst(candidates) {
  return candidates
    .map((item, index) => ({ ...item, index }))
    .sort((a, b) => latencyFor(a.host.accountId) - latencyFor(b.host.accountId) || a.index - b.index)
    .map(({ index, ...item }) => item)
}

async function timedLicenseGate(host, tier, poolTier) {
  const started = Date.now()
  const result = await _evaluateLicenseGate(host, tier, poolTier)
  const elapsed = Date.now() - started
  const previous = hostLatency.get(host.accountId)
  hostLatency.set(host.accountId, previous == null ? elapsed : Math.round(previous * 0.8 + elapsed * 0.2))
  return result
}

function normalizeExp(value) {
  if (value == null) return null
  const raw = String(value).trim()
  if (!raw) return null
  const m = raw.match(/^(\d{2})\/(\d{2})\/(\d{4})$/)
  if (!m) return null
  const [, dd, mm, yyyy] = m
  const iso = `${yyyy}-${mm}-${dd}`
  const dt = new Date(`${iso}T00:00:00.000Z`)
  if (Number.isNaN(dt.getTime())) return null
  if (dt.toISOString().slice(0, 10) !== iso) return null
  return raw
}

function getExpTimestamp(value) {
  const normalized = normalizeExp(value)
  if (!normalized) return null
  const [dd, mm, yyyy] = normalized.split('/')
  // Pool EXP dates are Indonesian business dates: end of day WIB (UTC+7).
  return Date.UTC(Number(yyyy), Number(mm) - 1, Number(dd), 16, 59, 59, 999)
}

function getHostExpiryStatus(host, startAtUtcMs = Date.now(), durationMinutes) {
  const exp = normalizeExp(host && host.exp)
  if (!exp) return { ok: true, exp: null, expiresAtUtcMs: null }

  const start = Number(startAtUtcMs)
  if (!Number.isFinite(start)) {
    return { ok: false, exp, status: 'expired', reason: 'BOOKING_START_INVALID', detail: 'Waktu mulai booking tidak valid.', expiresAtUtcMs: null }
  }
  if (durationMinutes !== undefined && (!Number.isFinite(durationMinutes) || durationMinutes < 0)) {
    return { ok: false, exp, status: 'expired', reason: 'BOOKING_DURATION_INVALID', detail: 'Durasi booking tidak valid.', expiresAtUtcMs: null }
  }

  const expiresAtUtcMs = getExpTimestamp(exp)
  if (!expiresAtUtcMs) {
    return {
      ok: false,
      exp,
      status: 'expired',
      reason: 'ACCOUNT_EXP_INVALID',
      detail: `EXP host tidak valid: ${exp}`,
      expiresAtUtcMs: null,
    }
  }

  const bookingEndUtcMs = start + (durationMinutes || 0) * 60_000
  if (bookingEndUtcMs > expiresAtUtcMs) {
    return {
      ok: false,
      exp,
      status: 'expired',
      reason: start > expiresAtUtcMs ? 'ACCOUNT_EXPIRED' : 'ACCOUNT_EXPIRES_DURING_BOOKING',
      detail: `EXP host ${exp} tidak mencakup seluruh jadwal meeting ini.`,
      expiresAtUtcMs,
    }
  }

  return { ok: true, exp, expiresAtUtcMs }
}

function buildExpiredHostReason(host, expiryStatus) {
  return {
    label: host.label,
    status: expiryStatus.status || 'expired',
    reason: expiryStatus.reason || 'ACCOUNT_EXPIRED',
    detail: expiryStatus.detail,
    exp: expiryStatus.exp || null,
    expiresAtUtcMs: expiryStatus.expiresAtUtcMs || null,
  }
}

function sanitize(entry, index, tier) {
  if (!entry || typeof entry !== 'object') return null
  const accountId = String(entry.accountId || '').trim()
  const clientId = String(entry.clientId || '').trim()
  const clientSecret = String(entry.clientSecret || '').trim()
  if (!accountId || !clientId || !clientSecret) return null

  const userId = String(entry.userId || 'me').trim() || 'me'
  const label = String(entry.label || `Host #${index + 1}`).trim() || `Host #${index + 1}`
  const timezone = entry.timezone ? String(entry.timezone).trim() : null
  const notes = entry.notes ? String(entry.notes) : ''
  const exp = normalizeExp(entry.exp != null ? entry.exp : entry.EXP)
  const hostKey = /^\d{6}$/.test(String(entry.hostKey || '').trim())
    ? String(entry.hostKey).trim()
    : null

  // concurrentMeetings: allow per-host override, else fall back to tier default,
  // else 1. Clamped to >= 1.
  const tierDefault = TIER_DEFAULT_CONCURRENT[Number(tier)] || 1
  const rawConcurrent = Number(entry.concurrentMeetings)
  const concurrentMeetings =
    Number.isFinite(rawConcurrent) && rawConcurrent >= 1 ? Math.floor(rawConcurrent) : tierDefault

  // Health flags. Persisted across restarts so a sick host stays skipped
  // until owner enables it again or auto-recovery runs.
  const disabledAt = entry.disabledAt ? String(entry.disabledAt) : null
  const disabledReason = entry.disabledReason ? String(entry.disabledReason) : null
  const disabledDetail = entry.disabledDetail ? String(entry.disabledDetail) : null

  return {
    label,
    accountId,
    clientId,
    clientSecret,
    userId,
    timezone,
    notes,
    exp,
    hostKey,
    concurrentMeetings,
    disabledAt,
    disabledReason,
    disabledDetail,
  }
}

function loadFile(file) {
  const stat = fs.statSync(file) // throws ENOENT if missing
  const raw = fs.readFileSync(file, 'utf8')
  const parsed = JSON.parse(raw)
  if (!Array.isArray(parsed)) {
    throw new Error(`${file} must contain a JSON array at the top level`)
  }
  return { stat, parsed }
}

/**
 * Load the pool for a given tier.
 * Caches by mtime so edits in-place are picked up without restart.
 *
 * @param {number} tier
 * @returns {Array<object>} entries (may be empty)
 */
function loadPool(tier = 100) {
  if (!isValidTier(tier)) {
    throw new Error(`Invalid tier: ${tier}. Allowed: ${VALID_TIERS.join(', ')}`)
  }
  const tierKey = Number(tier)
  const tierFile = poolFileForTier(tierKey)

  // Try the tier-specific file first
  let resolvedFile = tierFile
  let stat
  let parsed
  try {
    const r = loadFile(tierFile)
    stat = r.stat
    parsed = r.parsed
  } catch (e) {
    if (e && e.code === 'ENOENT') {
      // Fallback: only tier 100 maps to legacy zoom-pool.json
      if (tierKey === 100) {
        try {
          const r = loadFile(LEGACY_POOL_FILE)
          stat = r.stat
          parsed = r.parsed
          resolvedFile = LEGACY_POOL_FILE
        } catch (e2) {
          if (e2 && e2.code === 'ENOENT') {
            cacheByTier.set(tierKey, { pool: [], mtimeMs: 0, file: tierFile })
            return []
          }
          throw e2
        }
      } else {
        cacheByTier.set(tierKey, { pool: [], mtimeMs: 0, file: tierFile })
        return []
      }
    } else {
      throw e
    }
  }

  // mtime cache
  const cached = cacheByTier.get(tierKey)
  if (cached && cached.file === resolvedFile && cached.mtimeMs === stat.mtimeMs) {
    return cached.pool
  }

  const cleaned = parsed.map((entry, i) => sanitize(entry, i, tierKey)).filter(Boolean)
  cacheByTier.set(tierKey, { pool: cleaned, mtimeMs: stat.mtimeMs, file: resolvedFile })
  return cleaned
}

function clearCache(tier) {
  if (tier == null) {
    cacheByTier.clear()
    return
  }
  cacheByTier.delete(Number(tier))
}

// Larger pools are fallback stock for smaller orders. Deduplicate account IDs
// so an account added to multiple pools is still one physical Zoom host.
function loadHostsForTier(tier = 100) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) {
    throw new Error(`Invalid tier: ${tier}. Allowed: ${VALID_TIERS.join(', ')}`)
  }

  const seen = new Set()
  const hosts = []
  // 100p orders may use spare 300p capacity, but not 500p/1000p stock.
  const eligibleTiers = tierKey === 100 ? [100, 300] : VALID_TIERS.filter((candidate) => candidate >= tierKey)
  for (const capacityTier of eligibleTiers) {
    for (const host of loadPool(capacityTier)) {
      if (seen.has(hostIdentity(host))) continue
      seen.add(hostIdentity(host))
      hosts.push({ host, capacityTier })
    }
  }
  return hosts
}

// Reasons that justify auto-marking a host as disabled in the pool file.
// API_ERROR is intentionally excluded — it's transient (scope/network).
const PERSISTENT_LICENSE_FAIL_REASONS = new Set([
  'BASIC_PLAN',
  'INACTIVE',
  'NO_LARGE_MEETING',
  'CAPACITY_TOO_LOW',
])

/**
 * Internal: evaluate one host for tier readiness with auto health-flag
 * management.
 *
 * Behavior:
 *   - If host has `disabledAt`, skip immediately. But once per call, attempt
 *     a force-refresh license check; if the host is now healthy, clear the
 *     flag and proceed (auto-recovery).
 *   - On healthy result: ensure `disabledAt` is cleared (idempotent).
 *   - On persistent failure (BASIC_PLAN/INACTIVE/NO_LARGE_MEETING/
 *     CAPACITY_TOO_LOW): mark disabled (idempotent → only fires listener
 *     once per transition).
 *   - On API_ERROR: do NOT mark, just skip this round.
 *
 * @returns {{healthy:true, verdict} | {healthy:false, hostReason}}
 */
async function _evaluateLicenseGate(host, tier, poolTier = tier) {
  // Pre-disabled host: try recovery once via forced refresh.
  if (host.disabledAt) {
    try {
      const recheck = await zoomLicense.checkHostForTier(host, tier, {
        forceRefresh: true,
      })
      if (recheck.ok) {
        enableHost(poolTier, { label: host.label })
        return { healthy: true, verdict: recheck }
      }
      return {
        healthy: false,
        hostReason: {
          label: host.label,
          status: 'disabled',
          reason: host.disabledReason || recheck.reason,
          detail: host.disabledDetail || zoomLicense.reasonText(recheck, tier),
          plan: recheck.plan || null,
          capacity: recheck.capacity || null,
          disabledAt: host.disabledAt,
        },
      }
    } catch {
      return {
        healthy: false,
        hostReason: {
          label: host.label,
          status: 'disabled',
          reason: host.disabledReason || 'UNKNOWN',
          detail: host.disabledDetail || 'host previously marked disabled',
          disabledAt: host.disabledAt,
        },
      }
    }
  }

  const verdict = await zoomLicense.checkHostForTier(host, tier)
  if (verdict.ok) {
    return { healthy: true, verdict }
  }
  if (PERSISTENT_LICENSE_FAIL_REASONS.has(verdict.reason)) {
    markHostDisabled(
      poolTier,
      { label: host.label },
      {
        reason: verdict.reason,
        detail: zoomLicense.reasonText(verdict, tier),
      }
    )
  }
  return {
    healthy: false,
    hostReason: {
      label: host.label,
      status: verdict.reason === 'API_ERROR' ? 'error' : 'unlicensed',
      reason: verdict.reason,
      detail: zoomLicense.reasonText(verdict, tier),
      plan: verdict.plan || null,
      capacity: verdict.capacity || null,
    },
  }
}

async function findFirstLicensedHost(tier = 100) {
  const candidates = loadHostsForTier(tier)
  if (!candidates.length) return { ok: false, error: 'POOL_EMPTY', reasons: [] }

  const reasons = []
  for (const { host, capacityTier } of candidates) {
    const expiryStatus = getHostExpiryStatus(host)
    if (!expiryStatus.ok) {
      reasons.push(buildExpiredHostReason(host, expiryStatus))
      continue
    }
    try {
      const gate = await timedLicenseGate(host, tier, capacityTier)
      if (gate.healthy) {
        return {
          ok: true,
          poolTier: capacityTier,
          host,
          license: {
            plan: gate.verdict.plan,
            capacity: gate.verdict.capacity,
            source: gate.verdict.source,
          },
        }
      }
      reasons.push(gate.hostReason)
    } catch (err) {
      reasons.push({
        label: host.label,
        status: 'error',
        detail: err && err.message ? err.message : String(err),
      })
    }
  }

  return { ok: false, error: 'NO_LICENSED_HOST', reasons }
}

/**
 * Iterate the tier's pool sequentially (failover). For each host:
 *   1. Count conflicting meetings in the requested window.
 *   2. If conflicts >= host.concurrentMeetings, skip as 'busy'.
 *   3. Otherwise, create the meeting via createMeeting() and return.
 *
 * @param {object} opts
 * @param {number} opts.tier              100|300|500|1000
 * @param {string} opts.topic
 * @param {string} opts.startTimeIso      local ISO like "2026-05-14T00:00:00"
 * @param {number} opts.durationMinutes
 * @param {string} [opts.password]
 * @param {string} [opts.timezone]
 * @param {number} opts.startAtUtcMs
 * @param {string} [opts.agenda]
 */
async function createMeetingOnFirstAvailable({
  tier,
  topic,
  startTimeIso,
  durationMinutes,
  password,
  timezone,
  startAtUtcMs,
  agenda,
  ownedAccountId,
  claimCreate,
  finishCreate,
}) {
  const candidates = loadHostsForTier(tier)
  if (!candidates.length) {
    return { ok: false, reasons: [], error: 'POOL_EMPTY' }
  }
  if (!startTimeIso) throw new Error('startTimeIso is required')
  if (!startAtUtcMs) throw new Error('startAtUtcMs is required')
  durationMinutes = Number(durationMinutes)
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) throw new Error('durationMinutes must be finite and > 0')
  durationMinutes = Math.min(Math.max(1, Math.round(durationMinutes)), 43200)

  const reasons = []
  const orderedPool = zoomBackdate.isBackdateTier(tier)
    ? candidates
        .map(({ host, capacityTier }, index) => ({
          host,
          capacityTier,
          index,
          dailyBookings: zoomBackdate.countBookingsForDay({
            tier,
            hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
            startAtUtcMs,
            timezone: timezone || host.timezone,
          }),
        }))
        .sort(
          (a, b) =>
            a.capacityTier - b.capacityTier ||
            a.dailyBookings - b.dailyBookings ||
            latencyFor(a.host.accountId) - latencyFor(b.host.accountId) ||
            a.index - b.index
        )
        .map(({ host, capacityTier }) => ({ host, capacityTier }))
    : stableFirst(candidates)

  for (const { host, capacityTier } of orderedPool) {
    const hostReason = { label: host.label, status: 'unknown', detail: null }
    const ownsLock = hostIdentity(host) === ownedAccountId
    if (inFlightHostAccounts.has(hostIdentity(host)) && !ownsLock) {
      reasons.push({ ...hostReason, status: 'busy', detail: [] })
      continue
    }
    const expiryStatus = getHostExpiryStatus(host, startAtUtcMs, durationMinutes)
    if (!expiryStatus.ok) {
      reasons.push(buildExpiredHostReason(host, expiryStatus))
      continue
    }
    if (!ownsLock) inFlightHostAccounts.add(hostIdentity(host))
    try {
      // 1. License + capacity gate (with auto-mark / auto-recovery).
      const gate = await timedLicenseGate(host, tier, capacityTier)
      if (!gate.healthy) {
        reasons.push(gate.hostReason)
        continue
      }

      // 2. Concurrent slot gate.
      //    Untuk tier backdate, meeting tidak muncul di upcoming Zoom, jadi
      //    pakai catatan booking lokal (jam asli) untuk deteksi bentrok.
      const allowed = host.concurrentMeetings || 1
      let busyDetail
      if (zoomBackdate.isBackdateTier(tier)) {
        const local = zoomBackdate.findLocalConflicts({
          tier,
          hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
          startAtUtcMs,
          durationMinutes,
        })
        if (local.length >= allowed) {
          busyDetail = local.map((c) => ({
            id: c.meetingId,
            topic: c.topic,
            start_time: new Date(c.realStartUtcMs).toISOString(),
            duration: c.durationMinutes,
          }))
        }
      } else {
        const conflicts = await zoomClient.findMeetingConflicts({
          startAt: startAtUtcMs,
          durationMinutes,
          creds: host,
        })
        if (conflicts.length >= allowed) {
          busyDetail = conflicts.map((c) => ({
            id: c.id,
            topic: c.topic,
            start_time: c.start_time,
            duration: c.duration,
          }))
        }
      }
      if (busyDetail) {
        hostReason.status = 'busy'
        hostReason.allowed = allowed
        hostReason.detail = busyDetail
        reasons.push(hostReason)
        continue
      }

      // Backdate start_time untuk tier tertentu supaya masuk "Previous".
      const bd = zoomBackdate.applyBackdate({
        tier,
        startTimeIso,
        timezone: timezone || host.timezone,
        durationMinutes,
      })

      // Validate before creation so a missing key cannot leave an orphan meeting.
      const hostInfo = await zoomClient.getUser({ creds: host, requireHostKey: true })
      let claim = null
      try {
        claim = claimCreate ? await claimCreate({ host, capacityTier }) : null
      } catch (error) {
        if (/zoom host capacity exceeded/i.test(String(error && error.message ? error.message : error))) {
          reasons.push({ ...hostReason, status: 'busy', detail: [] })
          continue
        }
        throw error
      }
      if (claim && claim.status === 'created' && claim.meeting) {
        return { ok: true, tier, poolTier: capacityTier, host, meeting: claim.meeting, hostInfo, replayed: true }
      }
      if (claimCreate && (!claim || claim.status !== 'creating' || !claim.claim_token)) {
        return { ok: false, error: 'ZOOM_CREATE_OWNERSHIP_UNAVAILABLE' }
      }
      let meeting
      try {
        meeting = await zoomClient.createMeeting({
          topic,
          startTime: bd.startTimeIso,
          // Untuk tier backdate, durasi yang dikirim ke Zoom = window kecil tetap
          // (bd.durationMinutes), BUKAN durasi asli customer. Durasi asli disimpan
          // di booking lokal di bawah.
          durationMinutes: bd.durationMinutes,
          password,
          timezone: timezone || host.timezone,
          agenda,
          creds: host,
        })
      } catch (error) {
        if (error && error.request && !error.response) {
          if (finishCreate) await finishCreate(claim, null, { ambiguous: true, error })
          return { ok: false, error: 'ZOOM_CREATE_AMBIGUOUS', ambiguous: true }
        }
        if (finishCreate) await finishCreate(claim, null, { error })
        throw error
      }
      if (finishCreate) await finishCreate(claim, meeting)

      // Catat akun pembuat untuk conflict check dan lookup cloud recording.
      zoomBackdate.recordBooking({
        tier,
        hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
        meetingId: meeting.id,
        realStartUtcMs: startAtUtcMs,
        durationMinutes,
        topic,
      })

      return {
        ok: true,
        tier,
        poolTier: capacityTier,
        host,
        meeting,
        hostInfo,
        backdated: bd.backdated,
        concurrentUsed: (busyDetail ? busyDetail.length : 0) + 1,
        concurrentLimit: allowed,
        license: {
          plan: gate.verdict.plan,
          capacity: gate.verdict.capacity,
          source: gate.verdict.source,
        },
        triedReasons: reasons,
      }
    } catch (err) {
      hostReason.status = 'error'
      hostReason.detail = err && err.message ? err.message : String(err)
      reasons.push(hostReason)
      continue
    } finally {
      if (!ownsLock) inFlightHostAccounts.delete(hostIdentity(host))
    }
  }

  const failedReasons = reasons
    .filter((reason) => reason.status === 'error' && reason.detail)
    .map((reason) => `${reason.label}: ${reason.detail}`)
  return {
    ok: false,
    reasons,
    error: 'ALL_BUSY_OR_FAILED',
    detail: failedReasons.length ? failedReasons.join(' | ') : undefined,
  }
}

/**
 * Pre-flight pool scan that picks the first host that has free
 * concurrent capacity, WITHOUT creating a meeting. Used for QRIS flow:
 * we need to confirm a meeting can be created BEFORE asking the user
 * to pay; otherwise we'd risk taking payment then failing to deliver.
 *
 * @returns {Promise<{ok: true, host, conflictsCount, allowed} | {ok:false, reasons, error}>}
 */
async function findFirstAvailableHost({ tier = 100, durationMinutes, startAtUtcMs }) {
  const candidates = loadHostsForTier(tier)
  if (!candidates.length) return { ok: false, reasons: [], error: 'POOL_EMPTY' }
  if (!startAtUtcMs) throw new Error('startAtUtcMs is required')
  durationMinutes = Number(durationMinutes)
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) throw new Error('durationMinutes must be finite and > 0')
  durationMinutes = Math.min(Math.max(1, Math.round(durationMinutes)), 43200)

  const reasons = []
  const orderedPool = zoomBackdate.isBackdateTier(tier)
    ? candidates
        .map(({ host, capacityTier }, index) => ({
          host,
          capacityTier,
          index,
          dailyBookings: zoomBackdate.countBookingsForDay({
            tier,
            hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
            startAtUtcMs,
            timezone: host.timezone,
          }),
        }))
        .sort(
          (a, b) =>
            a.capacityTier - b.capacityTier ||
            a.dailyBookings - b.dailyBookings ||
            latencyFor(a.host.accountId) - latencyFor(b.host.accountId) ||
            a.index - b.index
        )
        .map(({ host, capacityTier }) => ({ host, capacityTier }))
    : stableFirst(candidates)
  for (const { host, capacityTier } of orderedPool) {
    const hostReason = { label: host.label, status: 'unknown', detail: null }
    const expiryStatus = getHostExpiryStatus(host, startAtUtcMs, durationMinutes)
    if (!expiryStatus.ok) {
      reasons.push(buildExpiredHostReason(host, expiryStatus))
      continue
    }
    try {
      const gate = await timedLicenseGate(host, tier, capacityTier)
      if (!gate.healthy) {
        reasons.push(gate.hostReason)
        continue
      }

      const conflicts = await zoomClient.findMeetingConflicts({
        startAt: startAtUtcMs,
        durationMinutes,
        creds: host,
      })
      const allowed = host.concurrentMeetings || 1
      // Untuk tier backdate, gabungkan dengan booking lokal (jam asli) karena
      // meeting backdated tidak muncul di upcoming Zoom.
      let conflictsCount = conflicts.length
      let busyDetail = conflicts
      if (zoomBackdate.isBackdateTier(tier)) {
        const local = zoomBackdate.findLocalConflicts({
          tier,
          hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
          startAtUtcMs,
          durationMinutes,
        })
        conflictsCount = local.length
        busyDetail = local.map((c) => ({
          id: c.meetingId,
          topic: c.topic,
          start_time: new Date(c.realStartUtcMs).toISOString(),
          duration: c.durationMinutes,
        }))
      }
      if (conflictsCount >= allowed) {
        hostReason.status = 'busy'
        hostReason.allowed = allowed
        hostReason.detail = busyDetail.map((c) => ({
          id: c.id,
          topic: c.topic,
          start_time: c.start_time,
          duration: c.duration,
        }))
        reasons.push(hostReason)
        continue
      }
      await zoomClient.getUser({ creds: host, requireHostKey: true })
      return {
        ok: true,
        tier,
        poolTier: capacityTier,
        host,
        conflictsCount,
        allowed,
        license: {
          plan: gate.verdict.plan,
          capacity: gate.verdict.capacity,
          source: gate.verdict.source,
        },
        triedReasons: reasons,
      }
    } catch (err) {
      hostReason.status = 'error'
      hostReason.detail = err && err.message ? err.message : String(err)
      reasons.push(hostReason)
      continue
    }
  }
  return { ok: false, reasons, error: 'ALL_BUSY_OR_FAILED' }
}

/**
 * Create a meeting on a SPECIFIC host (no failover). Used in the QRIS
 * flow after we've already pre-checked and earmarked a host: when the
 * payment webhook fires, we re-validate that host has capacity and
 * create. (Re-validation is important because someone else may have
 * filled the slot between pre-check and payment confirmation.)
 *
 * If the earmarked host is now busy, we DO NOT silently fall back to
 * another host — instead we return a busy result so the caller can
 * decide whether to refund or try again. Configurable via opts.allowFallback.
 */
async function _createMeetingOnHost({
  host,
  topic,
  startTimeIso,
  durationMinutes,
  password,
  timezone,
  startAtUtcMs,
  agenda,
  allowFallback = false,
  tier,
  poolTier,
  fallbackOwnedAccountId,
  claimCreate,
  finishCreate,
}) {
  if (!host) throw new Error('host is required')
  durationMinutes = Number(durationMinutes)
  if (!Number.isFinite(durationMinutes) || durationMinutes <= 0) throw new Error('durationMinutes must be finite and > 0')
  durationMinutes = Math.min(Math.max(1, Math.round(durationMinutes)), 43200)

  const expiryStatus = getHostExpiryStatus(host, startAtUtcMs, durationMinutes)
  if (!expiryStatus.ok) {
    if (allowFallback && tier) {
      return createMeetingOnFirstAvailable({
        tier,
        topic,
        startTimeIso,
        durationMinutes,
        password,
        timezone,
        startAtUtcMs,
        agenda,
        ownedAccountId: fallbackOwnedAccountId,
        claimCreate,
        finishCreate,
      })
    }
    return {
      ok: false,
      error: 'EARMARKED_HOST_EXPIRED',
      reasons: [buildExpiredHostReason(host, expiryStatus)],
    }
  }

  // Re-validate license at payment-confirmation time. Cheap due to cache.
  if (tier) {
    const gate = await _evaluateLicenseGate(host, tier, poolTier || tier)
    if (!gate.healthy) {
      if (allowFallback) {
        return createMeetingOnFirstAvailable({
          tier,
          topic,
          startTimeIso,
          durationMinutes,
          password,
          timezone,
          startAtUtcMs,
          agenda,
          ownedAccountId: fallbackOwnedAccountId,
          claimCreate,
          finishCreate,
        })
      }
      return {
        ok: false,
        error:
          gate.hostReason.status === 'disabled'
            ? 'EARMARKED_HOST_DISABLED'
            : 'EARMARKED_HOST_UNLICENSED',
        reasons: [gate.hostReason],
      }
    }
  }

  const allowed = host.concurrentMeetings || 1
  // Untuk tier backdate, pakai booking lokal (jam asli) untuk re-validasi slot,
  // karena meeting backdated tidak muncul di upcoming Zoom.
  let conflictsCount
  let busyDetail
  if (zoomBackdate.isBackdateTier(tier)) {
    const local = zoomBackdate.findLocalConflicts({
      tier,
      hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
      startAtUtcMs,
      durationMinutes,
    })
    conflictsCount = local.length
    busyDetail = local.map((c) => ({
      id: c.meetingId,
      topic: c.topic,
      start_time: new Date(c.realStartUtcMs).toISOString(),
      duration: c.durationMinutes,
    }))
  } else {
    const conflicts = await zoomClient.findMeetingConflicts({
      startAt: startAtUtcMs,
      durationMinutes,
      creds: host,
    })
    conflictsCount = conflicts.length
    busyDetail = conflicts.map((c) => ({
      id: c.id,
      topic: c.topic,
      start_time: c.start_time,
      duration: c.duration,
    }))
  }
  if (conflictsCount < allowed) {
    // Backdate start_time untuk tier tertentu supaya masuk "Previous".
    const bd = zoomBackdate.applyBackdate({
      tier,
      startTimeIso,
      timezone: timezone || host.timezone,
      durationMinutes,
    })
    let hostInfo
    try {
      hostInfo = await zoomClient.getUser({ creds: host, requireHostKey: true })
    } catch (error) {
      if (allowFallback && tier) {
        return createMeetingOnFirstAvailable({
          tier,
          topic,
          startTimeIso,
          durationMinutes,
          password,
          timezone,
          startAtUtcMs,
          agenda,
          ownedAccountId: fallbackOwnedAccountId,
          claimCreate,
          finishCreate,
        })
      }
      throw error
    }
    let claim = null
    try {
      claim = claimCreate ? await claimCreate({ host, capacityTier: poolTier || tier }) : null
    } catch (error) {
      if (
        allowFallback &&
        tier &&
        /zoom host capacity exceeded/i.test(String(error && error.message ? error.message : error))
      ) {
        return createMeetingOnFirstAvailable({
          tier,
          topic,
          startTimeIso,
          durationMinutes,
          password,
          timezone,
          startAtUtcMs,
          agenda,
          // The wrapper still owns the failed earmarked host lock, so the selector skips it.
          claimCreate,
          finishCreate,
        })
      }
      throw error
    }
    if (claim && claim.status === 'created' && claim.meeting) {
      return { ok: true, tier, poolTier: poolTier || tier, host, meeting: claim.meeting, hostInfo, replayed: true }
    }
    if (claimCreate && (!claim || claim.status !== 'creating' || !claim.claim_token)) {
      return { ok: false, error: 'ZOOM_CREATE_OWNERSHIP_UNAVAILABLE' }
    }
    let meeting
    try {
      meeting = await zoomClient.createMeeting({
        topic,
        startTime: bd.startTimeIso,
        // Tier backdate: kirim window kecil tetap ke Zoom, bukan durasi asli.
        durationMinutes: bd.durationMinutes,
        password,
        timezone: timezone || host.timezone,
        agenda,
        creds: host,
      })
    } catch (error) {
      if (error && error.request && !error.response) {
        if (finishCreate) await finishCreate(claim, null, { ambiguous: true, error })
        return { ok: false, error: 'ZOOM_CREATE_AMBIGUOUS', ambiguous: true }
      }
      if (finishCreate) await finishCreate(claim, null, { error })
      throw error
    }
    if (finishCreate) {
      try {
        await finishCreate(claim, meeting)
      } catch (error) {
        await finishCreate(claim, null, { ambiguous: true, error })
        return { ok: false, error: 'ZOOM_CREATE_COMPLETION_AMBIGUOUS', ambiguous: true }
      }
    }
    // Catat akun pembuat untuk conflict check dan lookup cloud recording.
    zoomBackdate.recordBooking({
      tier,
      hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
      hostLabel: host.label,
      meetingId: meeting.id,
      realStartUtcMs: startAtUtcMs,
      durationMinutes,
      topic,
    })
    return {
      ok: true,
      tier,
      host,
      meeting,
      hostInfo,
      backdated: bd.backdated,
      concurrentUsed: conflictsCount + 1,
      concurrentLimit: allowed,
    }
  }

  // Earmarked host now busy — try fallback if caller allows
  if (allowFallback && tier) {
    return createMeetingOnFirstAvailable({
      tier,
      topic,
      startTimeIso,
      durationMinutes,
      password,
      timezone,
      startAtUtcMs,
      agenda,
      ownedAccountId: fallbackOwnedAccountId,
      claimCreate,
      finishCreate,
    })
  }

  return {
    ok: false,
    error: 'EARMARKED_HOST_BUSY',
    reasons: [
      {
        label: host.label,
        status: 'busy',
        allowed,
        detail: busyDetail,
      },
    ],
  }
}

async function createMeetingOnHost(opts) {
  const accountId = opts && opts.host && hostIdentity(opts.host)
  if (accountId && inFlightHostAccounts.has(accountId)) {
    if (opts.allowFallback && opts.tier) {
      return createMeetingOnFirstAvailable({
        tier: opts.tier,
        topic: opts.topic,
        startTimeIso: opts.startTimeIso,
        durationMinutes: opts.durationMinutes,
        password: opts.password,
        timezone: opts.timezone,
        startAtUtcMs: opts.startAtUtcMs,
        agenda: opts.agenda,
        claimCreate: opts.claimCreate,
        finishCreate: opts.finishCreate,
      })
    }
    return {
      ok: false,
      error: 'EARMARKED_HOST_BUSY',
      reasons: [{ label: opts.host.label, status: 'busy', detail: [] }],
    }
  }

  if (accountId) inFlightHostAccounts.add(accountId)
  try {
    return await _createMeetingOnHost({ ...opts, fallbackOwnedAccountId: accountId })
  } finally {
    if (accountId) inFlightHostAccounts.delete(accountId)
  }
}

/**
 * List upcoming meetings across all hosts in the given tier.
 */
async function listAllUpcoming(tier = 100) {
  const pool = loadHostsForTier(tier).map(({ host }) => host)
  const result = []
  const errors = []
  let activeHostCount = 0
  for (const host of pool) {
    try {
      const expiry = getHostExpiryStatus(host)
      if (!expiry.ok) continue
      const gate = await timedLicenseGate(host, tier, tier)
      if (!gate.healthy) continue
      activeHostCount++
      const meetings = await zoomClient.listUpcomingMeetings({ creds: host })
      for (const mt of meetings) {
        result.push({
          tier,
          hostLabel: host.label,
          hostAccountId: host.accountId,
          hostUserId: host.userId,
          hostLabel: host.label,
          hostUserId: host.userId,
          id: mt.id,
          topic: mt.topic,
          start_time: mt.start_time,
          duration: mt.duration,
          timezone: mt.timezone,
          join_url: mt.join_url,
        })
      }
    } catch (err) {
      errors.push({
        label: host.label,
        error: err && err.message ? err.message : String(err),
      })
    }
  }
  return { meetings: result, errors, configuredHostCount: pool.length, activeHostCount }
}

/**
 * List meeting untuk command pool list.
 *
 * - Tier backdate (300/500/1000 default): baca dari catatan LOKAL (booking yang
 *   dibuat lewat bot). Meeting backdated tidak muncul di "Upcoming" Zoom, dan
 *   yang lebih penting: meeting pribadi milik pemilik akun (yang TIDAK lewat
 *   bot) tidak akan ikut tampil — pool cuma menampilkan jualan bot.
 * - Tier normal: baca dari Zoom API seperti biasa.
 *
 * Bentuk balikan sama dengan `listAllUpcoming`: { meetings, errors } dengan
 * field { tier, hostLabel, hostAccountId, id, topic, start_time, duration }.
 * `start_time` di sini = JAM ASLI customer (ISO), bukan window backdated Zoom.
 */
async function listBookings(tier = 100) {
  if (zoomBackdate.isBackdateTier(tier)) {
    const configured = loadHostsForTier(tier)
    const activeAccountIds = new Set()
    for (const { host, capacityTier } of configured) {
      const expiry = getHostExpiryStatus(host)
      if (!expiry.ok) continue
      try {
        const gate = await timedLicenseGate(host, tier, capacityTier)
        if (gate.healthy) activeAccountIds.add(host.accountId)
      } catch {
        /* transient API failures are not active for this listing */
      }
    }
    const local = zoomBackdate.listLocalBookings(tier)
      .filter((booking) => activeAccountIds.has(booking.hostAccountId))
    const meetings = local.map((b) => ({
      tier,
      hostLabel: b.hostLabel,
      hostAccountId: b.hostAccountId,
      id: b.meetingId,
      topic: b.topic,
      start_time: new Date(b.realStartUtcMs).toISOString(),
      duration: b.durationMinutes,
    }))
    return { meetings, errors: [], source: 'local', configuredHostCount: configured.length,
      activeHostCount: activeAccountIds.size }
  }
  const res = await listAllUpcoming(tier)
  return { ...res, source: 'zoom' }
}

/**
 * Delete a meeting in the given tier given host label/accountId + meeting id.
 */
async function deleteMeetingOn({ tier = 100, hostLabel, hostAccountId, meetingId }) {
  const pool = loadHostsForTier(tier).map(({ host }) => host)
  const host = pool.find(
    (h) => hostLabel ? h.label === hostLabel : (hostAccountId && h.accountId === hostAccountId)
  )
  if (!host) throw new Error(`Host "${hostLabel || hostAccountId}" not found in pool tier ${tier}`)

  // Untuk tier backdate: meeting di Zoom mungkin sudah lewat/expired, jadi
  // delete API bisa gagal (404). Itu tidak masalah — yang penting catatan lokal
  // bersih supaya list pool akurat. Jadi kita best-effort delete di Zoom dan
  // tetap buang booking lokal.
  if (zoomBackdate.isBackdateTier(tier)) {
    let res = null
    let zoomError = null
    try {
      res = await zoomClient.deleteMeeting({ meetingId, creds: host })
    } catch (e) {
      zoomError = e && e.message ? e.message : String(e)
    }
    let removedLocal = false
    try {
      removedLocal = zoomBackdate.removeBooking(meetingId)
    } catch {
      /* ignore */
    }
    // Kalau Zoom gagal TAPI booking lokal tidak ada juga, anggap error nyata.
    if (zoomError && !removedLocal) {
      throw new Error(zoomError)
    }
    return res || { ok: true, removedLocal, zoomError }
  }

  let res
  try {
    res = await zoomClient.deleteMeeting({ meetingId, creds: host })
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    if (/HTTP 404|Meeting does not exist/i.test(message)) {
      return { ok: true, alreadyMissing: true }
    }
    throw error
  }
  // Bersihkan booking lokal kalau ada.
  try {
    zoomBackdate.removeBooking(meetingId)
  } catch {
    /* ignore */
  }
  return res
}

/**
 * Persist the given pool array to its tier file. Creates the file if missing.
 * Caller is responsible for sanitising entries — `sanitize` is enforced by
 * `loadPool` next time, but we also re-sanitise here to keep the file clean.
 */
function _writePool(tier, entries) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) {
    throw new Error(`Invalid tier: ${tier}. Allowed: ${VALID_TIERS.join(', ')}`)
  }
  if (!fs.existsSync(CONFIG_DIR)) {
    fs.mkdirSync(CONFIG_DIR, { recursive: true })
  }
  const cleaned = (entries || []).map((entry, i) => sanitize(entry, i, tierKey)).filter(Boolean)
  const file = poolFileForTier(tierKey)
  fs.writeFileSync(file, JSON.stringify(cleaned, null, 2) + '\n', 'utf8')
  clearCache(tierKey)
  return cleaned
}

/**
 * Add a new host entry to the tier's pool file.
 *
 * Required: accountId, clientId, clientSecret
 * Optional: label, userId (default 'me'), timezone, concurrentMeetings, notes
 *
 * Rejects duplicates by accountId + userId. Returns the cleaned, full pool after add.
 *
 * @returns {{ok:true, host, pool:object[]} | {ok:false, error:string}}
 */
function addHostToPool(tier, entry) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) {
    return { ok: false, error: `Invalid tier: ${tier}` }
  }
  if (!entry || typeof entry !== 'object') {
    return { ok: false, error: 'entry must be an object' }
  }
  const cleaned = sanitize(entry, 0, tierKey)
  if (!cleaned) {
    return {
      ok: false,
      error: 'Missing required fields. Need: accountId, clientId, clientSecret.',
    }
  }
  let current = []
  try {
    current = loadPool(tierKey)
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }
  if (current.some((h) => hostIdentity(h) === hostIdentity(cleaned))) {
    return {
      ok: false,
      error: `Host with accountId "${cleaned.accountId}" and userId "${cleaned.userId}" already exists in tier ${tierKey} pool.`,
    }
  }
  if (current.some((h) => h.label === cleaned.label)) return { ok: false, error: 'Host label already exists; use a unique label for each user.' }
  const next = [...current, cleaned]
  const written = _writePool(tierKey, next)
  return { ok: true, host: cleaned, pool: written }
}

/**
 * Remove a host from the pool by accountId or by label.
 * @returns {{ok:true, removed, pool} | {ok:false, error:string}}
 */
function removeHostFromPool(tier, { accountId, label } = {}) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) return { ok: false, error: `Invalid tier: ${tier}` }
  if (!accountId && !label) return { ok: false, error: 'accountId or label is required' }
  let current = []
  try {
    current = loadPool(tierKey)
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }
  const idx = current.findIndex(
    (h) => label ? h.label === label : (accountId && h.accountId === accountId)
  )
  if (idx < 0) {
    return {
      ok: false,
      error: `Host not found in tier ${tierKey} pool (accountId=${accountId || '-'}, label=${label || '-'})`,
    }
  }
  const removed = current[idx]
  const next = current.slice(0, idx).concat(current.slice(idx + 1))
  const written = _writePool(tierKey, next)
  return { ok: true, removed, pool: written }
}

// ---- Health flag listeners (subscribed by index.js to send WA notifications)
const healthListeners = new Set()

/**
 * Subscribe to host health transitions. Listener receives:
 *   { tier, host, type: 'disabled' | 'enabled', reason, detail, source }
 *
 * Returns an unsubscribe function.
 */
function onHealthChange(fn) {
  if (typeof fn !== 'function') throw new Error('listener must be a function')
  healthListeners.add(fn)
  return () => healthListeners.delete(fn)
}

function _emitHealth(payload) {
  for (const fn of healthListeners) {
    try {
      fn(payload)
    } catch (err) {
      // never let a listener crash the pool flow
      console.error('[zoom-pool] health listener threw:', err && err.message ? err.message : err)
    }
  }
}

/**
 * Auto-mark a host as disabled in the persisted pool file. Idempotent: if the
 * host is already disabled with the same reason, no write happens — and no
 * listener fires. The first time a healthy host turns sick, listeners are
 * notified once.
 *
 * Reasons that warrant auto-mark (passed by callers): 'BASIC_PLAN',
 * 'INACTIVE', 'NO_LARGE_MEETING', 'CAPACITY_TOO_LOW'.
 *
 * Transient errors (API_ERROR) MUST NOT be passed here — they're handled
 * via in-memory skip only, so a flaky network doesn't disable a healthy host.
 *
 * @returns {{ok:true, host, transitioned:boolean} | {ok:false, error}}
 */
function markHostDisabled(tier, { accountId, label } = {}, { reason, detail } = {}) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) return { ok: false, error: `Invalid tier: ${tier}` }
  if (!accountId && !label) return { ok: false, error: 'accountId or label is required' }
  if (!reason) return { ok: false, error: 'reason is required' }

  let current = []
  try {
    current = loadPool(tierKey)
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }

  const idx = current.findIndex(
    (h) => label ? h.label === label : (accountId && h.accountId === accountId)
  )
  if (idx < 0) {
    return {
      ok: false,
      error: `Host not found in tier ${tierKey} pool (accountId=${accountId || '-'}, label=${label || '-'})`,
    }
  }

  const existing = current[idx]
  // Already disabled with same reason? No-op, no event.
  if (existing.disabledAt && existing.disabledReason === reason) {
    return { ok: true, host: existing, transitioned: false }
  }

  const updated = {
    ...existing,
    disabledAt: new Date().toISOString(),
    disabledReason: String(reason),
    disabledDetail: detail ? String(detail) : null,
  }
  const next = current.slice()
  next[idx] = updated
  _writePool(tierKey, next)

  _emitHealth({
    tier: tierKey,
    host: updated,
    type: 'disabled',
    reason: updated.disabledReason,
    detail: updated.disabledDetail,
    previousReason: existing.disabledReason || null,
  })

  return { ok: true, host: updated, transitioned: true }
}

/**
 * Re-enable a host. Clears all disabled* flags and busts the license cache so
 * the next pool loop will re-check from scratch.
 */
function enableHost(tier, { accountId, label } = {}, { silent = false } = {}) {
  const tierKey = Number(tier)
  if (!isValidTier(tierKey)) return { ok: false, error: `Invalid tier: ${tier}` }
  if (!accountId && !label) return { ok: false, error: 'accountId or label is required' }

  let current = []
  try {
    current = loadPool(tierKey)
  } catch (e) {
    if (!e || e.code !== 'ENOENT') throw e
  }

  const idx = current.findIndex(
    (h) => label ? h.label === label : (accountId && h.accountId === accountId)
  )
  if (idx < 0) {
    return {
      ok: false,
      error: `Host not found in tier ${tierKey} pool (accountId=${accountId || '-'}, label=${label || '-'})`,
    }
  }

  const existing = current[idx]
  if (!existing.disabledAt) {
    return { ok: true, host: existing, transitioned: false }
  }

  const updated = {
    ...existing,
    disabledAt: null,
    disabledReason: null,
    disabledDetail: null,
  }
  const next = current.slice()
  next[idx] = updated
  _writePool(tierKey, next)

  if (!silent) {
    _emitHealth({
      tier: tierKey,
      host: updated,
      type: 'enabled',
      previousReason: existing.disabledReason || null,
    })
  }

  return { ok: true, host: updated, transitioned: true }
}

module.exports = {
  VALID_TIERS,
  TIER_DEFAULT_CONCURRENT,
  getHostExpiryStatus,
  isValidTier,
  loadPool,
  loadHostsForTier,
  clearCache,
  findFirstLicensedHost,
  createMeetingOnFirstAvailable,
  findFirstAvailableHost,
  createMeetingOnHost,
  listAllUpcoming,
  listBookings,
  deleteMeetingOn,
  addHostToPool,
  removeHostFromPool,
  markHostDisabled,
  enableHost,
  onHealthChange,
}
