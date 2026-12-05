import {
  MessageFlags,
  SlashCommandBuilder,
  type ChatInputCommandInteraction,
  type GuildMember,
  type VoiceBasedChannel,
} from 'discord.js';
import type { RecordingCoordinator } from '../coordinator/recordingCoordinator.js';
import type { IVoiceRecorder } from './voiceRecorder.js';
import { createLogger } from '../utils/logger.js';

const logger = createLogger('Commands');

export function buildCommandDefinitions() {
  const joinCommand = new SlashCommandBuilder()
    .setName('join')
    .setDescription('実行者が現在参加しているボイスチャンネルにBotを呼び出します');

  const leaveCommand = new SlashCommandBuilder()
    .setName('leave')
    .setDescription('Botをボイスチャンネルから退出させます')
    .addBooleanOption((option) =>
      option
        .setName('force')
        .setDescription('録音中の場合に録音を停止・保存してから強制退出します')
        .setRequired(false),
    );

  const recCommand = new SlashCommandBuilder()
    .setName('rec')
    .setDescription('OBS録画と連動したDiscord通話の個別トラック録音を操作します')
    .addSubcommand((sub) =>
      sub
        .setName('start')
        .setDescription('OBS録画とDiscord個別トラック録音を同時に開始します'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('stop')
        .setDescription('OBS録画とDiscord個別トラック録音を停止して保存します'),
    )
    .addSubcommand((sub) =>
      sub
        .setName('status')
        .setDescription('OBS接続・VC接続・現在の録音状態を表示します'),
    );

  return [joinCommand.toJSON(), leaveCommand.toJSON(), recCommand.toJSON()];
}

export interface CommandExecutionContext {
  commandName: string;
  guildId: string | null;
  userId: string;
  memberVoiceChannel: VoiceBasedChannel | null;
  subcommand: string | null;
  forceOption: boolean;
  deferReply(ephemeral?: boolean): Promise<void>;
  editReply(content: string): Promise<void>;
  reply(content: string, ephemeral?: boolean): Promise<void>;
}

export interface CommandDependencies {
  coordinator: Pick<
    RecordingCoordinator,
    'isRecordingOrPaused' | 'startFromDiscord' | 'stopFromDiscord' | 'getStatus'
  >;
  voice: Pick<IVoiceRecorder, 'isConnected' | 'joinChannel' | 'leaveChannel'>;
  allowedUserIds: readonly string[];
}

export function adaptChatInputInteraction(
  interaction: ChatInputCommandInteraction,
): CommandExecutionContext {
  const member = interaction.member as GuildMember | null;
  const memberVoiceChannel = member?.voice?.channel ?? null;

  let subcommand: string | null = null;
  if (interaction.commandName === 'rec') {
    subcommand = interaction.options.getSubcommand(false);
  }

  const forceOption =
    interaction.commandName === 'leave'
      ? (interaction.options.getBoolean('force') ?? false)
      : false;

  return {
    commandName: interaction.commandName,
    guildId: interaction.guildId,
    userId: interaction.user.id,
    memberVoiceChannel,
    subcommand,
    forceOption,
    deferReply: async (ephemeral = false) => {
      await interaction.deferReply(
        ephemeral ? { flags: MessageFlags.Ephemeral } : undefined,
      );
    },
    editReply: async (content: string) => {
      await interaction.editReply({ content });
    },
    reply: async (content: string, ephemeral = false) => {
      await interaction.reply({
        content,
        flags: ephemeral ? MessageFlags.Ephemeral : undefined,
      });
    },
  };
}

function formatDurationSeconds(ms: number): string {
  const totalSec = Math.floor(ms / 1000);
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  const seconds = totalSec % 60;
  return `${String(hours).padStart(2, '0')}:${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
}

function translateStateLabel(state: string): string {
  switch (state) {
    case 'idle':
      return '待機中';
    case 'starting':
      return '開始処理中';
    case 'recording':
      return '録音中';
    case 'paused':
      return '一時停止中';
    case 'stopping':
      return '停止処理中';
    default:
      return state;
  }
}

export async function executeCommand(
  ctx: CommandExecutionContext,
  deps: CommandDependencies,
): Promise<void> {
  if (!ctx.guildId) {
    await ctx.reply('[エラー] このコマンドはサーバー内のテキストチャンネルでのみ実行できます。', true);
    return;
  }

  if (deps.allowedUserIds.length > 0 && !deps.allowedUserIds.includes(ctx.userId)) {
    logger.warn(`許可されていないユーザーによるコマンド実行を拒否しました: userId=${ctx.userId}`);
    await ctx.reply('[権限エラー] このコマンドを実行する権限がありません。', true);
    return;
  }

  try {
    if (ctx.commandName === 'join') {
      if (!ctx.memberVoiceChannel) {
        await ctx.reply('[エラー] 先にボイスチャンネルへ参加してから実行してください。', true);
        return;
      }
      await ctx.deferReply(false);
      await deps.voice.joinChannel(ctx.memberVoiceChannel);
      await ctx.editReply(
        `[接続完了] ボイスチャンネル「${ctx.memberVoiceChannel.name}」に入室しました。OBS録画と連動して録音できます。`,
      );
      return;
    }

    if (ctx.commandName === 'leave') {
      if (!deps.voice.isConnected()) {
        await ctx.reply('[案内] Botは現在どのボイスチャンネルにも接続していません。', true);
        return;
      }

      if (deps.coordinator.isRecordingOrPaused() && !ctx.forceOption) {
        await ctx.reply(
          '[エラー] 現在録音中のため退出できません。先に /rec stop で停止するか、force: true を指定して実行してください。',
          true,
        );
        return;
      }

      await ctx.deferReply(false);
      let stopSummary = '';
      if (deps.coordinator.isRecordingOrPaused() && ctx.forceOption) {
        const result = await deps.coordinator.stopFromDiscord();
        stopSummary = ` 録音データを保存しました（トラック数: ${result.tracks.length}、保存先: ${result.outputDir}）。`;
      }
      await deps.voice.leaveChannel();
      await ctx.editReply(`[退出完了] ボイスチャンネルから退出しました。${stopSummary}`);
      return;
    }

    if (ctx.commandName === 'rec') {
      if (ctx.subcommand === 'start') {
        await ctx.deferReply(false);
        const res = await deps.coordinator.startFromDiscord();
        const modeText = res.standalone
          ? '単独録音モード（OBS未接続）'
          : 'OBS録画と同時開始';
        await ctx.editReply(
          `[録音開始] ${modeText}で個別トラック録音を開始しました。\n出力先: ${res.outputDir}`,
        );
        return;
      }

      if (ctx.subcommand === 'stop') {
        await ctx.deferReply(false);
        const result = await deps.coordinator.stopFromDiscord();
        const trackLines = result.tracks.map(
          (t) => `- ${t.displayName}: ${t.filePath}`,
        );
        const errorNotice =
          result.errors.length > 0
            ? `\n[警告] 一部エラーが発生しました:\n${result.errors.join('\n')}`
            : '';

        await ctx.editReply(
          [
            `[録音完了] 録音を停止し、WAVファイルを保存しました。`,
            `録音時間: ${formatDurationSeconds(result.durationMs)}`,
            `出力フォルダ: ${result.outputDir}`,
            `保存トラック (${result.tracks.length}件):`,
            ...trackLines,
          ].join('\n') + errorNotice,
        );
        return;
      }

      if (ctx.subcommand === 'status') {
        await ctx.deferReply(true);
        const status = await deps.coordinator.getStatus();
        const lines = [
          `[状態] 現在の DiscobsRec ステータス`,
          `- 録音状態: ${translateStateLabel(status.state)}${status.standaloneMode ? ' (単独録音)' : ''}`,
          `- OBS接続: ${status.obsConnected ? '接続済み' : '未接続'}`,
          `- VC接続: ${status.voiceConnected && status.voiceChannel ? `接続済み (${status.voiceChannel.channelName} / 参加者 ${status.memberCount}名)` : '未接続'}`,
          `- アクティブトラック数: ${status.trackCount}`,
          `- 経過時間: ${formatDurationSeconds(status.elapsedMs)}`,
          `- 保存先フォルダ: ${status.outputDir ?? '未定'}`,
        ];
        await ctx.editReply(lines.join('\n'));
        return;
      }
    }

    await ctx.reply('[エラー] 未対応のコマンドです。', true);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(`コマンド /${ctx.commandName} 実行エラー: ${message}`);
    try {
      await ctx.editReply(`[エラー] ${message}`);
    } catch {
      await ctx.reply(`[エラー] ${message}`, true).catch(() => undefined);
    }
  }
}
