import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { Pool } from 'pg';

const secrets = new SecretsManagerClient({});
let pool: Pool | undefined;

type DatabaseSecret = {
  host: string;
  password: string;
  port: number;
  username: string;
};

export async function getDatabasePool(): Promise<Pool> {
  if (pool) {
    return pool;
  }

  const secretArn = requiredEnv('DATABASE_SECRET_ARN');
  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );
  if (!response.SecretString) {
    throw new Error('Database secret has no SecretString');
  }

  const secret = JSON.parse(response.SecretString) as Partial<DatabaseSecret>;
  if (!secret.host || !secret.username || !secret.password || !secret.port) {
    throw new Error('Database secret is incomplete');
  }

  pool = new Pool({
    host: secret.host,
    port: Number(secret.port),
    user: secret.username,
    password: secret.password,
    database: requiredEnv('DATABASE_NAME'),
    max: 2,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
    ssl: { rejectUnauthorized: true },
  });

  return pool;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}
