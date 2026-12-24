// Lambda の Node.js ランタイム同梱 SDK を使用する。入力イベントの値は使わない。
import { createHash } from 'node:crypto';
import { SecretsManagerClient, GetSecretValueCommand } from '@aws-sdk/client-secrets-manager';
import { S3Client, PutObjectCommand } from '@aws-sdk/client-s3';

async function writeImport() {
  const secrets = new SecretsManagerClient();
  const hashes = {};
  for (const role of ['viewer', 'web', 'mcp']) {
    const SecretId = process.env[role.toUpperCase()];
    const { SecretString } = await secrets.send(new GetSecretValueCommand({ SecretId }));
    const password = role === 'viewer' ? JSON.parse(SecretString).password : SecretString;
    if (typeof password !== 'string' || !/^[a-zA-Z0-9]{40}$/.test(password)) {
      throw new Error('Invalid dev site password format');
    }
    const token = Buffer.from(role + ':' + password).toString('base64');
    hashes[role] = createHash('sha256').update(token).digest('hex');
  }
  const data = [{ key: 'basic-v1', value: JSON.stringify(hashes) }];
  await new S3Client().send(
    new PutObjectCommand({
      Bucket: process.env.BUCKET,
      Key: process.env.KEY,
      ContentType: 'application/json',
      Body: JSON.stringify({ data }),
    }),
  );
}

export async function handler() {
  try {
    await writeImport();
  } catch {
    // JSON の構文エラーなどに秘密値の断片が入っても Lambda のログへ渡さない。
    throw new Error('Failed to prepare dev authentication import');
  }
}
