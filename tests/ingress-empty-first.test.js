const test = require('node:test');
const assert = require('node:assert/strict');
const { DurableIngress } = require('../lib/durable-ingress');

test('empty first delivery cannot suppress populated same-ID command; populated duplicate stays deduped', async () => {
  const seen = new Set();
  const stored = [];
  const pool = { async query(sql, [key, json]) {
    if (seen.has(key)) return { rows: [] };
    seen.add(key); stored.push(JSON.parse(json));
    return { rows: [{ id: stored.length }] };
  }};
  const ingress = new DurableIngress(pool);
  for (const id of ['group-one-command', 'group-two-command']) {
    const payload = { event: 'message', device_id: 'fixture', payload: { id, chat_id: `${id}@g.us`, from: 'fixture@s.whatsapp.net', is_from_me: true } };
    assert.equal(await ingress.admit(payload), null, 'empty webhook must not reserve durable identity');
    const populated = { ...payload, payload: { ...payload.payload, message: { text: 'setpromogroup' } } };
    assert.ok(await ingress.admit(populated));
    assert.equal(await ingress.admit(populated), null, 'genuine content duplicate must remain suppressed');
  }
  assert.equal(stored.length, 2);
});
