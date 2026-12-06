import test from 'node:test';import assert from 'node:assert/strict';import {DatabaseSync} from 'node:sqlite';
import {access,mkdtemp,rm,symlink} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {setup,record,publish} from './helpers.mjs';import {fake,seed} from './adaptive-helpers.mjs';import {MemoryService} from '../dist/core/service.js';import {QueryState,authority} from '../dist/retrieval/state.js';import {prepared} from '../dist/storage/statements.js';
test('per-connection statement reuse has bounded capacity and never shares bindings between databases',()=>{
 const a=new DatabaseSync(':memory:'),b=new DatabaseSync(':memory:');try{const ca=prepared(a),cb=prepared(b),first=ca.prepare('SELECT ? value');assert.equal(ca.prepare('SELECT ? value'),first);assert.notEqual(cb.prepare('SELECT ? value'),first);assert.equal(first.get(1).value,1);assert.equal(first.get(2).value,2);for(let i=0;i<100;i++)ca.prepare('SELECT '+i+' value');assert.notEqual(ca.prepare('SELECT ? value'),first);}finally{a.close();b.close();}
});
test('warm retrieval reuses sidecar; skips no-op cleanup writer and only materializes each hit chunk once per request',async()=>{
 const {service:s,project}=await setup();s.encoder=fake;seed(s,[project],80);
 try{const state=QueryState.open(s.db,s.config),r=await s.recall({query:'设计偏好',mode:'focused',view:'evidence',limit:4,debug:true});assert.equal(QueryState.open(s.db,s.config),state);assert.equal(r.diagnostics.state_lock.transactions,1);assert.equal(r.diagnostics.chunk_text_rows_read,0);assert.ok(r.diagnostics.ranking_chunk_rows_read>0);assert.equal(r.diagnostics.full_body_records_read,0);assert.ok(r.diagnostics.stages_ms.total>0);const next=await s.recall({cursor:r.next_cursor,debug:true});assert.equal(next.diagnostics.query_embeddings,0);assert.ok(next.items.every(i=>!r.items.some(j=>j.id===i.id)));}finally{s.close();}
});
test('single-page recall needs no sidecar, and paginated ranking leaves the sidecar writer free',async()=>{
 const {service:s,project}=await setup();s.encoder=fake;seed(s,[project],1);
 const request={query:'设计偏好',mode:'focused',view:'evidence',debug:true};
 const path=s.config.database+'.retrieval.db';
 let writer;
 const prepare=DatabaseSync.prototype.prepare;
 try {
   const first=await s.recall(request);
   assert.equal(first.items.length,1);
   assert.equal(first.has_more,false);
   assert.equal(first.diagnostics.state_lock.transactions,0);
   await assert.rejects(access(path),{code:'ENOENT'});

   QueryState.open(s.db,s.config);
   writer=new DatabaseSync(path);
   writer.exec('BEGIN IMMEDIATE');
   assert.deepEqual((await s.recall(request)).items,first.items);
   writer.exec('ROLLBACK');

   seed(s,[project],80);
   let freeDuringRanking=false;
   DatabaseSync.prototype.prepare=function(sql){
     if(!freeDuringRanking && sql.includes('FROM memory_vec WHERE embedding MATCH')) {
       writer.exec('BEGIN IMMEDIATE; ROLLBACK');
       freeDuringRanking=true;
     }
     return prepare.call(this,sql);
   };
   const paginated=await s.recall({...request,limit:2,as_of:'2026-01-01T00:00:00.000Z'});
   assert.equal(paginated.retrieval_mode,'hybrid');
   assert.ok(freeDuringRanking);
   assert.equal(paginated.diagnostics.state_lock.transactions,1);
   assert.ok(paginated.next_cursor);
 } finally {
   DatabaseSync.prototype.prepare=prepare;
   writer?.close();s.close();
 }
});
test('pooled state recovers after rolled-back page quota error and commits expiry cleanup independently',async()=>{
 const {service:s,project}=await setup({cache_query_max_bytes:16384,cache_cleanup_rows:8});s.encoder=fake;seed(s,[project],80);
 try{await assert.rejects(s.recall({query:'设计偏好',mode:'broad'}),{code:'QUERY_CACHE_CAPACITY'});assert.equal(s.cache().active_queries,0);s.config.cache_query_max_bytes=8388608;const r=await s.recall({query:'设计偏好',mode:'broad',limit:2});assert.equal(r.items.length,2);const c=new DatabaseSync(s.config.database+'.retrieval.db');c.exec('UPDATE queries SET expires=0');c.close();await assert.rejects(s.recall({cursor:r.next_cursor}),{code:'CURSOR_EXPIRED'});assert.ok(s.cache().stats.cleanup_rows>0);assert.equal(s.check().integrity[0].integrity_check,'ok');}finally{s.close();}
});
test('pooled connection closes with its owner and cannot silently reuse a released native handle',async()=>{
 const {service:s,project}=await setup();s.encoder=fake;seed(s,[project],2);await s.recall({query:'设计偏好'});const state=QueryState.open(s.db,s.config);s.close();assert.throws(()=>state.db.prepare('SELECT 1').get(),/closed|not open/i);
});
test('disk quota failure is explicit and preserves the canonical database with a reusable pooled connection',async()=>{
 const {service:s,project}=await setup({cache_disk_max_bytes:1048576,page_candidate_budget:64});s.encoder=fake;seed(s,[project],200);const gen=s.storage.generation();let capacity=false;
 try{for(let i=0;i<80;i++){try{await s.recall({query:'设计偏好',mode:'broad',limit:7});}catch(e){assert.equal(e.code,'QUERY_CACHE_DISK_CAPACITY');capacity=true;break;}}assert.ok(capacity);assert.equal(s.storage.generation(),gen);assert.equal(s.db.prepare('SELECT count(*) n FROM memories').get().n,200);assert.equal(s.check().integrity[0].integrity_check,'ok');}finally{s.close();}
});

test('multi-batch retrieval writes each unchanged candidate once and batches Seen/emitted updates',async()=>{
 const{service:s,project}=await setup();s.encoder=fake;seed(s,[project],240);const prepare=DatabaseSync.prototype.prepare,wrapped=new WeakSet(),counts={candidate:0,savedCandidates:0,seen:0,savedSeen:0,emitted:0,query:0};
 DatabaseSync.prototype.prepare=function(sql){const st=prepare.call(this,sql);if(!wrapped.has(st)){wrapped.add(st);const key=/INSERT INTO candidates SELECT/.test(sql)?'savedCandidates':/INSERT INTO candidates\(/.test(sql)?'candidate':/INSERT INTO seen SELECT/.test(sql)?'savedSeen':/INSERT OR IGNORE INTO seen/.test(sql)?'seen':/UPDATE candidates SET emitted/.test(sql)?'emitted':/UPDATE queries/.test(sql)?'query':null;if(key){const run=st.run;st.run=function(...args){counts[key]++;return run.apply(this,args);};}}return st;};
 try{const r=await s.recall({query:'设计偏好',mode:'focused',limit:100,debug:true});assert.equal(r.diagnostics.full_body_records_read,0);assert.ok(r.diagnostics.candidate_ids>64);assert.ok(counts.candidate<=r.diagnostics.candidate_ids);assert.ok(counts.seen<=3);assert.equal(counts.emitted,1);assert.equal(counts.query,1);assert.equal(counts.savedCandidates,1);assert.equal(counts.savedSeen,1);}finally{DatabaseSync.prototype.prepare=prepare;s.close();}
});

test('sidecar uses synchronous=NORMAL + incremental auto_vacuum, and error codes include actionable hints',async()=>{
 const {service:s,project}=await setup();s.encoder=fake;seed(s,[project],20);
 try{
  const r=await s.recall({query:'设计偏好',mode:'broad',limit:2});
  assert.ok(r.next_cursor);
  const state=QueryState.open(s.db,s.config);
  assert.equal(state.db.prepare('PRAGMA synchronous').get().synchronous,1);
  assert.equal(state.db.prepare('PRAGMA auto_vacuum').get().auto_vacuum,2);
  const info=s.cache();
  assert.equal(info.auto_vacuum,2);
  assert.equal(typeof info.freelist_pages,'number');
  await assert.rejects(s.recall({query:'婚礼婚服',exact_only:true}),err=>err.code==='EXACT_IDENTIFIER_REQUIRED'&&/exact_only/.test(err.details?.hint??''));
  assert.throws(()=>s.browse({uri:'sam://global/preferences/',include_global:false}),err=>err.code==='CATALOG_SCOPE_MISMATCH'&&/sam:\/\/global/.test(err.details?.hint??''));
 }finally{s.close();}
});

test('authority & sidecar path track symlink re-targeting, and purgeBefore/legacy sidecars remain clean',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'sam-sym-'));
 try{
  const linkPath=join(dir,'active.sqlite');
  const {config:cfgA,service:sA,project:pA}=await setup();sA.encoder=fake;seed(sA,[pA],2);sA.close();
  const {config:cfgB,service:sB,project:pB}=await setup();sB.encoder=fake;seed(sB,[pB],2);sB.close();
  const dbA=cfgA.database,dbB=cfgB.database;
  await symlink(dbA,linkPath);
  const svcA=new MemoryService({...cfgA,database:linkPath,allowed_projects:[pA],operations:['recall','manage']},fake);
  const authA=authority(svcA.config,svcA.db);
  await svcA.recall({query:'设计偏好',mode:'broad',limit:1});
  svcA.close();
  await access(dbA+'.retrieval.db');

  await rm(linkPath);
  await symlink(dbB,linkPath);
  const svcB=new MemoryService({...cfgB,database:linkPath,allowed_projects:[pB],operations:['recall','manage']},fake);
  const authB=authority(svcB.config,svcB.db);
  assert.notEqual(authB,authA);
  await svcB.recall({query:'设计偏好',mode:'broad',limit:1});
  const stateB=QueryState.open(svcB.db,svcB.config);
  stateB.purgeBefore(svcB.storage.generation()+1);
  assert.equal(svcB.cache().active_queries,0);
  svcB.close();
  await access(dbB+'.retrieval.db');

  // Legacy auto_vacuum=0 sidecar remains compatible across cleanup and purgeBefore
  const leg=await setup();leg.service.encoder=fake;seed(leg.service,[leg.project],5);
  try{
   const side=new DatabaseSync(leg.config.database+'.retrieval.db');side.exec('PRAGMA auto_vacuum=0; CREATE TABLE IF NOT EXISTS queries(id TEXT PRIMARY KEY,authority TEXT NOT NULL,generation INTEGER NOT NULL,input TEXT NOT NULL,vector BLOB,profile TEXT,retrieval_mode TEXT NOT NULL,resolved TEXT NOT NULL,progress TEXT NOT NULL,expires INTEGER NOT NULL); VACUUM;');side.close();
   await leg.service.recall({query:'设计偏好',mode:'broad',limit:2});
   const st=QueryState.open(leg.service.db,leg.service.config);
   assert.equal(leg.service.cache().auto_vacuum,0);
   assert.equal(st.purgeBefore(leg.service.storage.generation()+1),true);
  }finally{leg.service.close();}
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('broad greedy diversity selection preserves ranking & full count; single-page feedback skips candidates/seen writes',async()=>{
 const {service:s,project}=await setup({operations:['recall','propose','commit','feedback','manage']});s.encoder=fake;
 seed(s,[project],130);
 try{
  const first=await s.recall({query:'设计偏好',mode:'broad',limit:10,debug:true});
  assert.equal(first.items.length,10);
  assert.ok(first.diagnostics.candidates_ranked>=10);
  const seenIds=new Set(first.items.map(i=>i.id));
  let cur=first.next_cursor;
  while(cur){
   const next=await s.recall({cursor:cur});
   for(const item of next.items){assert.ok(!seenIds.has(item.id));seenIds.add(item.id);}
   cur=next.next_cursor;
  }
  assert.equal(seenIds.size,130);

  // Single-page feedback recall writes queries + pages with 0 candidates/seen rows
  const {service:singleSvc,project:p2}=await setup({operations:['recall','propose','commit','feedback','manage']});
  singleSvc.encoder=fake;
  const [onlyId]=seed(singleSvc,[p2],1);
  try{
   const r=await singleSvc.recall({query:'设计偏好',mode:'focused',view:'evidence',debug:true});
   assert.equal(r.has_more,false);
   assert.ok(r.feedback_receipt);
   const side=new DatabaseSync(singleSvc.config.database+'.retrieval.db',{readOnly:true});
   try{
    assert.equal(side.prepare('SELECT count(*) n FROM queries').get().n,1);
    assert.equal(side.prepare('SELECT count(*) n FROM pages').get().n,1);
    assert.equal(side.prepare('SELECT count(*) n FROM candidates').get().n,0);
    assert.equal(side.prepare('SELECT count(*) n FROM seen').get().n,0);
   }finally{side.close();}
   const fb=await singleSvc.feedback({request_id:randomUUID(),task_id:randomUUID(),page_receipt:r.feedback_receipt,used:[{memory_id:onlyId,revision:1}],outcome:'useful',basis:'agent_report'});
   assert.equal(fb.recorded,true);
  }finally{singleSvc.close();}

  // Topic specificity optimization handles rare (<3) and common (>=3) source tags cleanly
  const {service:tagSvc,project:p3}=await setup({operations:['recall','propose','commit','manage']});
  tagSvc.encoder=fake;
  try{
   await publish(tagSvc,record(p3,{title:'Rare mod handling',content:'raremod specific implementation notes',tags:['notes','raremod'],sources:[{source_type:'code',uri:'file:///src/raremod/a.ts',locator:'L1',revision_ref:'v1',checked_at:'2026-01-01T00:00:00Z'}]}));
   for(let i=0;i<4;i++){
    await publish(tagSvc,record(p3,{title:'Common mod '+i,content:'commonmod background context '+i,tags:['notes','commonmod'],sources:[{source_type:'code',uri:`file:///src/commonmod/f${i}.ts`,locator:'L1',revision_ref:'v1',checked_at:'2026-01-01T00:00:00Z'}]}));
   }
   const rRare=await tagSvc.recall({query:'src/raremod/a.ts notes raremod',mode:'focused',view:'evidence'});
   const rareItem=rRare.items.find(i=>i.title==='Rare mod handling');
   assert.ok(rareItem);
   assert.ok(!rareItem.recall_reason.includes('background_only'));
   const rCommon=await tagSvc.recall({query:'src/commonmod/f0.ts commonmod unrelated anchor missing',mode:'focused',view:'evidence'});
   assert.ok(rCommon.items.some(i=>i.title==='Common mod 0'));
  }finally{tagSvc.close();}
 }finally{s.close();}
});
