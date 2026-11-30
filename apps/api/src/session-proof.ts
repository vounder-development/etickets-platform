import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

export const opaque = /^[A-Za-z0-9_-]{43}$/u;
export const randomProof = () => randomBytes(32).toString('base64url');
export const hash = (value: string) => createHash('sha256').update(value).digest('base64url');

export function cookie(name: string, value: string, maxAge: number) {
  return `${name}=${value}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`;
}

export function cookieProof(cookies: string, name: string): string | undefined {
  const matches = cookies.split(';').map(pair => pair.trim()).filter(pair => pair.startsWith(`${name}=`));
  const proof = matches.length === 1 ? matches[0].slice(name.length + 1) : '';
  return opaque.test(proof) ? proof : undefined;
}

export function sameProof(given: unknown, expected: string): boolean {
  return typeof given === 'string' && opaque.test(given) &&
    timingSafeEqual(Buffer.from(given), Buffer.from(expected));
}
