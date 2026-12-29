import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { verifyKYAToken } from '../src/verifier.js';

interface Vector {
  name: string;
  description: string;
  spec_section: string;
  input: {
    jwt: string;
    jwks?: { keys: JWK[] };
    verify_options: {
      audience: string;
      expected_issuers?: string[];
    };
    now: number;
  };
  expected: {
    verified: boolean;
    claims?: Record<string, unknown>;
    errors: string[];
  };
}

const VECTORS_DIR = join(__dirname, '..', '..', '..', 'test-vectors', 'facet-kya');

function loadVectors(): Vector[] {
  const files = readdirSync(VECTORS_DIR)
    .filter((f) => f.endsWith('.json'))
    .sort();
  return files.map((f) => JSON.parse(readFileSync(join(VECTORS_DIR, f), 'utf8')));
}

describe('Facet KYA verifier conformance', () => {
  for (const v of loadVectors()) {
    it(`${v.name}: ${v.description}`, async () => {
      const result = await verifyKYAToken(v.input.jwt, {
        audience: v.input.verify_options.audience,
        expectedIssuers: v.input.verify_options.expected_issuers,
        jwks: v.input.jwks,
        currentTime: v.input.now,
      });

      expect(result.verified).toBe(v.expected.verified);

      // For failure cases, ensure at least one error contains an expected token.
      if (!v.expected.verified && v.expected.errors.length > 0) {
        for (const expectedToken of v.expected.errors) {
          const matched = result.errors.some((e) =>
            e.toLowerCase().includes(expectedToken.toLowerCase()),
          );
          expect(
            matched,
            `vector ${v.name}: expected error containing "${expectedToken}", got ${JSON.stringify(result.errors)}`,
          ).toBe(true);
        }
      }

      // For success cases, sanity-check returned claims.
      if (v.expected.verified && v.expected.claims) {
        expect(result.claims).toMatchObject(v.expected.claims);
      }
    });
  }
});

describe('what a token has to be', () => {
  const now = 1_730_000_000;
  const token = async (header: Record<string, unknown>, claims: Record<string, unknown>) => {
    const { publicKey, privateKey } = await generateKeyPair('ES256');
    const jwt = await new SignJWT({ iss: 'https://i.example', aud: 'https://m.example', ...claims })
      .setProtectedHeader({ alg: 'ES256', kid: 'k', ...header })
      .sign(privateKey);
    const jwks = { keys: [{ ...(await exportJWK(publicKey)), kid: 'k' }] };
    return verifyKYAToken(jwt, { audience: 'https://m.example', jwks, currentTime: now });
  };
  const times = { iat: now, exp: now + 60 };

  it('is a Facet KYA, and not another token of the same issuer', async () => {
    for (const typ of ['kya+jwt', 'KYA+JWT', 'application/kya+jwt', 'pay+jwt', 'kya-pay+jwt']) {
      expect((await token({ typ }, times)).verified, typ).toBe(true);
    }
    for (const typ of ['at+jwt', 'JWT', undefined]) {
      const result = await token(typ ? { typ } : {}, times);
      expect(result, String(typ)).toMatchObject({ verified: false });
      expect(result.errors[0]).toContain('not a Facet KYA');
    }
  });

  it('says when it was made and when it ends', async () => {
    for (const left of ['iat', 'exp'] as const) {
      const claims: Record<string, unknown> = { ...times };
      delete claims[left];
      const result = await token({ typ: 'kya+jwt' }, claims);
      expect(result.verified).toBe(false);
      expect(result.errors[0]).toContain(left);
    }
  });
});
