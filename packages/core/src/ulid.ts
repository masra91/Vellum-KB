import { randomBytes } from 'node:crypto';

const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
let previous = -1n;

/** Increment the entire 128-bit value on clock rollback or same-millisecond calls. */
export function newUlid(): string {
  const time = BigInt(Date.now()) << 80n;
  previous = time > previous ? time | BigInt('0x' + randomBytes(10).toString('hex')) : previous + 1n;
  if (previous >= 1n << 128n) throw new RangeError('ULID timestamp overflow');
  let result = '';
  let bits = previous;
  for (let i = 0; i < 26; i++, bits >>= 5n) result = alphabet[Number(bits & 31n)] + result;
  return result;
}

export function isValidUlid(value: string): boolean {
  return typeof value === 'string' && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/i.test(value);
}
