const test=require('node:test');const assert=require('node:assert/strict');const fs=require('node:fs');const vm=require('node:vm');
test('held paid correlation queues notice before throwing and stops polling',async()=>{
 const src=fs.readFileSync(require.resolve('../index.js'),'utf8');
 const start=src.indexOf("      if (p0Store && correlation.matchedBy !== 'static_settlement'");
 const end=src.indexOf('      if (p0Store && !(await p0Store.claimFulfillment',start);
 const order={orderId:'test-order'};let queued=0,saved=0;
 const ctx={p0Store:{queuePaidManualReviewNotice:async()=>{queued++;return true;}},correlation:{matchedBy:'amount'},order,orderId:'test-order',sender:'test-user',webhookAmount:123,webhookOrderId:'provider',webhookData:{eventKey:'signed-event',authenticated:true},pg:{},db:{saveOrders:async()=>{saved++;}}};
 await assert.rejects(vm.runInNewContext('(async()=>{'+src.slice(start,end)+'})()',ctx),/manual review/);
 assert.equal(queued,1);assert.equal(order.status,'manual_review');assert.equal(saved,1);
});
