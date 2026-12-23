/**
 * Password hashing utilities.
 *
 * Uses bcryptjs (a pure-JS implementation) instead of native `bcrypt`/`argon2` bindings.
 * cPanel shared-hosting Node environments frequently lack a C/C++ toolchain (or forbid native
 * module compilation during npm install), so a pure-JS hashing library avoids deployment
 * failures while still providing a strong, industry-standard adaptive hash.
 */
import bcrypt from 'bcryptjs';

const SALT_ROUNDS = 12;

export async function hashPassword(plainText: string): Promise<string> {
  return bcrypt.hash(plainText, SALT_ROUNDS);
}

/** Hash of a discarded random value. Its cost must match SALT_ROUNDS; it opens nothing. */
const UNKNOWN_ACCOUNT_HASH = '$2a$12$ofKZPiDqllINK4rDxjcFMeL0uADW2Y3dh/8IfFnO5btediJNiz0A6';

/** False for an unknown account, but only after the same work as for a known one, so timing says nothing. */
export async function verifyAccountPassword(plainText: string, hash: string | null | undefined): Promise<boolean> {
  const matches = await bcrypt.compare(plainText, hash ?? UNKNOWN_ACCOUNT_HASH);
  return Boolean(hash) && matches;
}

export async function verifyPassword(plainText: string, hash: string): Promise<boolean> {
  return bcrypt.compare(plainText, hash);
}
