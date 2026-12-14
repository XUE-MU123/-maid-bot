// OneBot v11 WebSocket 客户端：连 SnowLuma，收发事件，带 echo 请求/响应与自动重连。
import WebSocket from 'ws';
import { EventEmitter } from 'node:events';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve, sep } from 'node:path';
import { makeLogger } from '../core/logger.ts';
import type { Config, OneBotEvent, Segment } from '../core/types.ts';

const log = makeLogger('onebot');

export interface OneBotStatus {
  connected: boolean;
  selfId: string;
  connectedAt: number | null;
  lastError: string;
  reconnects: number;
}

interface Pending {
  /** 发图交付证明要求明确成功回执；其它API沿原契约。 */
  imageDeliverySend?: boolean;
  reminderSend?: boolean;
  profileAction?: boolean;
  muteAction?: boolean;
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class OneBotClient extends EventEmitter {
  private cfg: Config;
  private ws: WebSocket | null = null;
  private echo = 0;
  private pending = new Map<string, Pending>();
  private closed = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private status: OneBotStatus = {
    connected: false, selfId: '', connectedAt: null, lastError: '', reconnects: 0,
  };

  constructor(cfg: Config) {
    super();
    this.cfg = cfg;
  }

  getStatus(): OneBotStatus { return { ...this.status }; }
  isConnected(): boolean { return this.status.connected; }

  connect(): void {
    if (this.closed) return;
    const { wsUrl, accessToken } = this.cfg.onebot;
    const headers: Record<string, string> = {};
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;

    log.info(`连接 ${wsUrl}`);
    let ws: WebSocket;
    try {
      ws = new WebSocket(wsUrl, { headers, handshakeTimeout: 10000 });
    } catch (err) {
      this.status.lastError = String(err);
      this.scheduleReconnect();
      return;
    }
    this.ws = ws;

    ws.on('open', () => {
      this.status.connected = true;
      this.status.connectedAt = Date.now();
      this.status.lastError = '';
      log.info('OneBot 已连接');
      this.emit('connected');
      // 握手后问一下自己是谁
      void this.call('get_login_info', {}).then((info) => {
        const data = info as { user_id?: number | string; nickname?: string } | null;
        if (data?.user_id) {
          this.status.selfId = String(data.user_id);
          const nick = String(data.nickname ?? '');
          log.info(`登录账号 ${this.status.selfId} ${nick}`);
          this.emit('login', this.status.selfId, nick);
        }
      }).catch(() => { /* 忽略 */ });
    });

    ws.on('message', (buf) => this.onMessage(buf.toString()));

    ws.on('close', (code, reason) => {
      const wasConnected = this.status.connected;
      this.status.connected = false;
      this.status.connectedAt = null;
      this.rejectAll(new Error('连接已关闭'));
      if (wasConnected) log.warn(`OneBot 断开 code=${code} ${reason?.toString() ?? ''}`);
      this.emit('disconnected');
      this.scheduleReconnect();
    });

    ws.on('error', (err) => {
      this.status.lastError = String(err?.message ?? err);
      log.warn(`OneBot 连接错误：${this.status.lastError}`);
    });
  }

  private scheduleReconnect(): void {
    if (this.closed || this.reconnectTimer) return;
    const wait = Math.max(1000, this.cfg.onebot.reconnectMs);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.closed) return;
      this.status.reconnects++;
      this.connect();
    }, wait);
    this.reconnectTimer.unref?.();
  }

  private onMessage(raw: string): void {
    let data: Record<string, unknown>;
    try { data = JSON.parse(raw) as Record<string, unknown>; }
    catch { return; }

    // API 响应
    if (typeof data.echo === 'string' && this.pending.has(data.echo)) {
      const p = this.pending.get(data.echo);
      if (!p) return;
      this.pending.delete(data.echo);
      clearTimeout(p.timer);
      const retcode = Number(data.retcode ?? 0);
      if (p.profileAction || p.muteAction) {
        if (data.status === 'ok' && (data.retcode === 0 || data.retcode === '0')) p.resolve(data.data ?? null);
        else if (data.status === 'failed' || Number.isFinite(retcode) && retcode !== 0) {
          p.reject(new Error(`${String(data.wording ?? data.message ?? 'QQ 返回动作失败')} (retcode=${retcode})`));
        } else p.reject(new Error('QQ 未返回明确回执，执行结果未确认。'));
        return;
      }
      const sendId = String((data.data as {message_id?:unknown} | null)?.message_id ?? '');
      const rawSendId = (data.data as {message_id?:unknown} | null)?.message_id;
      const invalidSend = p.imageDeliverySend && (data.status !== 'ok' || data.retcode !== 0
        || (typeof rawSendId !== 'number' && typeof rawSendId !== 'string')
        || !/^-?[1-9]\d*$/.test(sendId) || !Number.isSafeInteger(Number(sendId)));
      if (p.reminderSend) {
        const rawId = (data.data as { message_id?: unknown } | null)?.message_id;
        const valid = data.status === 'ok' && data.retcode === 0
          && (typeof rawId === 'number' || typeof rawId === 'string')
          && /^-?[1-9]\d*$/.test(sendId) && Number.isSafeInteger(Number(sendId));
        if (!valid) {
          const delivery = data.status === 'failed' && data.retcode !== undefined && retcode !== 0 ? 'failed' : 'uncertain';
          p.reject(Object.assign(new Error('定时提醒发送未取得明确成功回执'), { delivery }));
        } else p.resolve(data.data);
        return;
      }
      if (invalidSend || retcode !== 0 && data.status === 'failed') {
        const error = new Error(`${String(data.wording ?? data.message ?? 'API 调用失败')} (retcode=${retcode})`);
        // Attachment accounting distinguishes a definite rejection from an invalid/unknown receipt.
        p.reject(p.imageDeliverySend ? Object.assign(error, {
          delivery: data.status === 'failed' && typeof data.retcode === 'number' && Number.isSafeInteger(data.retcode)
            && data.retcode !== 0 ? 'failed' : 'uncertain',
        }) : error);
      } else {
        p.resolve(data.data ?? null);
      }
      return;
    }
    if (typeof data.echo === 'number' && this.pending.has(String(data.echo))) {
      return; // 数字 echo 不处理
    }

    // 事件
    this.emit('event', data as OneBotEvent);
  }

  private rejectAll(err: Error): void {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(err);
    }
    this.pending.clear();
  }

  call<T = unknown>(action: string, params: Record<string, unknown> = {}, timeoutMs = 15000, reminderSend = false): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const ws = this.ws;
      const imageDeliverySend = (action === 'send_group_msg' || action === 'send_private_msg')
        && Array.isArray(params.message) && params.message.some((segment: Segment) => segment?.type === 'image');
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        const error = new Error(`未连接到 OneBot（${action}）`);
        reject(imageDeliverySend ? Object.assign(error, { delivery: 'failed' }) : error);
        return;
      }
      const echo = `m${++this.echo}`;
      const timer = setTimeout(() => {
        this.pending.delete(echo);
        reject(new Error(`OneBot 接口超时：${action}`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(echo, {
        reminderSend,
        imageDeliverySend,
        profileAction: action === 'set_qq_profile',
        muteAction: action === 'set_group_ban' || action === 'set_group_whole_ban',
        resolve: (v) => resolve(v as T),
        reject,
        timer,
      });
      try {
        ws.send(JSON.stringify({ action, params, echo }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(echo);
        reject(new Error(`发送失败：${String(err)}`));
      }
    });
  }

  close(): void {
    this.closed = true;
    if (this.reconnectTimer) { clearTimeout(this.reconnectTimer); this.reconnectTimer = null; }
    try { this.ws?.close(); } catch { /* 忽略 */ }
  }

  // ---------- 常用 API 封装 ----------

  /** 定时提醒专用：纯文本段且必须收到明确成功回执，其余发送契约不变。 */
  async sendReminder(type: 'group' | 'private', targetId: string, text: string): Promise<string> {
    if (!/^\d{1,15}$/.test(targetId) || !Number.isSafeInteger(Number(targetId)) || Number(targetId) <= 0)
      throw Object.assign(new Error('提醒目标无效'), { delivery: 'failed' });
    if (!this.isConnected()) throw Object.assign(new Error('QQ未连接，提醒未发送'), { delivery: 'failed' });
    const action = type === 'group' ? 'send_group_msg' : 'send_private_msg';
    const params = { [type === 'group' ? 'group_id' : 'user_id']: Number(targetId), message: [{ type: 'text', data: { text } }] };
    const result = await this.call<{ message_id: number | string }>(action, params, 15000, true);
    return String(result.message_id);
  }

  /** AI任务结果独立严格回执；只允许文本及受控cache内已渲染图片，一包交付。 */
  async sendTaskResult(type: 'group' | 'private', targetId: string, result: { text: string; images?: string[] }): Promise<string> {
    if (!/^[1-9]\d{0,14}$/.test(targetId) || !Number.isSafeInteger(Number(targetId)))
      throw Object.assign(new Error('任务目标无效'), { delivery: 'failed' });
    if (!this.isConnected()) throw Object.assign(new Error('QQ未连接'), { delivery: 'failed' });
    const segments: Segment[] = [];
    if (result.text.trim()) segments.push({ type: 'text', data: { text: result.text } });
    try {
      const cache = result.images?.length ? realpathSync(resolve(process.cwd(), 'cache')) : '';
      for (const path of result.images ?? []) {
        const file = realpathSync(path);
        if (!file.startsWith(cache + sep) || !statSync(file).isFile() || statSync(file).size > 8 * 1024 * 1024) throw new Error('invalid image');
        segments.push({ type: 'image', data: { file: 'base64://' + readFileSync(file).toString('base64') } });
      }
    } catch { throw Object.assign(new Error('任务图片不可读取或路径大小无效，未发送'), { delivery: 'failed' }); }
    if (!segments.length) throw Object.assign(new Error('任务结果为空'), { delivery: 'failed' });
    const action = type === 'group' ? 'send_group_msg' : 'send_private_msg';
    const response = await this.call<{ message_id: number | string }>(action, { [type === 'group' ? 'group_id' : 'user_id']: Number(targetId), message: segments }, 15000, true);
    return String(response.message_id);
  }

  async sendGroupMsg(groupId: string, message: string | Segment[]): Promise<string> {
    const r = await this.call<{ message_id?: number | string }>('send_group_msg', { group_id: Number(groupId), message });
    return String(r?.message_id ?? '');
  }

  async sendPrivateMsg(userId: string, message: string | Segment[]): Promise<string> {
    const r = await this.call<{ message_id?: number | string }>('send_private_msg', { user_id: Number(userId), message });
    return String(r?.message_id ?? '');
  }

  async sendGroupForward(groupId: string, messages: unknown[]): Promise<string> {
    const r = await this.call<{ message_id?: number | string }>('send_group_forward_msg', {
      group_id: Number(groupId),
      messages,
    });
    return String(r?.message_id ?? '');
  }

  async setGroupBan(groupId: string, userId: string, durationSec: number): Promise<void> {
    await this.call('set_group_ban', { group_id: Number(groupId), user_id: Number(userId), duration: durationSec });
  }

  async setGroupWholeBan(groupId: string, enable: boolean): Promise<void> {
    await this.call('set_group_whole_ban', { group_id: Number(groupId), enable });
  }

  async deleteMsg(messageId: string): Promise<void> {
    await this.call('delete_msg', { message_id: Number(messageId) });
  }

  async getGroupMemberList(groupId: string): Promise<Array<Record<string, unknown>>> {
    const r = await this.call<Array<Record<string, unknown>>>('get_group_member_list', { group_id: Number(groupId) });
    return r ?? [];
  }

  /** 单个群成员资料：用来把 @700321 翻译成「@昵称」 */
  async getGroupMemberInfo(groupId: string, userId: string, timeoutMs?: number): Promise<Record<string, unknown> | null> {
    try {
      return await this.call<Record<string, unknown> | null>('get_group_member_info', {
        group_id: Number(groupId),
        user_id: Number(userId),
        no_cache: false,
      }, timeoutMs);
    } catch {
      return null;
    }
  }

  async getGroupInfo(groupId: string, timeoutMs?: number): Promise<Record<string, unknown> | null> {
    return await this.call<Record<string, unknown> | null>('get_group_info', { group_id: Number(groupId) }, timeoutMs);
  }

  async getGroupList(timeoutMs?: number): Promise<Array<Record<string, unknown>>> {
    return (await this.call<Array<Record<string, unknown>>>('get_group_list', {}, timeoutMs)) ?? [];
  }

  async getFriendList(timeoutMs?: number): Promise<Array<Record<string, unknown>>> {
    return (await this.call<Array<Record<string, unknown>>>('get_friend_list', {}, timeoutMs)) ?? [];
  }

  async getMsg(messageId: string): Promise<Record<string, unknown> | null> {
    return await this.call<Record<string, unknown> | null>('get_msg', { message_id: Number(messageId) });
  }

  /** 查询真实 QQ 昵称（不取群名片） */
  async getStrangerInfo(userId: string, timeoutMs?: number): Promise<Record<string, unknown> | null> {
    return await this.call<Record<string, unknown> | null>('get_stranger_info', { user_id: Number(userId) }, timeoutMs);
  }

  /** 群禁言名单（OneBot 没有直接接口，用成员列表里禁言截止时间推算） */
  async getMutedList(groupId: string): Promise<Array<{ userId: string; name: string; until: number }>> {
    const members = await this.getGroupMemberList(groupId);
    const now = Math.floor(Date.now() / 1000);
    const out: Array<{ userId: string; name: string; until: number }> = [];
    for (const m of members) {
      const shut = Number((m as Record<string, unknown>).shut_up_timestamp ?? 0);
      if (shut > now) {
        out.push({
          userId: String(m.user_id ?? ''),
          name: String(m.card ?? m.nickname ?? ''),
          until: shut,
        });
      }
    }
    return out;
  }
}
