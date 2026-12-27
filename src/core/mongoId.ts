import { randomBytes } from 'node:crypto';

const PROCESS_RANDOM = randomBytes(5);
let counter = randomBytes(3).readUIntBE(0, 3);

/**
 * Generates a valid lowercase 24-hex BSON/MongoDB ObjectId string:
 * 4-byte big-endian Unix timestamp + 5-byte process-unique random + 3-byte monotonic counter.
 */
export function generateMongoId(nowMs = Date.now()): string {
  const buf = Buffer.allocUnsafe(12);
  const seconds = Math.floor(nowMs / 1000) >>> 0;
  buf.writeUInt32BE(seconds, 0);
  PROCESS_RANDOM.copy(buf, 4, 0, 5);
  counter = (counter + 1) & 0xffffff;
  buf.writeUIntBE(counter, 9, 3);
  return buf.toString('hex');
}
