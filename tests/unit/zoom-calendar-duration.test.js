'use strict'

const { parseZoomDuration } = require('../../lib/zoom-calendar-duration')

test.each([
  ['1 hari', 1, 1439],
  ['2 hari', 2, 2879],
  ['1 minggu', 7, 10079],
  ['2 minggu', 14, 20159],
  ['1 bulan', 30, 43199],
])('%s covers %i calendar day(s), ending at 23:59', (input, calendarDays, minutes) => {
  expect(parseZoomDuration(input)).toEqual({
    minutes,
    raw: input,
    unitKind: 'day',
    calendarDays,
  })
})

test.each([
  ['60 menit', 60, 'minute'],
  ['2 jam', 120, 'hour'],
])('%s keeps elapsed-duration behavior', (input, minutes, unitKind) => {
  expect(parseZoomDuration(input)).toEqual({ minutes, raw: input, unitKind })
})

test.each(['1.5 hari', '0 hari', '31 hari'])('rejects invalid calendar duration %s', input => {
  expect(parseZoomDuration(input)).toBeNull()
})
