// Isolated in-memory DBs and temporary renderer cache; no live API, QQ, production DB, or recognition.
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrate } from '../src/core/db.ts';
import { saveGeneratedDelivery, verifiedGeneratedDelivery, MAX_GENERATED_CODE_BYTES, type ImageOrigin } from '../src/modules/image-provenance.ts';
import { resolveGeneratedImageCode, renderGeneratedCode } from '../src/modules/generated-image-code.ts';

const cwd = process.cwd();
process.chdir(mkdtempSync(join(tmpdir(), 'maid-generated-code-')));
const { renderReplyImages } = await import('../src/modules/render/index.ts');
const originalFetch = globalThis.fetch;
let fetches = 0;
globalThis.fetch = async () => { fetches++; throw Error('Network forbidden in generated-code test'); };
const sha = (value:string|Buffer) => createHash('sha256').update(value).digest('hex');
const selfIds = ['999999'];
const origin:ImageOrigin = {sessionKey:'g:700321',messageId:'201',senderId:'999999',relation:'quote',imageIndex:1,imageCount:1,originVerified:true};
const code = '@220x200 #FFFFFF\nC 110,100 35 F #FF0000\n';
const png = await renderGeneratedCode('draw',code);
assert(png);
const generated = {kind:'draw' as const,contentHash:sha(png),sourceCode:code,sourceCodeHash:sha(code)};
const databases:DatabaseSync[] = [];
function database():DatabaseSync { const db = new DatabaseSync(':memory:'); migrate(db); databases.push(db); return db; }
function proof(db:DatabaseSync, source='101') { saveGeneratedDelivery(db,origin,{kind:'draw',contentHash:generated.contentHash},source); }
function protocol(db:DatabaseSync, messages:unknown[], options:{source?:string;userOrigin?:string;assistantOrigin?:string;userRole?:string;sender?:string;shared?:boolean;visible?:number} = {}):{user:number;assistant:number} {
  const user = Number(db.prepare(`INSERT INTO messages(session_key,role,content,sender_id,msg_id,created_at,origin_session_key,chat_visible)
    VALUES(?,?,?,?,?,?,?,?)`).run(options.shared?'shared':origin.sessionKey,options.userRole??'user','real request',options.sender??'111111',options.source??'101',Date.now(),options.userOrigin??origin.sessionKey,options.visible??1).lastInsertRowid);
  const assistant = Number(db.prepare(`INSERT INTO messages(session_key,role,content,reply_to_id,created_at,origin_session_key,chat_visible)
    VALUES(?,'assistant','visible assistant',?,?,?,1)`).run(options.shared?'shared':origin.sessionKey,user,Date.now(),options.assistantOrigin??origin.sessionKey).lastInsertRowid);
  db.prepare('INSERT INTO assistant_protocols VALUES(?,?,?)').run(assistant,'a'.repeat(64),JSON.stringify(messages));
  return {user,assistant};
}
const assistant = (source=code) => ({role:'assistant',content:'```draw\n'+source+'```'});
let passed=0;
async function test(name:string,fn:()=>unknown|Promise<unknown>) { await fn(); console.log('PASS '+(++passed)+' '+name); }
try {
  await test('render metadata stores exact input UTF8 hash and draw code', async()=>{
    const r = await renderReplyImages('```draw\n'+code+'```',{tables:false});
    assert.equal(r.generatedImages.length,1); assert.equal(r.generatedImages[0]!.sourceCode,code);
    assert.equal(r.generatedImages[0]!.sourceCodeHash,sha(code)); assert.equal(r.generatedImages[0]!.contentHash,generated.contentHash);
  });
  await test('SVG metadata retains source before qq expansion', async()=>{
    const source='<svg xmlns="http://www.w3.org/2000/svg" width="220" height="200"><!-- qq://700321 --><rect width="220" height="200" fill="red"/></svg>\n';
    const r=await renderReplyImages('```svg\n'+source+'```',{tables:false,avatarOf:()=> 'https://expanded.invalid/avatar'});
    assert.equal(r.generatedImages[0]!.sourceCode,source);assert.equal(r.generatedImages[0]!.sourceCodeHash,sha(source));
    assert(!r.generatedImages[0]!.sourceCode!.includes('expanded.invalid'));
  });
  await test('save/read side table leaves delivery schema unchanged',()=>{
    const db=database();const before=db.prepare('PRAGMA table_info(generated_image_deliveries)').all();
    saveGeneratedDelivery(db,origin,generated,'101');
    assert.deepEqual(db.prepare('PRAGMA table_info(generated_image_deliveries)').all(),before);
    assert.deepEqual(verifiedGeneratedDelivery(db,origin,selfIds),{...generated,sourceMessageId:'101'});
    assert.equal(db.prepare('SELECT count(*) n FROM generated_image_codes').get()!.n,1);
  });
  await test('legacy delivery without code or side table remains readable and never invents source',async()=>{
    const db=database();proof(db);const saved=verifiedGeneratedDelivery(db,origin,selfIds)!;
    assert.equal(saved.sourceCode,undefined);assert.equal(saved.sourceCodeHash,undefined);
    assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
    assert.equal(db.prepare("SELECT name FROM sqlite_master WHERE name='generated_image_codes'").get(),undefined);
  });
  await test('saved source resolves without touching legacy protocol',async()=>{
    const db=database();saveGeneratedDelivery(db,origin,generated,'101');db.exec('DROP TABLE assistant_protocols');
    assert.deepEqual(await resolveGeneratedImageCode(db,origin,selfIds),{kind:'draw',sourceCode:code,sourceCodeHash:sha(code)});
  });
  await test('incorrect or missing code hash is not saved',()=>{
    for(const value of [{...generated,sourceCodeHash:'b'.repeat(64)},{...generated,sourceCodeHash:undefined},{...generated,sourceCode:undefined}]) {
      const db=database();saveGeneratedDelivery(db,origin,value,'101');assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
    }
  });
  await test('UTF8 byte limit rejects oversize source without truncating',()=>{
    const db=database();const large='中'.repeat(Math.ceil(MAX_GENERATED_CODE_BYTES/3));
    saveGeneratedDelivery(db,origin,{...generated,sourceCode:large,sourceCodeHash:sha(large)},'101');
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
  });
  await test('invalid kind is rejected before writing delivery',()=>{
    const db=database();saveGeneratedDelivery(db,origin,{...generated,kind:'mermaid' as 'draw'},'101');
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds),null);
  });
  await test('conflicting delivery cannot attach code to another proof',()=>{
    for(const delta of [{senderId:'888888'},{imageCount:2},{messageId:'202'},{sessionKey:'g:222222'},{imageIndex:2,imageCount:2}]) {
      const db=database();proof(db);saveGeneratedDelivery(db,{...origin,...delta},generated,'different-source');
      assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
    }
    for(const delta of [{contentHash:'b'.repeat(64)},{kind:'svg' as const}]) {
      const db=database();proof(db);saveGeneratedDelivery(db,origin,{...generated,...delta},'101');
      assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
    }
    const db=database();proof(db);saveGeneratedDelivery(db,origin,generated,'102');
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
  });
  await test('already saved different code is not overwritten',()=>{
    const db=database();saveGeneratedDelivery(db,origin,generated,'101');const other=code+'// second code\n';
    saveGeneratedDelivery(db,origin,{...generated,sourceCode:other,sourceCodeHash:sha(other)},'101');
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,code);
  });
  await test('tampered side-table hash, kind, count or content does not become source',()=>{
    for(const sql of ["source_code_hash='bad'","render_kind='svg'","image_count=2","content_hash='bad'","source_msg_id='102'","sender_id='other'"]) {
      const db=database();saveGeneratedDelivery(db,origin,generated,'101');db.exec('UPDATE generated_image_codes SET '+sql);
      assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
    }
  });
  await test('read requires verified exact message origin and self account',async()=>{
    const db=database();saveGeneratedDelivery(db,origin,generated,'101');
    for(const delta of [{sessionKey:'g:222222'},{messageId:'202'},{imageIndex:2,imageCount:2},{imageCount:2},{senderId:'111111'},{originVerified:false}]) {
      assert.equal(await resolveGeneratedImageCode(db,{...origin,...delta},selfIds),null);
    }
    assert.equal(await resolveGeneratedImageCode(db,origin,[]),null);
  });
  await test('legacy exact user→assistant protocol local hash recovery caches full code',async()=>{
    const db=database();proof(db);protocol(db,[assistant()]);
    assert.deepEqual(await resolveGeneratedImageCode(db,origin,selfIds),{kind:'draw',sourceCode:code,sourceCodeHash:sha(code)});
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,code);
  });
  await test('shared storage requires matching origin for both actual user and assistant',async()=>{
    const db=database();proof(db);protocol(db,[assistant()],{shared:true});assert(await resolveGeneratedImageCode(db,origin,selfIds));
    for(const options of [{shared:true,userOrigin:'g:222222'},{shared:true,assistantOrigin:'g:222222'}]) {
      const isolated=database();proof(isolated);protocol(isolated,[assistant()],options);assert.equal(await resolveGeneratedImageCode(isolated,origin,selfIds),null);
    }
  });
  await test('wrong source ID, wrong role, absent sender, hidden/synthetic user cannot authorize recovery',async()=>{
    for(const options of [{source:'102'},{userOrigin:'g:222222'},{assistantOrigin:'g:222222'},{userRole:'assistant'},{sender:''},{visible:0}]) {
      const db=database();proof(db);protocol(db,[assistant()],options);assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
    }
  });
  await test('duplicate exact source user rows are rejected rather than selecting the latest',async()=>{
    const db=database();proof(db);protocol(db,[assistant()]);protocol(db,[assistant()]);assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
  });
  await test('reasoning/tool calls/tools/user/system and visible row content never supply code',async()=>{
    const db=database();proof(db);
    const link=protocol(db,[{role:'assistant',content:'plain',reasoning_content:assistant().content,tool_calls:[{function:{arguments:assistant().content}}]},
      {role:'tool',content:assistant().content},{role:'user',content:assistant().content},{role:'system',content:assistant().content}]);
    db.prepare('UPDATE messages SET content=? WHERE id=?').run(assistant().content,link.assistant);
    assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
  });
  await test('PNG mismatch and render-kind mismatch never cache code',async()=>{
    for(const messages of [[assistant(code.replace('#FF0000','#00FF00'))],[{role:'assistant',content:'```svg\n<svg></svg>\n```'}]]) {
      const db=database();proof(db);protocol(db,messages);assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
      assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
    }
  });
  await test('identical candidate duplicates are accepted but different codes with same PNG are ambiguous',async()=>{
    const db=database();proof(db);protocol(db,[assistant(),assistant()]);assert(await resolveGeneratedImageCode(db,origin,selfIds));
    const ambiguous=database();proof(ambiguous);protocol(ambiguous,[assistant(),assistant(code+'// invisible difference\n')]);
    assert.equal(await resolveGeneratedImageCode(ambiguous,origin,selfIds),null);
  });
  await test('same PNG candidate from another conversation never participates',async()=>{
    const db=database();proof(db);protocol(db,[assistant()],{userOrigin:'g:222222',assistantOrigin:'g:222222'});
    protocol(db,[assistant(code.replace('#FF0000','#00FF00'))]);assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
  });
  await test('resource/unknown DRAW commands fail closed without any fetch',async()=>{
    for(const unsafe of ['I 10,10 20,20 https://network.invalid/a.png','AVATAR 10,10 20 qq://700321','"I" 10,10 20,20 /etc/passwd','BOGUS 1']) {
      assert.equal(await renderGeneratedCode('draw',code+unsafe+'\n'),null);
    }
  });
  await test('synchronous preflight rejects tiny numeric-loop bombs before any renderer runs',async()=>{
    for(const unsafe of ['REGPOLY 100,100 50 1000000000000 F','REGPOLY 100,100 50 1e12 F','REGPOLY 100,100 50 1E+12 F',
      'REGPOLY 100,100 50 0xFFFFFFFFFFFF F','REGPOLY 100,100 50 361 F','STAR 100,100 50 20,1000000000000 F',
      'STAR 100,100 50 20,361 F','W -16000,-16000 16000,16000 5,30 S #000 2',
      'R 1e12,100 20,20 F #000','R 1e999,100 20,20 F #000','REGPOLY 100,100 50 Infinity F',
      'T 100,100 "huge font" #000 10000','STAMP 100,100 10000 "huge stamp"',
      'TAG 100,100 100,10000 "huge implicit font"']) {
      assert.equal(await renderGeneratedCode('draw',code+unsafe+'\n'),null,unsafe);
    }
    for(const canvas of ['@1000000000000x200','@4096x1','@5000x5000']) assert.equal(await renderGeneratedCode('draw',canvas+'\nC 100,100 20 F red'),null);
    assert.equal(await renderGeneratedCode('draw',code+'\n'.repeat(2001)),null);
    assert.equal(await renderGeneratedCode('draw',code+('REGPOLY 100,100 50 360 F\n').repeat(60)),null);
    assert.equal(await renderGeneratedCode('draw',code+'D "'+('M1,1 L2,2 ').repeat(1100)+'" S #000'),null);
    assert(await renderGeneratedCode('draw',code+'REGPOLY 100,100 30 12 F #000\nSTAR 100,100 30 10,12 F #000\nW 10,10 200,150 5,30 S #000 2'));
  });
  await test('SVG preflight bounds graph amplification, element depth, paths, coordinates and canvas',async()=>{
    const wrap=(inner:string,attributes='width="200" height="200"')=>'<svg xmlns="http://www.w3.org/2000/svg" '+attributes+'>'+inner+'</svg>';
    for(const unsafe of [wrap('<filter id="f"><feGaussianBlur stdDeviation="10"/></filter>'),wrap('<use href="#self" id="self"/>'),
      wrap('<pattern id="p"/>'),wrap('<mask id="m"/>'),wrap('<rect transform="scale(10000)"/>'),
      wrap('<text font-size="10000">huge glyphs</text>'),wrap('<rect style="filter:url(#f)"/>'),
      wrap('<rect x="1e12"/>'),wrap('<rect/>','width="1e12" height="200"'),wrap('<rect/>','width="4096" height="1"'),
      wrap('<g>'.repeat(33)+'</g>'.repeat(33)),wrap('<rect/>'.repeat(1001)),wrap('<path d="'+('M1 1 L2 2 ').repeat(2100)+'"/>')]) {
      assert.equal(await renderGeneratedCode('svg',unsafe),null);
    }
  });
  await test('DRAW D rejects only unsupported path A/S/T commands, not numeric/style/text arguments',async()=>{
    for(const command of ['A','a','S','s','T','t']) {
      assert.equal(await renderGeneratedCode('draw',code+'D "M20,20'+command+'30,30 0 0 1 90,90" S #ABCDEF 3\n'),null);
      assert.equal(await renderGeneratedCode('draw',code+'"D" S #ABCDEF “M20,20 '+command+' 30,30 0 0 1 90,90”\n'),null);
      assert.equal(await renderGeneratedCode('draw',code+'D M20,20'+command+'30,30 S #ABCDEF\n'),null);
    }
    assert(await renderGeneratedCode('draw',code+'D "M20,20 L90,20 H100 V40 C100,50 80,60 70,50 Q50,40 20,20 Z" S #ABCDEF 3\n'));
    assert(await renderGeneratedCode('draw',code+'D "m20,20 l20,0 h10 v10 c1,2 3,4 5,6 q1,2 3,4 z" S teal 3\n'));
    assert(await renderGeneratedCode('draw',code+'T 100,100 12 #000 "A S T are text, not path commands"\n'));
  });
  await test('legacy exact PNG equality does not authorize a path with falsely supported arc command',async()=>{
    const {renderDraw}=await import('../src/modules/render/draw.ts');
    const source=code+'D "M30,30 A20,10 0 0 1 90,90" S #000 2\n';
    const rendered=await renderDraw(source);
    const db=database();saveGeneratedDelivery(db,origin,{kind:'draw',contentHash:sha(rendered.png)},'101');
    protocol(db,[assistant(source)]);
    assert.equal(await resolveGeneratedImageCode(db,origin,selfIds),null);
    assert.equal(verifiedGeneratedDelivery(db,origin,selfIds)!.sourceCode,undefined);
  });
  await test('SVG image/filter resource, entity, CSS and embedding mechanisms are rejected',async()=>{
    const wrap=(inner:string)=>'<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200">'+inner+'</svg>';
    for(const unsafe of ['<image href="file:///etc/passwd"/>','<feImage href="#local-image"/>','<image href="data:image/png;base64,AA=="/>','<foreignObject/>','<script/>','<style>@import "x";</style>',
      '<use href="/etc/passwd"/>','<use href="https://network.invalid/a.svg#x"/>','<text>&amp;</text>','<rect fill="url(/etc/passwd)"/>','<rect style="fill:url(https://network.invalid/a)"/>']) {
      assert.equal(await renderGeneratedCode('svg',wrap(unsafe)),null);
    }
    assert.equal(await renderGeneratedCode('svg','<!DOCTYPE svg [<!ENTITY x SYSTEM "file:///etc/passwd">]>'+wrap('<text>&x;</text>')),null);
  });
  await test('safe standalone SVG with local gradient round-trips exact PNG hash',async()=>{
    const source='<svg xmlns="http://www.w3.org/2000/svg" width="200" height="200"><defs><linearGradient id="g"><stop stop-color="red"/></linearGradient></defs><rect width="200" height="200" fill="url(#g)"/></svg>\n';
    const r=await renderReplyImages('```svg\n'+source+'```',{tables:false});assert.equal(r.generatedImages.length,1);
    const db=database();saveGeneratedDelivery(db,origin,{kind:'svg',contentHash:r.generatedImages[0]!.contentHash},'101');
    protocol(db,[{role:'assistant',content:'```svg\n'+source+'```'}]);
    assert.deepEqual(await resolveGeneratedImageCode(db,origin,selfIds),{kind:'svg',sourceCode:source,sourceCodeHash:sha(source)});
  });
  await test('proof deletion during async replay cannot authorize a stale return/cache',async()=>{
    const db=database();proof(db);protocol(db,[assistant()]);const pending=resolveGeneratedImageCode(db,origin,selfIds);
    db.exec('DELETE FROM generated_image_deliveries');assert.equal(await pending,null);
  });
  await test('protocol deletion during async replay cannot cache deleted source',async()=>{
    const db=database();proof(db);protocol(db,[assistant()]);const pending=resolveGeneratedImageCode(db,origin,selfIds);
    db.exec('DELETE FROM assistant_protocols');assert.equal(await pending,null);
  });
  assert.equal(fetches,0);
  console.log(`Generated image source code: ${passed}/${passed}; network=0, QQ=0, production DB=0`);
} finally { globalThis.fetch=originalFetch; for(const db of databases) db.close();process.chdir(cwd); }
