'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
global.window = {TriBodyI18n:{getLang:()=> 'zh'}};
require('../web/supervision.js');
const {brief,show,usageTable,historyTable,advice} = window.TriBodyBrief;
const task = {task_id:'T-TEST',title:'SENSITIVE',rework_count:2};
const host = () => ({querySelector:()=>({}),innerHTML:''});

test('brief separates failed checks, automated repairs and reviewer', () => {
  const b = brief(task,{checks:{status:'failed',passed:1,failed:1,skipped:0,
    evidence:{checks:[{id:'layout',ok:false,summary:'偏移 10px',command:'private'}],artifacts:['report.json']}},
    repairs:1,warnings:['超出预算']});
  assert.match(b.lines.join(' '), /未通过.*自主修复 1.*退回 2.*无监工评审/);
  assert.match(b.issues.join(' '),/偏移 10px/);
  assert.deepEqual(b.evidence,['report.json']);
  assert.doesNotMatch(JSON.stringify(b),/private|SENSITIVE/);
});
test('null is unknown, measured zero stays zero and sources stay separate', () => {
  const html=usageTable({usage:{codex:{input:123,cached:0,calls:1,output:4,available:true,quality:'measured'},dsh:null}});
  assert.match(html,/123<\/td><td>0<\/td><td>4<\/td><td>1/);
  assert.match(html,/未归属/);
  assert.match(brief(task,{}).lines.join(' '),/未验证/);
});
test('first-pass denominator excludes unknown reviews',()=>{
  assert.match(historyTable([{category:'frontend',samples:9,passed:2,returned:3}]),/40\.0%/);
  assert.doesNotMatch(historyTable([{category:'frontend',passed:0,returned:0}]),/NaN|0\.0%/);
});
test('no untrusted markup or fake savings in recommendations',()=>{
  const html=advice({executor:'dsh',comparison:{available:false},reason:'<bad>',samples:0,confidence:'low'});
  assert.match(html,/暂无可靠成本对照/);
  assert.doesNotMatch(html,/<bad>|%/);
});
test('a slow response for an old task cannot replace a new task',async()=>{
  const target=host();
  let finish;
  const old=show(target,task,()=>new Promise(r=>{finish=r}));
  await show(target,{task_id:'T-NEW'},async()=>({tasks:{'T-NEW':{warnings:['<img>']}}}));
  finish({tasks:{}});
  await old;
  assert.match(target.innerHTML,/T-NEW/);
  assert.doesNotMatch(target.innerHTML,/T-TEST|<img>/);
});
