'use strict'
const {test}=require('node:test');const assert=require('node:assert/strict');
test('repair only selected existing active hosts, read back each write and retain larger addons',async()=>{
 const {repair}=require('../lib/zoom1000-repair');let writes=[];let users={a:{id:'a',status:'active',type:1},b:{id:'b',status:'active',type:2}};let features={a:{large_meeting:false,large_meeting_capacity:0},b:{large_meeting:true,large_meeting_capacity:3000}};
 const request=async(method,p,{data}={})=>{let id=p.split('/')[2];if(method==='GET')return structuredClone(p.endsWith('/settings')?{feature:features[id]}:users[id]);writes.push([p,data]);if(p.endsWith('/settings'))Object.assign(features[id],data.feature);else Object.assign(users[id],data)};
 let result=await repair([{userId:'a',accountId:'parent'},{userId:'b',accountId:'parent'},{userId:'excluded',disabledAt:'yes'}],{request,apply:true});assert.equal(result.length,2);assert.ok(result.every(x=>x.ok));assert.deepEqual(writes,[['/users/a',{type:2}],['/users/a/settings',{feature:{large_meeting:true,large_meeting_capacity:1000}}]]);
});
