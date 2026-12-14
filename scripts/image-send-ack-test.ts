// 纯离线OneBot回执验证：手工pending，不建WS连接、不发QQ。
import assert from 'node:assert/strict';
import { OneBotClient } from '../src/onebot/client.ts';
import { DEFAULT_CONFIG } from '../src/core/config.ts';
const client:any=new OneBotClient(structuredClone(DEFAULT_CONFIG));
let passed=0;
function check(name:string,raw:object,fail:boolean,strict=true){
 let resolved=false,rejected=false;
 client.pending.set('synthetic',{imageDeliverySend:strict,timer:setTimeout(()=>{},1000),resolve:()=>resolved=true,reject:()=>rejected=true});
 client.onMessage(JSON.stringify({echo:'synthetic',...raw}));
 assert.equal(rejected,fail,name);assert.equal(resolved,!fail,name);passed++;console.log('PASS '+name);
}
check('成功正数编号',{status:'ok',retcode:0,data:{message_id:123}},false);
check('成功负数编号',{status:'ok',retcode:0,data:{message_id:-123}},false);
check('失败状态但retcode0',{status:'failed',retcode:0,data:{message_id:123}},true);
check('非0错误码但状态ok',{status:'ok',retcode:100,data:{message_id:123}},true);
check('缺失状态',{retcode:0,data:{message_id:123}},true);
check('缺失错误码',{status:'ok',data:{message_id:123}},true);
for(const retcode of [null,'',false,'0'])check('非数值零不算明确图片成功'+JSON.stringify(retcode),{status:'ok',retcode,data:{message_id:123}},true);
for(const retcode of [null,'',false]){
 let delivery='';client.pending.set('synthetic',{imageDeliverySend:true,timer:setTimeout(()=>{},1000),resolve:()=>assert.fail('invalid receipt resolved'),reject:(e:any)=>delivery=e.delivery});
 client.onMessage(JSON.stringify({echo:'synthetic',status:'ok',retcode,data:{message_id:123}}));assert.equal(delivery,'uncertain');
}
for(const retcode of ['garbage','7',null,{},false]){
 let delivery='';client.pending.set('synthetic',{imageDeliverySend:true,timer:setTimeout(()=>{},1000),resolve:()=>assert.fail('malformed failure resolved'),reject:(e:any)=>delivery=e.delivery});
 client.onMessage(JSON.stringify({echo:'synthetic',status:'failed',retcode,data:{message_id:123}}));assert.equal(delivery,'uncertain');
}
for(const id of [0,'',null,{},'undefined','01','9007199254740992'])check('无效消息编号'+JSON.stringify(id),{status:'ok',retcode:0,data:{message_id:id}},true);
check('普通API保留原响应兼容',{data:{value:1}},false,false);
// call层只为带图的发送开启，不改变其他API/纯文字发送。
client.ws={readyState:1,send:(wire:string)=>{const request=JSON.parse(wire);const pending=client.pending.get(request.echo);const should=request.action==='send_group_msg'&&Array.isArray(request.params.message)&&request.params.message.some((s:any)=>s.type==='image');assert.equal(!!pending.imageDeliverySend,!!should);client.onMessage(JSON.stringify({echo:request.echo,status:'ok',retcode:0,data:{message_id:456}}));}};
await client.call('send_group_msg',{message:[{type:'image',data:{file:'base64://mock'}}]});
await client.call('send_group_msg',{message:[{type:'text',data:{text:'mock'}}]});
await client.call('get_msg',{message_id:456});passed++;
console.log(`图片交付回执：${passed}/${passed}（无真实WS/QQ）`);
