# Schemas

JSON Schema (draft 2020-12) for the six v0.1 Facet endpoints.

| File | Endpoint |
|---|---|
| `v1.capabilities.json` | `GET /v1/capabilities` |
| `v1.search.json` | `GET /v1/search?q=<query>` |
| `v1.quote.json` | `POST /v1/quote` |
| `v1.reserve.json` | `POST /v1/reserve` |
| `v1.settle.json` | `POST /v1/settle` |
| `v1.audit.json` | `GET /v1/audit/<txn-id>` |

Each file defines `Request` and `Response` under `$defs`. Some endpoints (`v1.capabilities`, `v1.audit`) have responses only.

## Validate against a schema

```typescript
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import audit from './schemas/v1.audit.json' with { type: 'json' };
import search from './schemas/v1.search.json' with { type: 'json' };

const ajv = new Ajv2020({ strict: false });
addFormats(ajv);
ajv.addSchema(audit); // v1.search.json refers to it
ajv.addSchema(search);
const validate = ajv.getSchema('https://facet.llc/schemas/v1.search.json#/$defs/Response');
if (!validate(payload)) console.error(validate.errors);
```

Name `#/$defs/Request` or `#/$defs/Response`. A file as a whole says nothing about a document, so a validator that is pointed at the file alone accepts everything.

## Stability

These schemas are versioned with the spec. v0.1 schemas are frozen: breaking changes will live in `v2.*.json` siblings. The one exception is a value that would harm whoever acts on it, such as an endpoint that is not `https`. Those are refused here too, and the changelog names them.
