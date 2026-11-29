import { createHash } from 'node:crypto';

/**
 * Compute lowercase hex SHA-256 digest of a UTF-8 string or Buffer.
 */
export function sha256(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}
