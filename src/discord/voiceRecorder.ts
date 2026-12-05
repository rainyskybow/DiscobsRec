import {
  EndBehaviorType,
  entersState,
  joinVoiceChannel,
  VoiceConnectionStatus,
  type AudioReceiveStream,
  type VoiceConnection,
} from '@discordjs/voice';
import type { VoiceBasedChannel, VoiceState } from 'discord.js';
import prism from 'prism-media';
import { AUDIO_CHANNELS, AUDIO_SAMPLE_RATE, type TrackUserInfo } from '../audio/types.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('VoiceRecorder');

const VOICE_CONNECT_TIMEOUT_MS = 15000;
const OPUS_FRAME_SIZE = 960;

export interface ConnectedChannelInfo {
  guildId: string;
  channelId: string;
  channelName: string;
}

export interface IVoiceRecorder {
  isConnected(): boolean;
  getConnectedChannelInfo(): ConnectedChannelInfo | null;
  getCurrentMembers(): TrackUserInfo[];
  joinChannel(channel: VoiceBasedChannel): Promise<void>;
  leaveChannel(): Promise<void>;
  startReceiving(
    onPcm: (user: TrackUserInfo, pcm: Buffer) => void,
    onUserJoined: (user: TrackUserInfo) => void,
  ): void;
  stopReceiving(): void;
  handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void;
}

interface UserSubscription {
  user: TrackUserInfo;
  opusStream: AudioReceiveStream;
  decoder: prism.opus.Decoder;
  onSpeakingErrorCount: number;
}

/**
 * Discord ボイスチャンネルへの接続管理およびユーザー別Opusストリームの受信・PCMデコードを担当する。
 */
export class VoiceConnectionManager implements IVoiceRecorder {
  private connection: VoiceConnection | null = null;
  private channel: VoiceBasedChannel | null = null;
  private receivingActive = false;
  private onPcmCallback: ((user: TrackUserInfo, pcm: Buffer) => void) | null = null;
  private onUserJoinedCallback: ((user: TrackUserInfo) => void) | null = null;
  private speakingListener: ((userId: string) => void) | null = null;
  private readonly subscriptions = new Map<string, UserSubscription>();

  public isConnected(): boolean {
    return (
      this.connection !== null &&
      this.channel !== null &&
      this.connection.state.status !== VoiceConnectionStatus.Destroyed
    );
  }

  public getConnectedChannelInfo(): ConnectedChannelInfo | null {
    if (!this.isConnected() || !this.channel) {
      return null;
    }
    return {
      guildId: this.channel.guild.id,
      channelId: this.channel.id,
      channelName: this.channel.name,
    };
  }

  public getCurrentMembers(): TrackUserInfo[] {
    if (!this.channel) {
      return [];
    }
    const members: TrackUserInfo[] = [];
    for (const member of this.channel.members.values()) {
      if (!member.user.bot) {
        members.push({
          userId: member.id,
          displayName: member.displayName,
        });
      }
    }
    return members;
  }

  public async joinChannel(channel: VoiceBasedChannel): Promise<void> {
    if (this.isConnected() && this.channel?.id === channel.id) {
      logger.debug(`すでに同じボイスチャンネル (${channel.name}) に接続しています。`);
      return;
    }

    if (this.connection) {
      await this.leaveChannel();
    }

    logger.info(`ボイスチャンネルへ接続中: ${channel.name} (${channel.id})`);
    const connection = joinVoiceChannel({
      channelId: channel.id,
      guildId: channel.guild.id,
      adapterCreator: channel.guild.voiceAdapterCreator,
      selfDeaf: false,
      selfMute: true,
    });

    this.connection = connection;
    this.channel = channel;

    connection.on(VoiceConnectionStatus.Disconnected, async () => {
      try {
        await Promise.race([
          entersState(connection, VoiceConnectionStatus.Signalling, 5000),
          entersState(connection, VoiceConnectionStatus.Connecting, 5000),
        ]);
      } catch {
        if (this.connection === connection) {
          logger.warn('ボイス接続が切断され再接続に失敗したため接続を破棄しました。');
          this.cleanupConnectionOnly();
        }
      }
    });

    connection.on('error', (error) => {
      logger.warn(`ボイス接続エラー: ${error.message}`);
    });

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, VOICE_CONNECT_TIMEOUT_MS);
      logger.info(`ボイスチャンネルに接続しました: ${channel.name}`);
    } catch (error) {
      this.cleanupConnectionOnly();
      throw new Error(
        `ボイスチャンネル (${channel.name}) への接続がタイムアウトしました: ${(error as Error).message}`,
      );
    }
  }

  public async leaveChannel(): Promise<void> {
    this.stopReceiving();
    this.cleanupConnectionOnly();
    logger.info('ボイスチャンネルから退出しました。');
  }

  private cleanupConnectionOnly(): void {
    this.stopReceiving();
    if (this.connection) {
      try {
        if (this.connection.state.status !== VoiceConnectionStatus.Destroyed) {
          this.connection.destroy();
        }
      } catch (err) {
        logger.debug('ボイス接続破棄時のエラーを無視しました', err);
      }
      this.connection = null;
    }
    this.channel = null;
  }

  public startReceiving(
    onPcm: (user: TrackUserInfo, pcm: Buffer) => void,
    onUserJoined: (user: TrackUserInfo) => void,
  ): void {
    if (!this.connection || !this.channel) {
      throw new Error('ボイスチャンネルに接続していないため音声受信を開始できません。');
    }

    this.stopReceiving();
    this.receivingActive = true;
    this.onPcmCallback = onPcm;
    this.onUserJoinedCallback = onUserJoined;

    // 現在入室している全メンバーの受信ストリームを即座に開始する
    for (const user of this.getCurrentMembers()) {
      this.subscribeUser(user);
    }

    // 発話開始イベントを補完トリガーとして監視し、未購読ユーザーを自動購読する
    this.speakingListener = (userId: string) => {
      if (!this.receivingActive || !this.channel) {
        return;
      }
      if (this.subscriptions.has(userId)) {
        return;
      }
      const member = this.channel.members.get(userId);
      if (!member || member.user.bot) {
        return;
      }
      const user: TrackUserInfo = {
        userId: member.id,
        displayName: member.displayName,
      };
      this.onUserJoinedCallback?.(user);
      this.subscribeUser(user);
    };

    this.connection.receiver.speaking.on('start', this.speakingListener);
    logger.info('ボイスチャンネルの音声受信を開始しました。');
  }

  public stopReceiving(): void {
    this.receivingActive = false;

    if (this.connection && this.speakingListener) {
      this.connection.receiver.speaking.off('start', this.speakingListener);
    }
    this.speakingListener = null;

    for (const userId of Array.from(this.subscriptions.keys())) {
      this.unsubscribeUser(userId);
    }

    this.onPcmCallback = null;
    this.onUserJoinedCallback = null;
  }

  public handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState): void {
    if (!this.channel) {
      return;
    }

    const member = newState.member ?? oldState.member;
    if (!member || member.user.bot) {
      return;
    }

    const currentChannelId = this.channel.id;
    const wasInChannel = oldState.channelId === currentChannelId;
    const isInChannel = newState.channelId === currentChannelId;

    if (!wasInChannel && isInChannel) {
      const user: TrackUserInfo = {
        userId: member.id,
        displayName: member.displayName,
      };
      if (this.receivingActive) {
        this.onUserJoinedCallback?.(user);
        this.subscribeUser(user);
      }
    } else if (wasInChannel && !isInChannel) {
      this.unsubscribeUser(member.id);
    }
  }

  private subscribeUser(user: TrackUserInfo, previousErrors = 0): void {
    if (!this.connection || !this.receivingActive) {
      return;
    }
    if (this.subscriptions.has(user.userId)) {
      return;
    }

    const opusStream = this.connection.receiver.subscribe(user.userId, {
      end: {
        behavior: EndBehaviorType.Manual,
      },
    });

    const decoder = new prism.opus.Decoder({
      rate: AUDIO_SAMPLE_RATE,
      channels: AUDIO_CHANNELS,
      frameSize: OPUS_FRAME_SIZE,
    });

    const sub: UserSubscription = {
      user,
      opusStream,
      decoder,
      onSpeakingErrorCount: previousErrors,
    };
    this.subscriptions.set(user.userId, sub);

    const handleStreamFailure = (sourceName: string, err: Error): void => {
      if (!this.receivingActive) {
        return;
      }
      logger.warn(
        `音声デコード/受信エラー (${user.displayName}, ${sourceName}): ${err.message}`,
      );
      const current = this.subscriptions.get(user.userId);
      if (!current) {
        return;
      }
      const nextErrCount = current.onSpeakingErrorCount + 1;
      this.unsubscribeUser(user.userId);

      // 不正パケット等による一時的エラーなら該当ユーザーのみ安全に再購読する
      if (nextErrCount <= 3 && this.receivingActive) {
        setTimeout(() => {
          if (this.receivingActive && this.channel?.members.has(user.userId)) {
            this.subscribeUser(user, nextErrCount);
          }
        }, 100);
      }
    };

    opusStream.on('error', (err) => handleStreamFailure('opusStream', err));
    decoder.on('error', (err) => handleStreamFailure('opusDecoder', err));

    decoder.on('data', (pcm: Buffer) => {
      if (this.receivingActive && this.onPcmCallback) {
        this.onPcmCallback(user, pcm);
      }
    });

    opusStream.pipe(decoder);
    logger.debug(`音声受信ストリームを購読しました: ${user.displayName} (${user.userId})`);
  }

  private unsubscribeUser(userId: string): void {
    const sub = this.subscriptions.get(userId);
    if (!sub) {
      return;
    }
    this.subscriptions.delete(userId);

    try {
      sub.opusStream.unpipe(sub.decoder);
    } catch {
      // ignore unpipe errors
    }
    sub.opusStream.removeAllListeners();
    sub.decoder.removeAllListeners();
    try {
      sub.opusStream.destroy();
    } catch {
      // ignore destroy errors
    }
    try {
      sub.decoder.destroy();
    } catch {
      // ignore destroy errors
    }
    logger.debug(`音声受信ストリームを解除しました: ${sub.user.displayName} (${userId})`);
  }
}
