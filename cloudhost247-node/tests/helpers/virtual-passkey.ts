import { createHash, createSign, generateKeyPairSync, randomBytes } from 'node:crypto';

/** Just enough CBOR for an attestation: small integers, text, bytes and maps. */
function cbor(value: number | string | Buffer | Map<number | string, unknown>): Buffer {
  const head = (major: number, n: number) =>
    n < 24 ? Buffer.from([(major << 5) | n]) : n < 256 ? Buffer.from([(major << 5) | 24, n]) : Buffer.from([(major << 5) | 25, n >> 8, n & 255]);
  if (typeof value === 'number') return value >= 0 ? head(0, value) : head(1, -1 - value);
  if (typeof value === 'string') return Buffer.concat([head(3, Buffer.byteLength(value)), Buffer.from(value)]);
  if (Buffer.isBuffer(value)) return Buffer.concat([head(2, value.length), value]);
  return Buffer.concat([head(5, value.size), ...[...value].flatMap(([k, v]) => [cbor(k), cbor(v as never)])]);
}

const sha256 = (data: string | Buffer) => createHash('sha256').update(data).digest();

/**
 * A software authenticator holding one ES256 passkey. It answers a challenge as a browser does: the
 * challenge string goes into clientDataJSON exactly as the server sent it.
 */
export function virtualPasskey(origin: string) {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const jwk = publicKey.export({ format: 'jwk' });
  const id = randomBytes(32);
  const credentialId = id.toString('base64url');
  let counter = 0;

  const clientData = (type: string, challenge: string) => Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
  const authenticatorData = (flags: number, extra = Buffer.alloc(0)) => {
    counter += 1;
    const count = Buffer.alloc(4);
    count.writeUInt32BE(counter);
    return Buffer.concat([sha256(new URL(origin).hostname), Buffer.from([flags]), count, extra]);
  };
  const wrap = (response: Record<string, unknown>) => ({
    id: credentialId, rawId: credentialId, type: 'public-key', clientExtensionResults: {}, authenticatorAttachment: 'platform', response,
  });

  return {
    credentialId,
    register(challenge: string) {
      const key = cbor(new Map<number | string, unknown>([[1, 2], [3, -7], [-1, 1], [-2, Buffer.from(jwk.x!, 'base64url')], [-3, Buffer.from(jwk.y!, 'base64url')]]));
      const length = Buffer.from([0, id.length]);
      const authData = authenticatorData(0x45, Buffer.concat([Buffer.alloc(16), length, id, key])); // present, verified, key attached
      return wrap({
        clientDataJSON: clientData('webauthn.create', challenge).toString('base64url'),
        attestationObject: cbor(new Map<number | string, unknown>([['fmt', 'none'], ['attStmt', new Map()], ['authData', authData]])).toString('base64url'),
        transports: ['internal'],
      });
    },
    authenticate(challenge: string) {
      const client = clientData('webauthn.get', challenge);
      const authData = authenticatorData(0x05);
      return wrap({
        clientDataJSON: client.toString('base64url'),
        authenticatorData: authData.toString('base64url'),
        signature: createSign('SHA256').update(Buffer.concat([authData, sha256(client)])).sign(privateKey).toString('base64url'),
      });
    },
  };
}
