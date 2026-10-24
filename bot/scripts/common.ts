import fs from 'fs';
import { NLSQLClient, type NLSQLClientConfig } from 'nlsql';
import type { BotConfig } from '../src/config';

/** Builds and initialises an NLSQLClient exactly like the bot does. */
export async function buildClient(config: BotConfig): Promise<NLSQLClient> {
  const clientConfig: NLSQLClientConfig = {
    db: {
      host: config.DB_HOST,
      port: config.DB_PORT,
      user: config.DB_USER,
      password: config.DB_PASSWORD,
      database: config.DB_NAME,
      ssl: config.DB_SSL
        ? config.DB_SSL_CA
          ? { ca: fs.readFileSync(config.DB_SSL_CA) }
          : true
        : undefined,
    },
    llm: { provider: 'gemini', apiKey: config.GEMINI_API_KEY, model: config.GEMINI_MODEL },
    storage: { type: 'file', path: config.ENRICHMENT_PATH },
  };
  const client = new NLSQLClient(clientConfig);
  await client.initialise({ forceRefresh: false });
  return client;
}
