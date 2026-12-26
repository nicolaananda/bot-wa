const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
test('poll admits an unrelated command while a payment handler is waiting, with bounded concurrency', async () => {
 const source = fs.readFileSync(require.resolve('../main.js'), 'utf8');
 const start = source.indexOf('        let busy =');
 const end = source.indexOf('        poll.unref()', start);
 assert.ok(start > 0 && end > start);
 let tick, active = 0, peak = 0, calls = 0;
 const releases = [];
 const ingress = {stopping:false, active:new Set(), dispatchOne: async () => {
  calls++; active++; peak=Math.max(peak,active);
  await new Promise(resolve=>releases.push(resolve)); active--;
 }};
 vm.runInNewContext(source.slice(start,end), {ingress,nicola:{handleWebhook(){}},console,setInterval(fn){tick=fn;return {}},process:{env:{}}});
 const first=tick(); await Promise.resolve();
 const others=Array.from({length:20},()=>tick()); await Promise.resolve();
 assert.ok(calls>1, 'rekap must not wait behind another sender payment poll');
 assert.ok(peak<=8,'active handlers must be bounded');
 releases.forEach(resolve=>resolve()); await Promise.all([first,...others]);
});
