'use strict'

function parseZoomDuration(input) {
  if (!input) return null
  const raw = String(input).trim()
  const match = raw
    .toLowerCase()
    .match(/^(\d+(?:[.,]\d+)?)\s*(menit|minute|minutes|min|m|jam|hour|hours|h|j|hari|day|days|d|minggu|week|weeks|w|bulan|month|months|mo)?$/i)
  if (!match) return null

  const amount = Number.parseFloat(match[1].replace(',', '.'))
  if (!Number.isFinite(amount) || amount <= 0) return null
  const unit = (match[2] || 'menit').toLowerCase()

  if (['menit', 'minute', 'minutes', 'min', 'm'].includes(unit)) {
    return { minutes: Math.round(amount), raw, unitKind: 'minute' }
  }
  if (['jam', 'hour', 'hours', 'h', 'j'].includes(unit)) {
    return { minutes: Math.round(amount * 60), raw, unitKind: 'hour' }
  }

  if (!Number.isInteger(amount)) return null
  const multiplier = ['minggu', 'week', 'weeks', 'w'].includes(unit)
    ? 7
    : ['bulan', 'month', 'months', 'mo'].includes(unit)
      ? 30
      : 1
  const calendarDays = amount * multiplier
  if (calendarDays < 1 || calendarDays > 30) return null

  // Calendar access starts at 00:00 and ends at 23:59 on the final day.
  return { minutes: calendarDays * 24 * 60 - 1, raw, unitKind: 'day', calendarDays }
}

module.exports = { parseZoomDuration }
