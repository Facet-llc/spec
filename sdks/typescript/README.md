# @facet-llc/sdk-js

Reference TypeScript SDK for the [Facet Protocol](https://github.com/facet-llc/spec): a Facet KYA verifier, an audit-record verifier, and a Terminal client.

It is not on npm. Facet publishes under `@facet-llc` only: a package of another scope is somebody else's. Install this one from the repository:

```bash
git clone https://github.com/facet-llc/spec
(cd spec/sdks/typescript && npm ci && npm run build)
npm install ./spec/sdks/typescript
```

## Verify a Facet KYA

```typescript
import { verifyKYAToken } from '@facet-llc/sdk-js';

const result = await verifyKYAToken(jwt, {
  audience: 'https://my-merchant.example.com',
  expectedIssuers: ['https://issuer.example.com'],
});

if (result.verified) {
  console.log('agent claims:', result.claims);
} else {
  console.error('verification failed:', result.errors);
}
```

The verifier will fetch the issuer's JWKS from `<iss>/.well-known/jwks.json` and cache it in-process. To skip the fetch (tests, air-gapped, or pinned keys), pass an explicit `jwks`:

```typescript
const result = await verifyKYAToken(jwt, {
  audience: '...',
  jwks: { keys: [/* JWK objects */] },
});
```

## Run against the conformance vectors

```typescript
import { verifyKYAToken } from '@facet-llc/sdk-js';
import vector from '../../test-vectors/facet-kya/01-valid-kya-jwt.json' with { type: 'json' };

const result = await verifyKYAToken(vector.input.jwt, {
  ...vector.input.verify_options,
  jwks: vector.input.jwks,
  currentTime: vector.input.now,
});

console.assert(result.verified === vector.expected.verified, vector.name);
```

## Status

`v0.0.1` ships:

- `verifyKYAToken()` with mandatory ES256 + JWKS resolution + claim checks
- TypeScript types for the six v0.1 endpoints

`v0.1.0` will add:

- Terminal client (`searchListings`, `requestQuote`, `reserve`, `settle`, `getAuditRecord`)
- Auto-generated types from the JSON schemas
- React hooks for browser integration
- A `pay+jwt` helper that signs payment tokens

## License

Apache 2.0. See the [protocol repo](https://github.com/facet-llc/protocol/blob/main/LICENSE).
