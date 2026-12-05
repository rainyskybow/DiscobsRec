import {
  Client,
  Events,
  GatewayIntentBits,
  type Interaction,
  type VoiceBasedChannel,
  type VoiceState,
} from 'discord.js';
import type { AppConfig } from '../config.js';
import type { RecordingCoordinator } from '../coordinator/recordingCoordinator.js';
import { createLogger } from '../utils/logger.js';
import { adaptChatInputInteraction, executeCommand } from './commands.js';
import type { VoiceConnectionManager } from './voiceRecorder.js';

const logger = createLogger('DiscordBot');

export interface DiscobsBotOptions {
  config: AppConfig;
  voice: VoiceConnectionManager;
  coordinator: RecordingCoordinator;
}

/**
 * Discord Gateway 接続・スラッシュコマンド・VC入退室自動化を管理するBot本体。
 */
export class DiscobsBot {
  private readonly client: Client;
  private readonly config: AppConfig;
  private readonly voice: VoiceConnectionManager;
  private readonly coordinator: RecordingCoordinator;
  private stopped = false;

  constructor(options: DiscobsBotOptions) {
    this.config = options.config;
    this.voice = options.voice;
    this.coordinator = options.coordinator;

    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
    });

    this.registerEventHandlers();
  }

  private registerEventHandlers(): void {
    this.client.once(Events.ClientReady, (readyClient) => {
      logger.info(`Discord Bot にログインしました: ${readyClient.user.tag}`);
    });

    this.client.on(Events.Error, (error) => {
      logger.error('Discord クライアントエラーが発生しました', error);
    });

    this.client.on(Events.InteractionCreate, (interaction: Interaction) => {
      if (!interaction.isChatInputCommand()) {
        return;
      }
      const ctx = adaptChatInputInteraction(interaction);
      void executeCommand(ctx, {
        coordinator: this.coordinator,
        voice: this.voice,
        allowedUserIds: this.config.allowedUserIds,
      });
    });

    this.client.on(Events.VoiceStateUpdate, (oldState, newState) => {
      void this.handleVoiceStateUpdate(oldState, newState);
    });
  }

  private async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): Promise<void> {
    this.voice.handleVoiceStateUpdate(oldState, newState);

    const member = newState.member ?? oldState.member;
    if (member && member.user.bot) {
      return;
    }

    // 自動入室機能: 指定ユーザーがVCに参加した際にBotを自動入室させる
    if (
      this.config.autoJoinUserId &&
      member?.id === this.config.autoJoinUserId &&
      newState.channelId &&
      oldState.channelId !== newState.channelId &&
      !this.voice.isConnected()
    ) {
      try {
        let targetChannel: VoiceBasedChannel | null = newState.channel;
        if (this.config.autoJoinChannelId) {
          const fetched = await newState.guild.channels.fetch(this.config.autoJoinChannelId);
          if (fetched && fetched.isVoiceBased()) {
            targetChannel = fetched;
          }
        }
        if (targetChannel) {
          logger.info(
            `自動入室対象ユーザー (${member.displayName}) の参加を検知したためVCへ入室します: ${targetChannel.name}`,
          );
          await this.voice.joinChannel(targetChannel);
        }
      } catch (err) {
        logger.warn(`自動入室に失敗しました: ${(err as Error).message}`);
      }
    }

    // 空VC自動退出機能: Bot以外のメンバーが全員退出したら録音安全停止後に退出する
    if (this.config.autoLeaveOnEmpty && this.voice.isConnected()) {
      const connectedInfo = this.voice.getConnectedChannelInfo();
      if (
        connectedInfo &&
        oldState.channelId === connectedInfo.channelId &&
        newState.channelId !== connectedInfo.channelId
      ) {
        const remainingHumans = this.voice.getCurrentMembers();
        if (remainingHumans.length === 0) {
          logger.info(
            `ボイスチャンネル (${connectedInfo.channelName}) が無人になったため自動退出します。`,
          );
          if (this.coordinator.isRecordingOrPaused()) {
            try {
              await this.coordinator.stopFromDiscord();
            } catch (err) {
              logger.error('無人退出時の録音停止でエラーが発生しました', err);
            }
          }
          await this.voice.leaveChannel();
        }
      }
    }
  }

  public async start(): Promise<void> {
    await this.client.login(this.config.discordToken);
  }

  public async stop(): Promise<void> {
    if (this.stopped) {
      return;
    }
    this.stopped = true;
    if (this.voice.isConnected()) {
      await this.voice.leaveChannel();
    }
    this.client.destroy();
    logger.info('Discord Bot を停止しました。');
  }
}
