'use strict'
const { test } = require('node:test')
const assert = require('node:assert/strict')
const { selectHosts, repair } = require('../lib/zoom1000-repair')
test('only evidenced parents included across pools; explicit mapping survives no 1000-pool membership', () => {
 const pools = {300:[{accountId:'shared',userId:'a'},{accountId:'unrelated',userId:'b'}],500:[{accountId:'shared',userId:'c'}],1000:[{accountId:'shared',userId:'d'}]}
 assert.deepEqual(selectHosts(pools).hosts.map(h=>h.userId), ['a','c','d'])
 assert.equal(selectHosts(pools).excluded.length,1)
 assert.deepEqual(selectHosts({...pools,1000:[]},['shared']).hosts.map(h=>h.userId), ['a','c'])
 assert.equal(selectHosts({...pools,1000:[]}).hosts.length,0)
})
test('canonical parent and user dedupe email aliases across pools, preserve siblings and parents', async()=>{
 const writes=[]
 const hosts=[{accountId:'p',userId:'alias@example.com'},{accountId:'p',userId:'canonical'},{accountId:'p',userId:'sibling'},{accountId:'other',userId:'canonical'}]
 const result=await repair(hosts,{apply:true,request:async(m,p)=>{
 if(m!=='GET')writes.push(p)
 return p.endsWith('/settings')?{feature:{large_meeting:true,large_meeting_capacity:1000}}:{id:p.includes('sibling')?'sibling':'canonical',email:'alias@example.com',type:2,status:'active'}
 }})
 assert.equal(result.length,3);assert.ok(result.every(r=>r.ok));assert.deepEqual(writes,[])
})
