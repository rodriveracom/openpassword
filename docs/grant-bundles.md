# Grant bundles

A bundle asks the owner for many exact grants at once. An enrolled host prepares the request, the owner reads one page and approves all of it with one step, and each agent then collects its own grant.

## What the owner sees

The link opens one page in the console, after sign-in. It shows the request's name and note as the requester's words, the computer that asked, how many grants for how many agents, the sum of the spending limits in US dollars, and when the grants end. **Show all lines** lists every grant with its actions, model, requests, longest reply, limit, prices, and the price list and date they came from. **Show hash** shows the SHA-256 of the stored request.

For each service the owner picks the service account. If none has been added yet, **Add your OpenAI key** (or the service in question) adds it from the same page. **Approve all** creates every grant or none: if one line can no longer be granted, the page names it and nothing is created. **Refuse** withdraws the request.

Each line has its own limit. There is no shared ceiling: the total is the sum of the limits.

After approval the page shows how many grants are active and collected, and **Stop all** revokes them. Single grants are revoked under **Agent access** as usual.

## Rules

- Only an enrolled host creates a bundle, with a fresh host proof. A console session or an anonymous caller cannot.
- Only the workspace owner reads, approves, refuses or stops it. With a passkey set up, each of the last three asks for it, bound to the exact request: its hash and the chosen service accounts.
- A bundle holds 1 to 100 lines and waits 24 hours. A host has at most 3 waiting.
- Each line has its own pairing request, which lives as long as the bundle. It gives nothing until approval, and only to a request signed by the same host. Codes not collected within the 24 hours stop working, approved or not.
- A line names a service (`provider`), never a service account.
- `add_missing_limit` is the setting shown as **If a request sets no length limit, use this grant's limit**. In a bundle line it is on unless the line says `false` (embeddings lines have none), and the stored request states it. See [the contract](../contracts/v1/README.md#a-grant-that-supplies-a-missing-length-limit).
- A line with a `model_lease` states a spending limit and prices. A tariff with a usage `mapping` is not accepted in a bundle.
- A grant lasts `hours` from the moment of approval, or less if the chosen service account's access ends sooner.
- Unknown fields are refused. The stored request is the exact bytes the owner approves; any change is a new bundle.
- Activity records the bundle as requested, approved, refused or stopped, and each grant and revocation with the bundle's ID.

## Prepare and submit

Enroll the computer once and keep its signing bridge running, as in [enroll an agent host](operations.md#enroll-an-agent-host-and-approve-its-agents).

**Run as:** an account that can use the host's signing socket · **Where:** the agent host · **sudo:** no

```sh
export OPENPASSWORD_BROKER=https://vault.example.com
export OPENPASSWORD_HOST_SOCKET=/run/openpassword-host/bridge.sock
openpassword bundle submit bundle.json codes
```

`codes` is a new directory (by default `bundle.json.codes`) that only your account can read. It receives one code file per line (`line-001.code`, ...) and `bundle.json`, which says which line is which. The codes are given only once. The command prints the link to send to the owner.

Give each agent its code file. A code is of use only through this host's signing bridge, but anyone who can use that bridge and read the code can collect the grant, so hand it over privately. Each grant needs its own profile.

**Run as:** the agent's OS account · **Where:** the agent host · **sudo:** no

```sh
export OPENPASSWORD_BROKER=https://vault.example.com
export OPENPASSWORD_HOST_SOCKET=/run/openpassword-host/bridge.sock
export OPENPASSWORD_AGENT=writer
openpassword bundle collect < line-001.code
openpassword whoami
```

`bundle collect` waits for the owner's decision, then keeps the tokens in that profile. An OpenAI SDK can then use the grant through [the loopback proxy](operations.md#use-an-openai-sdk-with-a-host-bound-grant). An HTTP client can instead poll `POST /v1/device/token` with the code as `device_code` and a host proof, as for any [pairing](http-api.md).

## The request

`bundle submit` sends the file as the body of `POST /v1/bundles`, at most 256 KiB. The broker answers with `bundle_id`, `url`, `sha256`, `expires_at`, `interval_seconds` and, for each line, `line`, `label`, `pairing_id` and `device_code`.

Amounts are whole millionths of a US dollar. `budget_micro_usd` is the line's limit (1500000 is $1.50). `input`, `output` and the other rates are per million tokens (250000 is $0.25 per million). Text may not contain control or formatting characters, line breaks included.

Beyond the schema, the broker checks that `provider` is a service it knows, that every operation belongs to it, that a `model_lease` comes with the service's chat operation (`openai.chat`), that an `embedding` tariff goes with a model offered for embeddings and no other tariff does, and that `draft_limit` comes with an unsent-draft operation.

### JSON Schema

```json
{
  "$schema": "https://json-schema.org/draft/2020-12/schema",
  "title": "OpenPassword grant bundle request",
  "type": "object",
  "additionalProperties": false,
  "required": ["name", "lines"],
  "properties": {
    "name": { "$ref": "#/$defs/text", "maxLength": 100 },
    "note": { "$ref": "#/$defs/text", "maxLength": 500 },
    "lines": { "type": "array", "minItems": 1, "maxItems": 100, "items": { "$ref": "#/$defs/line" } }
  },
  "$defs": {
    "text": { "type": "string", "minLength": 1, "pattern": "^[^\\p{Cc}\\p{Cf}\\p{Zl}\\p{Zp}]*$" },
    "rate": { "type": "integer", "minimum": 0, "maximum": 1000000000 },
    "line": {
      "type": "object",
      "additionalProperties": false,
      "required": ["label", "provider", "operations", "hours"],
      "properties": {
        "label": { "$ref": "#/$defs/text", "maxLength": 200 },
        "provider": { "$ref": "#/$defs/text", "maxLength": 200 },
        "operations": {
          "type": "array",
          "minItems": 1,
          "maxItems": 100,
          "uniqueItems": true,
          "items": { "type": "string", "minLength": 1, "maxLength": 200 }
        },
        "hours": { "type": "integer", "minimum": 1, "maximum": 720 },
        "model_lease": { "$ref": "#/$defs/model_lease" },
        "draft_limit": { "type": "integer", "minimum": 1, "maximum": 100 }
      }
    },
    "model_lease": {
      "type": "object",
      "additionalProperties": false,
      "required": ["model", "calls", "max_tokens", "tariff"],
      "properties": {
        "model": { "$ref": "#/$defs/text", "maxLength": 200 },
        "calls": { "type": "integer", "minimum": 1, "maximum": 10000 },
        "max_tokens": { "type": "integer", "minimum": 1, "maximum": 32768 },
        "add_missing_limit": {
          "type": "boolean",
          "description": "If a request sets no length limit, use max_tokens. Defaults to true, or false with an embedding tariff, where true is refused."
        },
        "tariff": { "$ref": "#/$defs/tariff" }
      }
    },
    "tariff": {
      "type": "object",
      "additionalProperties": false,
      "required": ["budget_micro_usd", "input", "source", "as_of"],
      "properties": {
        "budget_micro_usd": { "type": "integer", "minimum": 1, "maximum": 1000000000000 },
        "input": { "$ref": "#/$defs/rate" },
        "output": { "$ref": "#/$defs/rate" },
        "kind": { "const": "embedding" },
        "cache_read": { "$ref": "#/$defs/rate" },
        "cache_write": { "$ref": "#/$defs/rate" },
        "reasoning": { "$ref": "#/$defs/rate" },
        "reasoning_allowance_tokens": { "type": "integer", "minimum": 0, "maximum": 1000000 },
        "source": { "type": "string", "format": "uri", "pattern": "^https://", "maxLength": 500 },
        "as_of": { "type": "string", "format": "date" }
      },
      "if": { "required": ["kind"] },
      "then": {
        "properties": { "reasoning_allowance_tokens": { "const": 0 } },
        "not": {
          "anyOf": [
            { "required": ["output"] },
            { "required": ["cache_read"] },
            { "required": ["cache_write"] },
            { "required": ["reasoning"] }
          ]
        }
      },
      "else": { "required": ["output"] }
    }
  }
}
```

### Example

Two agents, each with its own limit of $1.50 on one model for seven days. Replace the model, prices, price list address and date with the ones you read.

```json
{
  "name": "Example trial",
  "note": "Model access for two example agents",
  "lines": [
    {
      "label": "writer",
      "provider": "openai",
      "operations": ["openai.chat"],
      "hours": 168,
      "model_lease": {
        "model": "example-model",
        "calls": 200,
        "max_tokens": 1024,
        "add_missing_limit": true,
        "tariff": {
          "budget_micro_usd": 1500000,
          "input": 250000,
          "output": 2000000,
          "source": "https://example.com/pricing",
          "as_of": "2026-12-04"
        }
      }
    },
    {
      "label": "reviewer",
      "provider": "openai",
      "operations": ["openai.chat"],
      "hours": 168,
      "model_lease": {
        "model": "example-model",
        "calls": 200,
        "max_tokens": 1024,
        "tariff": {
          "budget_micro_usd": 1500000,
          "input": 250000,
          "output": 2000000,
          "source": "https://example.com/pricing",
          "as_of": "2026-12-04"
        }
      }
    }
  ]
}
```
