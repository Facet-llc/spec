# Test vectors

Conformance test vectors for Facet KYA verifiers.

## Format

Each `.json` file is a self-contained test vector:

```json
{
  "name": "...",
  "description": "...",
  "spec_section": "SPEC.md section 3",
  "input": {
    "jwt": "<eyJ...>",
    "jwks": { "keys": [ ... ] },
    "verify_options": {
      "audience": "...",
      "expected_issuers": [ "..." ]
    },
    "now": 1730000000
  },
  "expected": {
    "verified": true,
    "errors": []
  }
}
```

`now` is the Unix epoch timestamp the verifier should treat as "current time" when checking `iat`, `nbf`, and `exp`. Vectors are deterministic.

## Coverage

| File | Scenario |
|---|---|
| `facet-kya/01-valid-kya-jwt.json` | Happy path. ES256, valid issuer, valid audience, within iat/exp window. |
| `facet-kya/02-expired.json` | `exp` is before `now`. Verifier MUST reject. |
| `facet-kya/03-wrong-audience.json` | `aud` does not match `verify_options.audience`. Reject. |
| `facet-kya/04-wrong-algorithm.json` | Token signed with HS256. Verifier MUST reject; only ES256 is valid in v0.1. |
| `facet-kya/05-tampered-signature.json` | Signature byte flipped. Verifier MUST reject. |

## Generate

The vectors in this directory were produced by `generate.py`. To regenerate (e.g., to rotate test keys):

```bash
cd test-vectors
python generate.py
```

Requires `pyjwt` and `cryptography`.

## Run against a verifier

```typescript
import { verifyKYAToken } from '@facet-llc/sdk-js';
import vector from './test-vectors/facet-kya/01-valid-kya-jwt.json';

const now = vector.input.now;
const result = await verifyKYAToken(vector.input.jwt, {
  ...vector.input.verify_options,
  currentTime: now,
});

if (result.verified !== vector.expected.verified) {
  throw new Error(`${vector.name}: verifier disagreed with expected outcome`);
}
```

## Stability

These vectors are part of the v0.1 conformance suite. Adding new vectors is non-breaking; modifying existing vectors is breaking and bumps the major version.
