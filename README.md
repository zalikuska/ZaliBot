# ZaliBot Discord Voice Bot

Discord voice bot с таким пайплайном:

- Discord voice receive
- Deepgram STT
- Claude response generation
- Edge TTS playback in voice

## Что умеет

- `!join` подключает бота к вашему voice-каналу
- `!leave` отключает бота
- Слышит участников, отправляет речь в Deepgram
- Буферизует реплики до `UtteranceEnd` и ждёт короткую паузу, чтобы отвечать на завершенную мысль, а не на каждый кусок
- Маппит `userId -> displayName`
- Копит историю диалога по участникам
- Отвечает через Claude и озвучивает ответ в войсе

## Установка

```bash
npm install
cp .env.example .env
```

Если `ffmpeg` не установлен, поставь его отдельно, например на macOS:

```bash
brew install ffmpeg
```

Заполни:

- `DISCORD_TOKEN`
- `DEEPGRAM_API_KEY`
- `DEEPGRAM_LANGUAGE` если нужен язык транскрипции, по умолчанию `ru`
- `ANTHROPIC_API_KEY`
- `CLAUDE_MODEL` если хочешь другой Claude-модель, по умолчанию `claude-sonnet-4-6`
- `CLAUDE_MAX_TOKENS` если нужен другой лимит ответа, по умолчанию `300`
- `EDGE_TTS_VOICE` если хочешь другой TTS-голос
- `EDGE_TTS_RATE`, `EDGE_TTS_VOLUME`, `EDGE_TTS_PITCH` для настройки скорости, громкости и pitch
- `FFMPEG_PATH` если `ffmpeg` не лежит в PATH

## Запуск

```bash
npm run dev
```

Чтобы собрать чистый архив без `node_modules`, `__MACOSX` и `.tools`, используй именно этот скрипт, а не обычную упаковку Finder/архиватора:

```bash
npm run package:clean
```

## Важные замечания

- Для голосового захвата `selfDeaf` должен быть `false`.
- Для префиксных команд нужен `Message Content Intent`.
- Для нормальной работы с участниками желательно включить `Server Members Intent`.
- TTS генерируется через `edge-tts-universal`, не требует отдельного API-ключа, а затем конвертируется в WebM Opus через `ffmpeg`.
- Для `@discordjs/voice` нужен Node.js 22.12.0 или новее.
- Папка `.tools` больше не нужна в архиве и теперь игнорируется Git.

## Команды

- `!join`
- `!leave`
- `!say <текст>` - принудительно озвучить текст
- `!status` - показать текущий статус сессии
