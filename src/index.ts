import 'dotenv/config';

import { Anthropic } from '@anthropic-ai/sdk';
import { DeepgramClient } from '@deepgram/sdk';
import {
  AudioPlayerStatus,
  EndBehaviorType,
  StreamType,
  VoiceConnectionStatus,
  createAudioPlayer,
  createAudioResource,
  entersState,
  joinVoiceChannel,
  type AudioPlayerState,
  type VoiceConnection,
  type AudioReceiveStream,
} from '@discordjs/voice';
import {
  Client,
  GatewayIntentBits,
  Partials,
  type Message,
  type VoiceBasedChannel,
  type VoiceState,
} from 'discord.js';
import { EdgeTTS } from 'edge-tts-universal';
import prism from 'prism-media';
import { spawn } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';

type DeepgramSocket = Awaited<ReturnType<typeof deepgram.listen.v1.connect>>;

type SpeakerSession = {
  userId: string;
  displayName: string;
  opusStream: AudioReceiveStream;
  deepgram: DeepgramSocket;
  transcriptBuffer: string[];
  transcriptTimer: ReturnType<typeof setTimeout> | null;
};

type GuildSession = {
  guildId: string;
  version: number;
  textChannelId: string | null;
  voiceChannelId: string | null;
  connection: VoiceConnection | null;
  player: ReturnType<typeof createAudioPlayer> | null;
  members: Map<string, string>;
  history: Array<{ role: 'user' | 'assistant'; name?: string; content: string }>;
  activeSpeakers: Map<string, SpeakerSession>;
  speakingUsers: Set<string>;
  responseChain: Promise<void>;
  playbackChain: Promise<void>;
  ttsDir: string | null;
  idleTimer: ReturnType<typeof setTimeout> | null;
  lastActivityAt: number;
  isSpeaking: boolean;
};

const env = {
  discordToken: process.env.DISCORD_TOKEN ?? '',
  deepgramKey: process.env.DEEPGRAM_API_KEY ?? '',
  anthropicKey: process.env.ANTHROPIC_API_KEY ?? '',
  prefix: process.env.DISCORD_PREFIX ?? '!',
  model: process.env.CLAUDE_MODEL ?? 'claude-sonnet-4-6',
  claudeMaxTokens: Number.parseInt(process.env.CLAUDE_MAX_TOKENS ?? '300', 10),
  deepgramModel: process.env.DEEPGRAM_MODEL ?? 'nova-3',
  deepgramLanguage: process.env.DEEPGRAM_LANGUAGE ?? 'ru',
  edgeVoice: process.env.EDGE_TTS_VOICE ?? 'ru-RU-DmitryNeural',
  edgeRate: process.env.EDGE_TTS_RATE ?? '',
  edgeVolume: process.env.EDGE_TTS_VOLUME ?? '',
  edgePitch: process.env.EDGE_TTS_PITCH ?? '',
  ffmpegPath: process.env.FFMPEG_PATH ?? 'ffmpeg',
};

if (!env.discordToken || !env.deepgramKey || !env.anthropicKey) {
  console.error(
    'Missing env vars. Set DISCORD_TOKEN, DEEPGRAM_API_KEY, and ANTHROPIC_API_KEY.',
  );
  process.exit(1);
}

const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildVoiceStates,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  partials: [Partials.Channel],
});

const anthropic = new Anthropic({ apiKey: env.anthropicKey });
const deepgram = new DeepgramClient({ apiKey: env.deepgramKey });

const sessions = new Map<string, GuildSession>();

client.once('ready', () => {
  console.log(`Logged in as ${client.user?.tag ?? 'unknown'}`);
});

client.on('messageCreate', async (message) => {
  try {
    if (!message.guild || message.author.bot) return;
    if (!message.content.startsWith(env.prefix)) return;

    const [command, ...rest] = message.content
      .slice(env.prefix.length)
      .trim()
      .split(/\s+/);
    const session = getOrCreateSession(message.guild.id);
    session.textChannelId = message.channel.id;

    if (command === 'join') {
      await joinFromMessage(message, session);
      return;
    }

    if (command === 'leave') {
      await leaveGuild(message.guild.id);
      await message.reply('Отключился от voice.');
      return;
    }

    if (command === 'say') {
      const text = rest.join(' ').trim();
      if (!text) {
        await message.reply('Использование: `!say <текст>`');
        return;
      }

      await speakInGuild(message.guild.id, text);
      return;
    }

    if (command === 'status') {
      await message.reply(getStatus(session));
    }
  } catch (error) {
    console.error('[command]', error);
    if (message.channel.isSendable()) {
      await message.reply('Ошибка выполнения команды.');
    }
  }
});

client.on('voiceStateUpdate', (oldState: VoiceState, newState: VoiceState) => {
  const session = sessions.get(newState.guild.id);
  if (!session || !session.voiceChannelId) return;

  if (newState.channelId === session.voiceChannelId && newState.member) {
    if (newState.member.user.bot) return;
    session.members.set(newState.id, newState.member.displayName);
  }

  if (oldState.channelId === session.voiceChannelId && newState.channelId !== session.voiceChannelId) {
    session.members.delete(newState.id);
  }

  const voiceChannel = newState.guild.channels.cache.get(session.voiceChannelId);
  if (!voiceChannel?.isVoiceBased()) return;

  const humans = voiceChannel.members.filter((member) => !member.user.bot).size;
  if (humans === 0) {
    console.log(`[voice:${newState.guild.id}] все вышли — покидаю канал`);
    void leaveGuild(newState.guild.id);
  }
});

process.on('SIGINT', () => {
  void shutdown();
});

process.on('SIGTERM', () => {
  void shutdown();
});

async function shutdown() {
  for (const guildId of sessions.keys()) {
    await leaveGuild(guildId);
  }

  client.destroy();
  process.exit(0);
}

async function joinFromMessage(message: Message, session: GuildSession) {
  const voiceChannel = message.member?.voice.channel;

  if (!voiceChannel) {
    await message.reply('Сначала зайди в voice-канал.');
    return;
  }

  await joinGuildVoice(session, voiceChannel, message.guild!.id);
  await message.reply(`Подключился к **${voiceChannel.name}**.`);
}

async function joinGuildVoice(
  session: GuildSession,
  channel: VoiceBasedChannel,
  guildId: string,
) {
  if (session.connection) {
    await leaveGuild(guildId);
  }

  session.version += 1;
  session.voiceChannelId = channel.id;
  const connection = joinVoiceChannel({
    channelId: channel.id,
    guildId,
    adapterCreator: channel.guild.voiceAdapterCreator,
    selfDeaf: false,
    selfMute: false,
  });
  session.connection = connection;
  session.player = createAudioPlayer();
  connection.subscribe(session.player);
  session.members.clear();
  session.activeSpeakers.clear();
  session.speakingUsers.clear();
  session.history = [];
  session.isSpeaking = false;
  session.playbackChain = Promise.resolve();
  resetIdleTimer(session.guildId);

  for (const [, member] of channel.members) {
    if (member.user.bot) continue;
    session.members.set(member.id, member.displayName);
  }

  connection.on('error', (error) => {
    console.error(`[voice:${guildId}] connection error`, error);
  });

  session.player.on('error', (error) => {
    console.error(`[player:${guildId}] error`, error);
  });

  connection.receiver.speaking.on('start', (userId: string) => {
    void handleSpeakerStart(session, userId);
  });

  connection.on(VoiceConnectionStatus.Disconnected, async () => {
    try {
      await Promise.race([
        entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
        entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
      ]);
    } catch {
      if (session.connection === connection) {
        await leaveGuild(guildId);
      } else {
        connection.destroy();
      }
    }
  });

  try {
    await entersState(connection, VoiceConnectionStatus.Ready, 20_000);
  } catch (error) {
    if (session.connection === connection) {
      await leaveGuild(guildId);
    } else {
      connection.destroy();
    }
    throw error;
  }
}

async function handleSpeakerStart(session: GuildSession, userId: string) {
  if (!session.connection || userId === client.user?.id) return;
  if (session.isSpeaking) return;
  if (session.speakingUsers.has(userId) || session.activeSpeakers.has(userId)) return;

  const version = session.version;
  session.speakingUsers.add(userId);

  const displayName = await resolveDisplayName(session, userId);
  console.log(`[voice:${session.guildId}] speaking start: ${userId} (${displayName})`);

  if (session.version !== version || !session.connection) {
    session.speakingUsers.delete(userId);
    return;
  }

  try {
    const opusStream = session.connection.receiver.subscribe(userId, {
      end: {
        behavior: EndBehaviorType.AfterSilence,
        duration: 1_200,
      },
    });

    const decoder = new prism.opus.Decoder({
      rate: 48_000,
      channels: 2,
      frameSize: 960,
    });

    const deepgramSocket = await createDeepgramConnection(
      session.guildId,
      userId,
      displayName,
    );

    if (session.version !== version || !session.connection) {
      try {
        deepgramSocket.close();
      } catch {
        // ignore
      }
      session.speakingUsers.delete(userId);
      return;
    }

    const speakerSession: SpeakerSession = {
      userId,
      displayName,
      opusStream,
      deepgram: deepgramSocket,
      transcriptBuffer: [],
      transcriptTimer: null,
    };
    session.activeSpeakers.set(userId, speakerSession);

    opusStream.pipe(decoder);

    decoder.on('data', (chunk: Buffer) => {
      if (deepgramSocket.readyState !== 1) return;
      deepgramSocket.sendMedia(chunk);
    });

    decoder.on('error', (error) => {
      console.error(`[voice:${session.guildId}] opus decoder error`, error);
      void endSpeakerSession(session, speakerSession);
    });

    opusStream.on('end', () => {
      void endSpeakerSession(session, speakerSession);
    });

    opusStream.on('error', (error) => {
      console.error(`[voice:${session.guildId}] opus stream error`, error);
      void endSpeakerSession(session, speakerSession);
    });
  } catch (error) {
    session.speakingUsers.delete(userId);
    console.error(`[voice:${session.guildId}] failed to start speaker session`, error);
  }
}

async function endSpeakerSession(session: GuildSession, speaker: SpeakerSession) {
  const version = session.version;
  const userId = speaker.userId;
  session.speakingUsers.delete(userId);
  if (session.activeSpeakers.get(userId) !== speaker) {
    if (speaker.transcriptTimer) {
      clearTimeout(speaker.transcriptTimer);
      speaker.transcriptTimer = null;
    }

    try {
      speaker.deepgram.close();
    } catch {
      // ignore
    }

    try {
      speaker.opusStream.destroy();
    } catch {
      // ignore
    }
    return;
  }

  try {
    if (speaker.transcriptTimer) {
      clearTimeout(speaker.transcriptTimer);
      speaker.transcriptTimer = null;
    }

    speaker.deepgram.sendFinalize?.({ type: 'Finalize' });
    await new Promise((resolve) => setTimeout(resolve, 500));

    if (
      session.version === version &&
      session.activeSpeakers.get(userId) === speaker &&
      speaker.transcriptBuffer.length > 0
    ) {
      const transcript = speaker.transcriptBuffer.join(' ').trim();
      speaker.transcriptBuffer = [];
      if (transcript) {
        void appendUserLine(session.guildId, userId, speaker.displayName, transcript);
      }
    }

    speaker.deepgram.sendCloseStream?.({ type: 'CloseStream' });
    await new Promise((resolve) => setTimeout(resolve, 500));
    speaker.deepgram.close();
  } catch {
    // ignore
  } finally {
    if (session.activeSpeakers.get(userId) === speaker) {
      session.activeSpeakers.delete(userId);
    }

    try {
      speaker.opusStream.destroy();
    } catch {
      // ignore
    }
  }
}

async function createDeepgramConnection(
  guildId: string,
  userId: string,
  displayName: string,
) {
  const connection = await deepgram.listen.v1.connect({
    Authorization: `Token ${env.deepgramKey}`,
    model: env.deepgramModel,
    language: env.deepgramLanguage,
    punctuate: 'true',
    interim_results: 'true',
    smart_format: 'true',
    utterance_end_ms: '1000',
    encoding: 'linear16',
    sample_rate: 48_000,
    channels: 2,
    vad_events: 'true',
  });

  connection.on('open', () => {
    console.log(`[deepgram:${guildId}] open for ${userId} (${displayName})`);
  });

  connection.on('error', (error) => {
    console.error(`[deepgram:${guildId}] error for ${userId}`, error);
  });

  connection.on('message', (message: unknown) => {
    const data = message as {
      type?: string;
      is_final?: boolean;
      transcript?: string;
      channel?: { alternatives?: Array<{ transcript?: string }> };
    };

    if (data.type === 'Results' && data.is_final) {
      const transcript = data.channel?.alternatives?.[0]?.transcript?.trim();
      if (!transcript) return;

      const session = sessions.get(guildId);
      if (session?.isSpeaking) return;

      const speaker = session?.activeSpeakers.get(userId);
      if (!speaker || speaker.deepgram !== connection) return;

      speaker.transcriptBuffer.push(transcript);
      return;
    }

    if (data.type === 'UtteranceEnd') {
      const session = sessions.get(guildId);
      const speaker = session?.activeSpeakers.get(userId);
      if (!session || !speaker) return;
      if (speaker.deepgram !== connection) return;
      if (session.isSpeaking) {
        speaker.transcriptBuffer = [];
        return;
      }

      scheduleTranscriptFlush(session, speaker);
    }
  });

  connection.connect();
  try {
    await connection.waitForOpen();
    return connection;
  } catch (error) {
    connection.close();
    throw error;
  }
}

async function appendUserLine(
  guildId: string,
  _userId: string,
  displayName: string,
  text: string,
) {
  const session = sessions.get(guildId);
  if (!session) return;
  if (session.isSpeaking) return;

  const version = session.version;

  session.history.push({ role: 'user', name: displayName, content: text });
  resetIdleTimer(guildId);
  session.history = session.history.slice(-20);

  session.responseChain = session.responseChain
    .catch(() => undefined)
    .then(async () => {
      if (session.version !== version) return;
      try {
        if (session.version !== version) return;
        const response = await askClaude(session.history);
        if (session.version !== version) return;
        if (!response) return;

        session.history.push({ role: 'assistant', content: response });
        session.history = session.history.slice(-20);
        await speakInGuild(guildId, response);
      } catch (error) {
        console.error(`[claude:${guildId}]`, error);
      }
    });

  await session.responseChain;
}

function scheduleTranscriptFlush(session: GuildSession, speaker: SpeakerSession) {
  const version = session.version;

  if (speaker.transcriptTimer) {
    clearTimeout(speaker.transcriptTimer);
  }

  speaker.transcriptTimer = setTimeout(() => {
    speaker.transcriptTimer = null;

    if (session.version !== version) return;
    if (session.activeSpeakers.get(speaker.userId) !== speaker) return;
    if (session.isSpeaking) {
      speaker.transcriptBuffer = [];
      return;
    }

    const transcript = speaker.transcriptBuffer.join(' ').trim();
    speaker.transcriptBuffer = [];
    if (!transcript) return;

    console.log(`[dg:${session.guildId}] ${speaker.displayName}: ${transcript}`);
    void appendUserLine(session.guildId, speaker.userId, speaker.displayName, transcript);
  }, 850);
}

async function askClaude(history: GuildSession['history']) {
  const messages = history.map((entry) => {
    if (entry.role === 'assistant') {
      return {
        role: 'assistant' as const,
        content: entry.content,
      };
    }

    return {
      role: 'user' as const,
      content: `[${entry.name ?? 'Unknown'}]: ${entry.content}`,
    };
  });

  const response = await anthropic.messages.create({
    model: env.model,
    max_tokens: Number.isFinite(env.claudeMaxTokens) && env.claudeMaxTokens > 0 ? env.claudeMaxTokens : 300,
    system: [
      'Ты дружелюбный Discord voice bot в групповом голосовом чате.',
      'Отвечай коротко, живо и по-русски, если собеседники говорят по-русски.',
      'Используй имена из истории, чтобы понимать, кто что сказал.',
      'Если вопрос требует уточнения, задай один короткий уточняющий вопрос.',
      'Не упоминай внутренние технические детали.',
    ].join(' '),
    messages,
  });

  const text = response.content
    .map((part) => ('text' in part ? part.text : ''))
    .join('')
    .trim();

  return text || null;
}

async function speakInGuild(guildId: string, text: string) {
  const session = sessions.get(guildId);
  if (!session?.connection || !session.player) return;

  const version = session.version;

  session.playbackChain = (session.playbackChain ?? Promise.resolve())
    .catch(() => undefined)
    .then(async () => {
      if (session.version !== version) return;
      const ttsDir = await ensureTtsDir(session);
      if (session.version !== version) return;
      const webmPath = await generateTtsWebm(ttsDir, text);
      if (session.version !== version) {
        await rm(webmPath, { force: true }).catch(() => undefined);
        return;
      }

      session.isSpeaking = true;
      try {
        if (session.version !== version) {
          return;
        }
        const stream = await import('node:fs').then((fs) => fs.createReadStream(webmPath));
        const resource = createAudioResource(stream, {
          inputType: StreamType.WebmOpus,
          inlineVolume: false,
        });

        const player = session.player;
        if (session.version !== version || !player) {
          await rm(webmPath, { force: true }).catch(() => undefined);
          return;
        }

        player.play(resource);
        await waitForPlayerIdle(player);
      } finally {
        if (session.version === version) {
          session.isSpeaking = false;
        }
        await rm(webmPath, { force: true }).catch(() => undefined);
      }
    });

  await session.playbackChain;
}

async function waitForPlayerIdle(player: ReturnType<typeof createAudioPlayer>) {
  if ((player.state as { status: AudioPlayerStatus }).status === AudioPlayerStatus.Idle) return;

  await new Promise<void>((resolve, reject) => {
    const onStateChange = (_oldState: AudioPlayerState, newState: AudioPlayerState) => {
      if (newState.status === AudioPlayerStatus.Idle) {
        cleanup();
        resolve();
      }
    };

    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };

    const cleanup = () => {
      player.off('stateChange', onStateChange);
      player.off('error', onError);
    };

    player.on('stateChange', onStateChange);
    player.on('error', onError);
  });
}

async function generateTtsWebm(dir: string, text: string) {
  const safeText = text.replace(/\s+/g, ' ').trim().slice(0, 800);
  const jobId = `${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const mp3Path = path.join(dir, `${jobId}.mp3`);
  const webmPath = path.join(dir, `${jobId}.webm`);

  const result = await new EdgeTTS(safeText, env.edgeVoice, {
    rate: env.edgeRate || undefined,
    volume: env.edgeVolume || undefined,
    pitch: env.edgePitch || undefined,
  }).synthesize();
  const mp3Buffer = Buffer.from(await result.audio.arrayBuffer());

  try {
    await writeFile(mp3Path, mp3Buffer);
    await convertMp3ToWebm(mp3Path, webmPath);
    return webmPath;
  } finally {
    await rm(mp3Path, { force: true }).catch(() => undefined);
  }
}

async function convertMp3ToWebm(inputPath: string, outputPath: string) {
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      env.ffmpegPath,
      [
        '-y',
        '-i',
        inputPath,
        '-vn',
        '-c:a',
        'libopus',
        '-b:a',
        '48k',
        '-application',
        'voip',
        outputPath,
      ],
      {
        stdio: ['ignore', 'ignore', 'pipe'],
      },
    );

    let stderr = '';
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`ffmpeg exited with code ${code ?? 'unknown'}: ${stderr}`));
    });
  });
}

async function ensureTtsDir(session: GuildSession) {
  if (session.ttsDir) return session.ttsDir;

  const dir = await mkdtemp(path.join(tmpdir(), `zalibot-${session.guildId}-`));
  session.ttsDir = dir;
  return dir;
}

async function resolveDisplayName(session: GuildSession, userId: string) {
  const cached = session.members.get(userId);
  if (cached) return cached;

  const guild = client.guilds.cache.get(session.guildId);
  if (!guild) return userId;

  const member = await guild.members.fetch(userId).catch(() => null);
  const displayName = member?.displayName ?? userId;
  session.members.set(userId, displayName);
  return displayName;
}

async function leaveGuild(guildId: string) {
  const session = sessions.get(guildId);
  if (!session) return;

  const playbackChain = session.playbackChain;
  session.version += 1;
  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
    session.idleTimer = null;
  }

  for (const speaker of session.activeSpeakers.values()) {
    if (speaker.transcriptTimer) {
      clearTimeout(speaker.transcriptTimer);
      speaker.transcriptTimer = null;
    }

    try {
      speaker.deepgram.close();
    } catch {
      // ignore
    }
    try {
      speaker.opusStream.destroy();
    } catch {
      // ignore
    }
  }

  session.activeSpeakers.clear();
  session.speakingUsers.clear();
  session.history = [];
  session.responseChain = Promise.resolve();
  session.playbackChain = Promise.resolve();
  session.isSpeaking = false;
  session.members.clear();

  session.player?.stop(true);
  session.connection?.destroy();
  session.connection = null;
  session.player = null;
  session.voiceChannelId = null;

  await playbackChain.catch(() => undefined);
  session.playbackChain = Promise.resolve();

  if (session.ttsDir) {
    await cleanupDir(session.ttsDir);
    session.ttsDir = null;
  }
}

async function cleanupDir(dir: string) {
  await rm(dir, { recursive: true, force: true });
}

function getOrCreateSession(guildId: string): GuildSession {
  const existing = sessions.get(guildId);
  if (existing) return existing;

  const created: GuildSession = {
    guildId,
    version: 0,
    textChannelId: null,
    voiceChannelId: null,
    connection: null,
    player: null,
    members: new Map(),
    history: [],
    activeSpeakers: new Map(),
    speakingUsers: new Set(),
    responseChain: Promise.resolve(),
    playbackChain: Promise.resolve(),
    ttsDir: null,
    idleTimer: null,
    lastActivityAt: Date.now(),
    isSpeaking: false,
  };

  sessions.set(guildId, created);
  return created;
}

function getStatus(session: GuildSession) {
  const voice = session.voiceChannelId ?? 'not connected';
  const count = session.members.size;
  return `Voice: ${voice} | Members cached: ${count} | Speaking: ${session.isSpeaking ? 'yes' : 'no'}`;
}

function resetIdleTimer(guildId: string) {
  const session = sessions.get(guildId);
  if (!session) return;

  session.lastActivityAt = Date.now();

  if (session.idleTimer) {
    clearTimeout(session.idleTimer);
  }

  session.idleTimer = setTimeout(async () => {
    const elapsed = Date.now() - session.lastActivityAt;
    if (elapsed < 10 * 60 * 1000) return;

    console.log(`[idle:${guildId}] 10 минут тишины — выхожу`);
    await leaveGuild(guildId);
  }, 10 * 60 * 1000);
}

client.login(env.discordToken);
