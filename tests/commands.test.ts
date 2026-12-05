import type { VoiceBasedChannel } from 'discord.js';
import { describe, expect, it, vi } from 'vitest';
import {
  buildCommandDefinitions,
  executeCommand,
  type CommandDependencies,
  type CommandExecutionContext,
} from '../src/discord/commands.js';

function createMockContext(overrides: Partial<CommandExecutionContext> = {}) {
  const replies: Array<{ type: 'reply' | 'edit' | 'defer'; content?: string; ephemeral?: boolean }> = [];

  const ctx: CommandExecutionContext = {
    commandName: 'rec',
    guildId: 'guild-1',
    userId: 'user-1',
    memberVoiceChannel: { id: 'vc-1', name: '雑談VC' } as unknown as VoiceBasedChannel,
    subcommand: 'status',
    forceOption: false,
    deferReply: async (ephemeral = false) => {
      replies.push({ type: 'defer', ephemeral });
    },
    editReply: async (content: string) => {
      replies.push({ type: 'edit', content });
    },
    reply: async (content: string, ephemeral = false) => {
      replies.push({ type: 'reply', content, ephemeral });
    },
    ...overrides,
  };

  return { ctx, replies };
}

function createMockDeps(overrides: Partial<CommandDependencies> = {}): CommandDependencies {
  return {
    coordinator: {
      isRecordingOrPaused: vi.fn().mockReturnValue(false),
      startFromDiscord: vi.fn().mockResolvedValue({
        standalone: false,
        outputDir: 'C:/Videos',
      }),
      stopFromDiscord: vi.fn().mockResolvedValue({
        startedAt: new Date(),
        endedAt: new Date(),
        durationMs: 12000,
        totalSamples: 576000,
        outputDir: 'C:/Videos',
        tracks: [
          {
            userId: 'u1',
            displayName: 'UserA',
            filePath: 'C:/Videos/rec_UserA.wav',
            writtenSamples: 576000,
            bytesWritten: 2304000,
          },
        ],
        errors: [],
      }),
      getStatus: vi.fn().mockResolvedValue({
        state: 'idle',
        obsConnected: true,
        voiceConnected: true,
        voiceChannel: { guildId: 'guild-1', channelId: 'vc-1', channelName: '雑談VC' },
        memberCount: 2,
        trackCount: 0,
        elapsedMs: 0,
        standaloneMode: false,
        outputDir: 'C:/Videos',
      }),
    },
    voice: {
      isConnected: vi.fn().mockReturnValue(true),
      joinChannel: vi.fn().mockResolvedValue(undefined),
      leaveChannel: vi.fn().mockResolvedValue(undefined),
    },
    allowedUserIds: [],
    ...overrides,
  };
}

describe('Discord スラッシュコマンド', () => {
  it('join, leave, rec の3コマンド定義を生成すること', () => {
    const defs = buildCommandDefinitions();
    expect(defs.map((d) => d.name)).toEqual(['join', 'leave', 'rec']);
  });

  it('DM（guildIdなし）での実行を拒否すること', async () => {
    const { ctx, replies } = createMockContext({ guildId: null });
    const deps = createMockDeps();

    await executeCommand(ctx, deps);
    expect(replies[0]?.content).toContain('[エラー]');
    expect(replies[0]?.ephemeral).toBe(true);
  });

  it('ALLOWED_USER_IDS 外のユーザー実行を権限エラーで拒否すること', async () => {
    const { ctx, replies } = createMockContext({ userId: 'unauthorized-user' });
    const deps = createMockDeps({ allowedUserIds: ['allowed-1', 'allowed-2'] });

    await executeCommand(ctx, deps);
    expect(replies[0]?.content).toContain('[権限エラー]');
    expect(replies[0]?.ephemeral).toBe(true);
  });

  it('/join がVC未参加ユーザーを拒否し、参加ユーザーならVC入室すること', async () => {
    const deps = createMockDeps();

    const noVc = createMockContext({ commandName: 'join', memberVoiceChannel: null });
    await executeCommand(noVc.ctx, deps);
    expect(noVc.replies[0]?.content).toContain('[エラー]');
    expect(deps.voice.joinChannel).not.toHaveBeenCalled();

    const withVc = createMockContext({ commandName: 'join' });
    await executeCommand(withVc.ctx, deps);
    expect(deps.voice.joinChannel).toHaveBeenCalledTimes(1);
    expect(withVc.replies.at(-1)?.content).toContain('[接続完了]');
  });

  it('/leave が録音中に force=false なら拒否し、force=true なら停止保存して退出すること', async () => {
    const deps = createMockDeps();
    (deps.coordinator.isRecordingOrPaused as ReturnType<typeof vi.fn>).mockReturnValue(true);

    const blocked = createMockContext({ commandName: 'leave', forceOption: false });
    await executeCommand(blocked.ctx, deps);
    expect(blocked.replies[0]?.content).toContain('[エラー]');
    expect(deps.voice.leaveChannel).not.toHaveBeenCalled();

    const forced = createMockContext({ commandName: 'leave', forceOption: true });
    await executeCommand(forced.ctx, deps);
    expect(deps.coordinator.stopFromDiscord).toHaveBeenCalledTimes(1);
    expect(deps.voice.leaveChannel).toHaveBeenCalledTimes(1);
    expect(forced.replies.at(-1)?.content).toContain('[退出完了]');
  });

  it('/rec start, /rec stop, /rec status が正常に応答すること', async () => {
    const deps = createMockDeps();

    const startCtx = createMockContext({ commandName: 'rec', subcommand: 'start' });
    await executeCommand(startCtx.ctx, deps);
    expect(deps.coordinator.startFromDiscord).toHaveBeenCalledTimes(1);
    expect(startCtx.replies.at(-1)?.content).toContain('[録音開始]');

    const stopCtx = createMockContext({ commandName: 'rec', subcommand: 'stop' });
    await executeCommand(stopCtx.ctx, deps);
    expect(deps.coordinator.stopFromDiscord).toHaveBeenCalledTimes(1);
    expect(stopCtx.replies.at(-1)?.content).toContain('[録音完了]');
    expect(stopCtx.replies.at(-1)?.content).toContain('rec_UserA.wav');

    const statusCtx = createMockContext({ commandName: 'rec', subcommand: 'status' });
    await executeCommand(statusCtx.ctx, deps);
    expect(deps.coordinator.getStatus).toHaveBeenCalledTimes(1);
    expect(statusCtx.replies.at(-1)?.content).toContain('[状態]');
    expect(statusCtx.replies.at(-1)?.content).toContain('待機中');
  });
});
