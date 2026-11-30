import { createInterface } from 'node:readline';
import { PutSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { parseSandboxCredentials } from '../src/netopia-sandbox-config.ts';

const [secretArn] = process.argv.slice(2);
if (!/^arn:aws:secretsmanager:eu-central-1:\d{12}:secret:eps\/staging\/netopia-sandbox-[A-Za-z0-9]{6}$/u.test(secretArn ?? '') ||
  process.env.AWS_PROFILE !== 'vounder-prod' || process.env.AWS_REGION !== 'eu-central-1') throw new Error('The dedicated staging secret is required');

try {
  const input = createInterface({ input: process.stdin, terminal: false });
  let saved = false;
  try {
    for await (const line of input) {
      if (line.length > 1024) throw new Error('Too many bytes');
      const credentials = parseSandboxCredentials(line);
      await new SecretsManagerClient({}).send(new PutSecretValueCommand({ SecretId: secretArn, SecretString: JSON.stringify(credentials) }));
      saved = true;
      console.log('NETOPIA Sandbox credentials saved in Secrets Manager.');
      break;
    }
  } finally { input.close(); }
  if (!saved) throw new Error('Missing Sandbox credentials');
} catch (failure) {
  console.error('NETOPIA Sandbox credentials could not be saved.', failure instanceof Error ? failure.name : 'UnknownError');
  process.exitCode = 1;
}
