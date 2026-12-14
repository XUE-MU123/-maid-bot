import { makeLogger } from '../core/logger.ts';
import type { OneBotClient } from '../onebot/client.ts';

const log = makeLogger('model-nickname');

/** 去掉上一次附加的模型；内部仍用原昵称触发，QQ 个人资料才显示模型。 */
export function nicknameBase(nickname: string): string {
  return nickname.trim().replace(/\s+[（(][^()（）]+[)）]$/u, '').trim() || '柚子';
}

export class ModelNickname {
  private login: { base: string; displayed: string } | undefined;
  private updating = false;
  private requested = false;

  private readonly client: Pick<OneBotClient, 'call'>;
  private readonly currentModel: () => string;

  constructor(client: Pick<OneBotClient, 'call'>, currentModel: () => string) {
    this.client = client;
    this.currentModel = currentModel;
  }

  onLogin(nickname: string): void {
    this.login = { base: nicknameBase(nickname), displayed: nickname.trim() };
    this.sync();
  }

  onDisconnect(): void {
    this.login = undefined;
  }

  sync(): void {
    this.requested = true;
    if (this.updating || !this.login) return;
    this.updating = true;
    void this.flush();
  }

  private async flush(): Promise<void> {
    try {
      while (this.requested && this.login) {
        this.requested = false;
        const login = this.login;
        const model = this.currentModel().replace(/[()（）\p{Cc}\p{Cf}]/gu, ' ').replace(/\s+/gu, ' ').trim();
        if (!model) continue;
        const nickname = `${login.base} (${model})`;
        if (login.displayed === nickname) continue;
        try {
          await this.client.call('set_qq_profile', { nickname });
          login.displayed = nickname;
          log.info(`QQ 昵称已同步：${nickname}`);
        } catch (err) {
          log.warn(`QQ 昵称同步失败（聊天模型不受影响）：${String(err)}`);
        }
      }
    } finally {
      this.updating = false;
    }
  }
}
