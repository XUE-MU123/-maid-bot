import type { IncomingMessage, ServerResponse } from 'node:http';
import { MemeWikiError } from '../modules/memewiki.ts';
import type { MemeWikiService } from '../modules/memewiki.ts';
function json(res: ServerResponse, status: number, value: unknown): void {
  const bytes = Buffer.from(JSON.stringify(value));
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
  res.end(bytes);
}
async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  const contentType = String(req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (contentType && contentType !== 'application/json') throw new MemeWikiError(415, 'json_required');
  let size = 0; const chunks: Buffer[] = [];
  // Explicit request timeout without destroying the response before the caller can see JSON.
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new MemeWikiError(408, 'request_timeout')), 10000); });
  try {
    return await Promise.race([timeout, (async () => {
      for await (const chunk of req) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk); size += bytes.length;
        if (size > 524288) throw new MemeWikiError(413, 'request_too_large');
        chunks.push(bytes);
      }
      let parsed: unknown;
      try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { throw new MemeWikiError(400, 'invalid_json'); }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new MemeWikiError(400, 'invalid_object');
      return parsed as Record<string, unknown>;
    })()]);
  } finally { if (timer) clearTimeout(timer); }
}
function only(input: Record<string, unknown>, keys: readonly string[]): void { if (Object.keys(input).some(k => !keys.includes(k))) throw new MemeWikiError(400, 'invalid_fields'); }
const MESSAGES: Record<string,string> = {
  backup_space:'磁盘剩余空间不足，无法安全备份；原有词条未更改', not_found:'接口不存在', invalid_list:'查询或分页参数无效', invalid_title:'标题不能为空且不能超过256字', entry_not_found:'没有这个词条', invalid_entry:'词条字段不完整、过长或格式无效', invalid_revision:'修订标识无效', invalid_fields:'请求包含不支持的字段', invalid_config:'配置字段或取值无效', invalid_json:'JSON格式无效', invalid_object:'请求必须是JSON对象', title_conflict:'同名词条已存在，请更换标题', slug_conflict:'此slug已被其他词条使用', revision_conflict:'词条已被修改，请刷新后重试', database_unavailable:'词库不存在或不可用', database_write_failed:'词库写入失败，原记录已保留', config_write_failed:'配置保存失败，原配置未更改', sync_running:'正在同步，请等待完成', json_required:'请使用JSON请求体', request_timeout:'请求超时', request_too_large:'请求体超过大小限制', internal_error:'操作失败，请稍后重试',
};
export function memeWikiErrorMessage(category: string): string {
  return MESSAGES[category] || (category.startsWith('network_') ? '无法安全读取远端数据，请稍后重试' : category.startsWith('sync_') ? '同步数据校验失败，原有词条未更改' : '操作失败，请稍后重试');
}
/** Caller owns gateway auth and prefix dispatch. This adapter contains no credentials or alternate routes. */
export async function handleMemeWiki(req: IncomingMessage, res: ServerResponse, url: URL, service: MemeWikiService): Promise<void> {
  const path = url.pathname;
  try {
    if (req.method === 'GET') {
      if (path === '/api/memewiki/state') return json(res,200,service.state());
      if (path === '/api/memewiki/list') return json(res,200,service.list(url.searchParams.get('q') || '', Number(url.searchParams.get('offset') ?? 0), Number(url.searchParams.get('limit') ?? 40)));
      if (path === '/api/memewiki/get') return json(res,200,{ok:true,item:service.get(url.searchParams.get('title') || '')});
      if (path === '/api/memewiki/sync') return json(res,200,{ok:true,sync:service.syncState()});
    }
    // Resolve known route before consuming any request body: forbidden routes do no work.
    if (req.method !== 'POST' || !['/api/memewiki/config','/api/memewiki/save','/api/memewiki/delete','/api/memewiki/sync','/api/memewiki/check-update'].includes(path)) return json(res,404,{ok:false,error:'接口不存在'});
    const input = await body(req);
    if (path === '/api/memewiki/config') return json(res,200,{ok:true,config:service.updateConfig(input)});
    if (path === '/api/memewiki/save') { const item=service.save(input); return json(res,200,{ok:true,item,title:item.title}); }
    if (path === '/api/memewiki/delete') { only(input,['title','revision']); service.delete(input.title as string,input.revision as string | undefined); return json(res,200,{ok:true}); }
    only(input,[]);
    if (path === '/api/memewiki/sync') return json(res,200,{ok:true,sync:service.startSync()});
    return json(res,200,{ok:true,...await service.checkVersion()});
  } catch (error) {
    json(res,error instanceof MemeWikiError ? error.status : 500,{ok:false,error:memeWikiErrorMessage(error instanceof MemeWikiError ? error.message : 'internal_error')});
  }
}
