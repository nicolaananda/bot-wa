'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const moment = require('moment-timezone')
const zoomPricing = require('../lib/zoom-pricing')
const source = fs.readFileSync(require.resolve('../index.js'), 'utf8')
const start = source.indexOf('            // Daily-priced purchases reserve')
const end = source.indexOf('            reply(', start)
assert(start > 0 && end > start)
for (const tier of [100, 300, 500, 1000]) {
  for (const [minutes, buy, expected] of [[420, true, 1439], [180, true, 180], [420, false, 420], [1500, true, 2879]]) {
    const parsed = { durationMinutes: minutes, isFullDay: false, startTimeIso: '2026-11-20T16:00:00', timezone: 'Asia/Jakarta' }
    vm.runInNewContext(source.slice(start, end), { parsed, flowIsBuy: buy, zoomPricing, moment, sender: 'test', db: {data: {zoomFlow: {test: {tier}}}} })
    assert.equal(parsed.durationMinutes, expected)
    if (expected !== minutes) {
      assert.equal(parsed.startTimeIso, '2026-11-20T00:00:00')
      assert.equal(parsed.isFullDay, true)
      assert.match(parsed.endTimeHuman, /23:59$/)
      assert.equal(zoomPricing.calculatePrice(expected, true, tier).price, zoomPricing.calculatePrice(minutes, false, tier).price)
    } else assert.equal(parsed.startTimeIso, '2026-11-20T16:00:00')
  }
}
assert(end < source.indexOf('const startUtcMs = moment.tz(parsed.startTimeIso', end))
console.log('PASS: daily-priced calendar interval, all tiers; hourly/admin unchanged; price parity; normalization before slot checks')
