// Set the NEXA admin password hash in backend/.env.
// Usage: npm run set-password -- <password> [email]
import bcrypt from 'bcrypt';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const envPath = path.resolve(__dirname, '..', '.env');

const password = process.argv[2] || '';
const email = (process.argv[3] || '').trim().toLowerCase();

if (password.length < 10) {
  console.error('Password must be at least 10 characters.');
  process.exit(1);
}

const hash = await bcrypt.hash(password, 12);
const env = fs.existsSync(envPath) ? fs.readFileSync(envPath, 'utf8') : '';
const lines = env.split(/\r?\n/).filter((line) => line.length > 0);

function setValue(name: string, value: string): void {
  const index = lines.findIndex((line) => line.startsWith(`${name}=`));
  if (index >= 0) lines[index] = `${name}=${value}`;
  else lines.push(`${name}=${value}`);
}

setValue('AUTH_ADMIN_PASSWORD_HASH', hash);
if (email) setValue('AUTH_ADMIN_EMAIL', email);

if (!lines.some((line) => line.startsWith('JWT_SECRET=') && line.slice('JWT_SECRET='.length).trim())) {
  setValue('JWT_SECRET', randomBytes(64).toString('hex'));
}
if (!lines.some((line) => line.startsWith('JWT_EXPIRES_IN='))) {
  setValue('JWT_EXPIRES_IN', '12h');
}
if (!lines.some((line) => line.startsWith('AUTH_ADMIN_EMAIL='))) {
  setValue('AUTH_ADMIN_EMAIL', 'admin@nexa.local');
}

fs.writeFileSync(envPath, `${lines.join('\n')}\n`, 'utf8');
console.log(`Admin password hash updated in ${envPath}`);
