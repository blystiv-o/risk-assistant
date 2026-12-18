import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';

const secrets = new SecretsManagerClient({});
let cachedKey: string | undefined;

export async function getOpenAiKey(): Promise<string> {
  if (cachedKey) {
    return cachedKey;
  }
  const secretArn = requiredEnv('OPENAI_SECRET_ARN');
  const response = await secrets.send(
    new GetSecretValueCommand({ SecretId: secretArn }),
  );
  if (!response.SecretString) {
    throw new Error('OPENAI_SECRET_EMPTY');
  }
  cachedKey = response.SecretString;
  return cachedKey;
}

function requiredEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`Missing ${name} environment variable`);
  }
  return value;
}
