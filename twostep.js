// Two-step sign-in codes (TOTP, RFC 6238), as shown by authenticator apps and password managers.
import crypto from 'node:crypto';
import qrcode from 'qrcode-generator';

const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567', STEP = 30000;
const random32 = n => Array.from({ length: n }, () => B32[crypto.randomInt(32)]).join('');
export const newSecret = () => random32(32); // 160 bits
/** Something to read out or write down, such as ABCDE-FGHJK. */
export const newWord = () => `${random32(5)}-${random32(5)}`;
/** How a typed code is compared: spaces, dashes and case don't matter. */
export const plain = v => typeof v === 'string' ? v.replace(/[\s-]/g, '').toUpperCase().slice(0, 64) : '';
export const stepNow = (now = Date.now()) => Math.floor(now / STEP);

export function codeAt(secret, step) {
  const bits = [...secret].map(c => B32.indexOf(c).toString(2).padStart(5, '0')).join(''), key = Buffer.from(bits.match(/.{8}/g).map(b => parseInt(b, 2)));
  const count = Buffer.alloc(8); count.writeBigUInt64BE(BigInt(step));
  const mac = crypto.createHmac('sha1', key).update(count).digest(), at = mac[19] & 15;
  return String((mac.readUInt32BE(at) & 0x7fffffff) % 1e6).padStart(6, '0');
}
/** The time step a code belongs to, or null. Clocks may be one step apart, and a step can't be used twice. */
export function stepOf(secret, code, last) {
  const now = stepNow();
  return [now - 1, now, now + 1].find(s => s > (last ?? 0) && crypto.timingSafeEqual(Buffer.from(codeAt(secret, s)), Buffer.from(code.padEnd(6).slice(0, 6)))) ?? null;
}
export function setupLink(secret, username) {
  const uri = `otpauth://totp/${encodeURIComponent(`Sourdough:${username}`)}?secret=${secret}&issuer=Sourdough`, qr = qrcode(0, 'M');
  qr.addData(uri); qr.make();
  return { secret, uri, qr: `data:image/svg+xml;base64,${Buffer.from(qr.createSvgTag({ cellSize: 4, margin: 16, scalable: true })).toString('base64')}` };
}
