'use strict'
const fs = require('node:fs')
const vm = require('node:vm')
const assert = require('node:assert/strict')
const source = fs.readFileSync(require.resolve('../index.js'), 'utf8')
const start = source.indexOf('    // OTP guide auto-reply')
assert.notEqual(start, -1, 'OTP guide routing must exist')
const end = source.indexOf('    switch (command)', start)
const block = source.slice(start, end)
async function run(chats, command = chats.split(' ')[0].toLowerCase(), fromMe = false) {
  const replies = []
  await vm.runInNewContext(`(async () => {${block}})()`, { chats, command, fromMe, reply: async text => replies.push(text) })
  return replies
}
;(async () => {
  for (const text of ['otp', 'kak mau otp', 'kak bisa OTP?', 'minta otp dong']) {
    const result = await run(text)
    assert.equal(result.length, 1, text)
    assert.ok(result[0].startsWith('*Cara Mengambil OTP*'))
    assert.ok(result[0].includes('https://otp.ghzm.us'))
    assert.ok(result[0].includes('Tidak perlu mengganti token selama pesan belum dibuka.'))
  }
  for (const [text, command, fromMe] of [['laptop', 'laptop', false], ['otp', 'otp', true], ['otp list', 'otp', false], ['buy otp', 'buy', false], ['setpromotext otp', 'setpromotext', false]]) {
    assert.equal((await run(text, command, fromMe)).length, 0, text)
  }
  console.log('OTP guide: examples, word boundary, self-message and command preservation PASS')
})().catch(error => { console.error(error); process.exitCode = 1 })
