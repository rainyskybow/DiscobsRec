import { REST, Routes } from 'discord.js';
import { loadConfig } from './config.js';
import { buildCommandDefinitions } from './discord/commands.js';
import { createLogger, setGlobalLogLevel } from './utils/logger.js';

const logger = createLogger('DeployCommands');

async function main(): Promise<void> {
  const config = loadConfig();
  setGlobalLogLevel(config.logLevel);

  const commands = buildCommandDefinitions();
  const rest = new REST({ version: '10' }).setToken(config.discordToken);

  if (config.discordGuildId) {
    logger.info(
      `ギルド (${config.discordGuildId}) にスラッシュコマンドを登録しています (${commands.length}件)...`,
    );
    await rest.put(
      Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId),
      { body: commands },
    );
    logger.info('ギルド用スラッシュコマンドの登録が完了しました。');
  } else {
    logger.info(`グローバルにスラッシュコマンドを登録しています (${commands.length}件)...`);
    await rest.put(Routes.applicationCommands(config.discordClientId), {
      body: commands,
    });
    logger.info('グローバルスラッシュコマンドの登録が完了しました（反映まで数分かかる場合があります）。');
  }
}

main().catch((error) => {
  logger.error('スラッシュコマンドの登録に失敗しました', error);
  process.exitCode = 1;
});
