// 真sendTaskResult、假WS严格回执；只读写临时缓存，不发QQ。
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { OneBotClient } from '../src/onebot/client.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
const cwd=process.cwd(),scratch=mkdtempSync(join(tmpdir(),'maid-ai-send-'));process.chdir(scratch);mkdirSync('cache');writeFileSync('cache/fixture.png',Buffer.from('local-render-fixture'));writeFileSync('outside.txt','private');
const client:any=new OneBotClient(structuredClone(DEFAULT_CONFIG));client.status={connected:true,selfId:'999999'};let calls=0,bad=false;
client.ws={readyState:1,send:(wire:string)=>{const req=JSON.parse(wire);calls++;assert.equal(client.pending.get(req.echo).reminderSend,true);assert.equal(req.params.message[0].type,'text');if(req.params.message.length===2)assert(req.params.message[1].data.file.startsWith('base64://'));client.onMessage(JSON.stringify({echo:req.echo,status:'ok',retcode:0,data:{message_id:bad?[123]:712345}}));}};
try{
 assert.equal(await client.sendTaskResult('group','700321',{text:'当前AI结果'}),'712345');
 assert.equal(await client.sendTaskResult('private','222222',{text:'图',images:[join(scratch,'cache/fixture.png')]}),'712345');
 const before=calls;for(const images of [[join(scratch,'outside.txt')],[join(scratch,'cache/missing.png')],['https://external.invalid/private.png']])await assert.rejects(client.sendTaskResult('group','700321',{text:'不发送',images}),(e:any)=>e.delivery==='failed');assert.equal(calls,before);
 bad=true;await assert.rejects(client.sendTaskResult('group','700321',{text:'异常回执'}),(e:any)=>e.delivery==='uncertain');
 console.log('PASS AI结果文本/本地媒体单包严格回执、越界/缺文件预发送失败、数组假回执不成功；QQ=0');
}finally{process.chdir(cwd);}
