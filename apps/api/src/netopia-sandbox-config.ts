import { GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { GetParameterCommand, SSMClient } from '@aws-sdk/client-ssm';

export function parseSandboxCredentials(input: string) {
  const { apiKey, posSignature } = JSON.parse(input) as Record<string, unknown>;
  if (typeof apiKey !== 'string' || !/^[A-Za-z0-9_-]{24,256}$/u.test(apiKey) ||
      typeof posSignature !== 'string' || !/^[A-Z0-9]{4}(?:-[A-Z0-9]{4}){4}$/u.test(posSignature)) {
    throw new Error('Invalid NETOPIA Sandbox merchant settings');
  }
  return { apiKey, posSignature };
}

export async function readSandboxConfig(secretArn: string, signingKeyParameter: string) {
  const [secret, key] = await Promise.all([
    new SecretsManagerClient({}).send(new GetSecretValueCommand({ SecretId: secretArn })),
    new SSMClient({}).send(new GetParameterCommand({ Name: signingKeyParameter, WithDecryption: true })),
  ]);
  const publicKeyPem = key.Parameter?.Value?.trim().replaceAll('\\n', '\n');
  if (!secret.SecretString || !publicKeyPem) throw new Error('NETOPIA Sandbox settings are incomplete');
  return { ...parseSandboxCredentials(secret.SecretString), publicKeyPem };
}
