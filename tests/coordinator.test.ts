import { EventEmitter } from 'node:events';
import { mkdtemp, rm, stat } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { VoiceBasedChannel, VoiceState } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { TrackUserInfo } from '../src/audio/types.js';
import {
  RecordingCoordinator,
  type CoordinatorConfig,
} from '../src/coordinator/recordingCoordinator.js';
import type { ConnectedChannelInfo, IVoiceRecorder } from '../src/discord/voiceRecorder.js';
import type {
  IObsController,
  ObsRecordStatus,
  ObsStopRecordResult,
} from '../src/obs/obsController.js';

class MockObsController extends EventEmitter implements IObsController {
  public connected = true;
  public recordActive = false;
  public recordPaused = false;
  public recordDir: string;
  public startCalls = 0;
  public stopCalls = 0;
  public autoEmitStop = true;
  public autoEmitStart = true;
  public nextOutputPath?: string;

  constructor(recordDir: string) {
    super();
    this.recordDir = recordDir;
  }

  public async connect(): Promise<void> {
    this.connected = true;
    this.emit('connected');
  }

  public async disconnect(): Promise<void> {
    this.connected = false;
    this.emit('disconnected');
  }

  public isConnected(): boolean {
    return this.connected;
  }

  public async getRecordDirectory(): Promise<string> {
    return this.recordDir;
  }

  public async getRecordStatus(): Promise<ObsRecordStatus> {
    return {
      outputActive: this.recordActive,
      outputPaused: this.recordPaused,
      outputTimecode: '00:00:01.000',
      outputDuration: 1000,
      outputBytes: 1024,
    };
  }

  public async startRecord(): Promise<void> {
    this.startCalls += 1;
    this.recordActive = true;
    if (this.autoEmitStart) {
      queueMicrotask(() => {
        this.emit('recordStarted');
      });
    }
  }

  public async stopRecord(): Promise<ObsStopRecordResult> {
    this.stopCalls += 1;
    this.recordActive = false;
    const outputPath = this.nextOutputPath ?? path.join(this.recordDir, 'obs_video.mkv');
    if (this.autoEmitStop) {
      queueMicrotask(() => {
        this.emit('recordStopped', { outputPath });
      });
    }
    return { outputPath };
  }
}

class MockVoiceRecorder implements IVoiceRecorder {
  public connected = true;
  public receiving = false;
  public members: TrackUserInfo[] = [
    { userId: 'u1', displayName: 'UserA' },
    { userId: 'u2', displayName: 'UserB' },
  ];
  private onPcmCb: ((user: TrackUserInfo, pcm: Buffer) => void) | null = null;
  private onUserJoinedCb: ((user: TrackUserInfo) => void) | null = null;

  public isConnected(): boolean {
    return this.connected;
  }

  public getConnectedChannelInfo(): ConnectedChannelInfo | null {
    if (!this.connected) {
      return null;
    }
    return {
      guildId: 'g1',
      channelId: 'c1',
      channelName: '通話チャンネル',
    };
  }

  public getCurrentMembers(): TrackUserInfo[] {
    return this.connected ? [...this.members] : [];
  }

  public async joinChannel(_channel: VoiceBasedChannel): Promise<void> {
    this.connected = true;
  }

  public async leaveChannel(): Promise<void> {
    this.stopReceiving();
    this.connected = false;
  }

  public startReceiving(
    onPcm: (user: TrackUserInfo, pcm: Buffer) => void,
    onUserJoined: (user: TrackUserInfo) => void,
  ): void {
    this.receiving = true;
    this.onPcmCb = onPcm;
    this.onUserJoinedCb = onUserJoined;
  }

  public stopReceiving(): void {
    this.receiving = false;
    this.onPcmCb = null;
    this.onUserJoinedCb = null;
  }

  public handleVoiceStateUpdate(_oldState: VoiceState, _newState: VoiceState): void {
    // モックでは不要
  }

  public emitAudio(user: TrackUserInfo, pcm: Buffer): void {
    this.onPcmCb?.(user, pcm);
  }

  public simulateLateJoin(user: TrackUserInfo): void {
    this.members.push(user);
    this.onUserJoinedCb?.(user);
  }
}

describe('RecordingCoordinator', () => {
  const tempDirs: string[] = [];

  afterEach(async () => {
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true });
    }
  });

  function makeConfig(overrides: Partial<CoordinatorConfig> = {}): CoordinatorConfig {
    return {
      outputDir: undefined,
      matchObsFilename: true,
      createSessionSubfolder: false,
      writerMode: 'native',
      ffmpegPath: 'ffmpeg',
      allowStandaloneRecording: false,
      ...overrides,
    };
  }

  it('OBS基準の録画開始・一時停止・再開・停止でユーザー別WAVが出力されること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-coord-obs-'));
    tempDirs.push(dir);

    const obs = new MockObsController(dir);
    const voice = new MockVoiceRecorder();
    const coordinator = new RecordingCoordinator(obs, voice, makeConfig());

    obs.emit('recordStarted');
    await new Promise((r) => setTimeout(r, 30));

    expect(coordinator.getState()).toBe('recording');
    expect(voice.receiving).toBe(true);

    // 音声データ入力
    voice.emitAudio({ userId: 'u1', displayName: 'UserA' }, Buffer.alloc(1920, 0x33));

    obs.emit('recordPaused');
    await new Promise((r) => setTimeout(r, 10));
    expect(coordinator.getState()).toBe('paused');

    obs.emit('recordResumed');
    await new Promise((r) => setTimeout(r, 10));
    expect(coordinator.getState()).toBe('recording');

    const obsVideo = path.join(dir, '2026-12-05_Stream.mkv');
    obs.emit('recordStopped', { outputPath: obsVideo });
    await new Promise((r) => setTimeout(r, 50));

    expect(coordinator.getState()).toBe('idle');
    expect(voice.receiving).toBe(false);

    const fileA = path.join(dir, '2026-12-05_Stream_UserA.wav');
    const fileB = path.join(dir, '2026-12-05_Stream_UserB.wav');
    expect((await stat(fileA)).size).toBeGreaterThanOrEqual(44);
    expect((await stat(fileB)).size).toBe((await stat(fileA)).size);

    await coordinator.shutdown();
  });

  it('Discord /rec start と /rec stop でOBSと連携し二重起動を防止すること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-coord-discord-'));
    tempDirs.push(dir);

    const obs = new MockObsController(dir);
    obs.nextOutputPath = path.join(dir, 'DiscordTrigger.mkv');
    const voice = new MockVoiceRecorder();
    const coordinator = new RecordingCoordinator(obs, voice, makeConfig());

    const startRes = await coordinator.startFromDiscord();
    expect(startRes.standalone).toBe(false);
    expect(obs.startCalls).toBe(1);
    expect(coordinator.getState()).toBe('recording');

    // 二重起動拒否
    await expect(coordinator.startFromDiscord()).rejects.toThrow(/すでに録音を実行中/);

    const stopRes = await coordinator.stopFromDiscord();
    expect(obs.stopCalls).toBe(1);
    expect(coordinator.getState()).toBe('idle');
    expect(stopRes.tracks).toHaveLength(2);
    expect(stopRes.tracks.map((t) => path.basename(t.filePath)).sort()).toEqual([
      'DiscordTrigger_UserA.wav',
      'DiscordTrigger_UserB.wav',
    ]);

    await coordinator.shutdown();
  });

  it('OBS未接続時はALLOW_STANDALONE_RECORDING=falseで拒否し、trueなら単独録音すること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-coord-standalone-'));
    tempDirs.push(dir);

    const obs = new MockObsController(dir);
    obs.connected = false;
    const voice = new MockVoiceRecorder();

    const strictCoord = new RecordingCoordinator(
      obs,
      voice,
      makeConfig({ outputDir: dir, allowStandaloneRecording: false }),
    );
    await expect(strictCoord.startFromDiscord()).rejects.toThrow(/OBS WebSocket に接続されていない/);
    await strictCoord.shutdown();

    const standaloneCoord = new RecordingCoordinator(
      obs,
      voice,
      makeConfig({ outputDir: dir, allowStandaloneRecording: true }),
    );
    const startRes = await standaloneCoord.startFromDiscord();
    expect(startRes.standalone).toBe(true);
    expect(standaloneCoord.getState()).toBe('recording');

    const stopRes = await standaloneCoord.stopFromDiscord();
    expect(stopRes.tracks).toHaveLength(2);
    expect(standaloneCoord.getState()).toBe('idle');

    await standaloneCoord.shutdown();
  });

  it('VC未接続時にOBS録画開始イベントを受け取っても録音せず安全にスキップすること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-coord-novc-'));
    tempDirs.push(dir);

    const obs = new MockObsController(dir);
    const voice = new MockVoiceRecorder();
    voice.connected = false;

    const coordinator = new RecordingCoordinator(obs, voice, makeConfig());
    obs.emit('recordStarted');
    await new Promise((r) => setTimeout(r, 20));

    expect(coordinator.getState()).toBe('idle');
    expect(voice.receiving).toBe(false);

    await coordinator.shutdown();
  });

  it('録音中にshutdownを呼んだ場合でも進行中セッションを確定・保存すること', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'discobsrec-coord-shutdown-'));
    tempDirs.push(dir);

    const obs = new MockObsController(dir);
    const voice = new MockVoiceRecorder();
    const coordinator = new RecordingCoordinator(obs, voice, makeConfig({ outputDir: dir }));

    await coordinator.startFromDiscord();
    expect(coordinator.getState()).toBe('recording');

    const result = await coordinator.shutdown();
    expect(result).not.toBeNull();
    expect(result!.tracks).toHaveLength(2);
    expect(coordinator.getState()).toBe('idle');
  });
});
