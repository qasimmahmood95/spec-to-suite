# spec-to-suite — design

Status: reviewed before generator implementation. [types.ts](../src/model/types.ts)
is the authoritative shape reference; this document explains the decisions.

## Pipeline

```
spec.yaml ──▶ loader ──▶ SpecModel ──▶ deterministic generators ──▶ TestPlan ──▶ emitter ──▶ tests/generated/deterministic/*.spec.ts
                              │                                        ▲
                              └──▶ LLM adapter (optional) ─────────────┘──▶ emitter ──▶ tests/generated/llm-proposed/*.spec.ts

promote ──▶ flips fixme → active, writes decisions.json + REVIEW-LOG.md
mutate  ──▶ breaks a mock-server copy n ways, reports which PROMOTED tests catch it
```

Two load-bearing splits:

1. **Loader vs. generators.** Generators only ever see `SpecModel` — a
   normalized, dereferenced, deliberately lossy subset of OpenAPI 3.1. What
   can't be modeled becomes `UnsupportedNode` + `ModelWarning`, and warnings
   are user-facing output ("here's what I couldn't derive tests for"), not
   silent drops.

2. **Plan vs. emission.** Generators produce a `TestPlan` (pure data);
   a separate emitter renders Playwright/zod code. Generator unit tests
   snapshot the plan (semantic, formatting-independent) and a smaller set of
   emitter tests snapshot the rendered code. The LLM layer produces
   `TestCase`s in the exact same shape (`source: 'llm-proposed'`), so the
   emitter, the header format, and the review gate treat both layers
   uniformly while output stays physically separated on disk.

## Schema normalization decisions

- **Named component schemas stay as `RefNode`s** into a registry
  (`SpecModel.schemas`); only anonymous inline schemas are embedded. This
  gives readable generated code (one zod declaration per named schema in a
  shared `schemas.ts`) and makes cyclic schemas representable (`z.lazy()`).
- **3.1 nullability** (`type: ['string','null']`) → `UnionNode` with a
  `NullNode` variant. **Heterogeneous enums** → union of const nodes.
- **`allOf`** of object schemas is merged at normalize time; anything that
  doesn't merge cleanly degrades to `UnsupportedNode`.
- **Content types:** JSON only (`application/json` or `+json`). Other bodies
  produce a fixme skeleton with no body construction and a warning.

## Deterministic derivation rules

**Happy path** (one per operation): values come from spec `example`(s) when
present, else canned format exemplars, else minimal constraint-satisfying
synthesis (e.g. `minLength`-length string). Fully deterministic — no
randomness — so regeneration is diff-stable. Response asserted against the
zod schema of the declared 2xx response.

**Boundary cases** — mechanical table, one case per row per constraint
occurrence in the request (body properties, path/query params):

| Constraint | Valid-at-limit case (expects 2xx) | Invalid case (expects declared 4xx, else any 4xx) |
|---|---|---|
| `minLength` / `maxLength` n | length exactly n | length n∓1 |
| `minimum` / `maximum` (incl. exclusive) | value at bound | one step past bound |
| `minItems` / `maxItems` | at bound | one past |
| `multipleOf` | — | off-multiple value |
| `enum` | — | non-member value |
| `required` | — | one case per required property, omitted |
| `type: integer` | — | float sent |
| known `format` (uuid, email, …) | — | canned malformed value |
| `additionalProperties: false` | — | unknown property injected |
| `pattern` | — | **not derived** (no regex inversion); noted as a warning |

When the invalid case has no declared 4xx response in the spec, the
expectation weakens to "any 4xx" and the header rationale says so explicitly
— a spec that's silent about its validation-error contract is itself a
finding the reviewer should see.

**Authz matrix**: rows = operations, columns = auth contexts derived from the
spec's security schemes: `anonymous`, `valid(scheme)`, `invalid(scheme)`.
(A request carries a *list* of credentials so AND-composed requirements are
representable; an empty list is anonymous.)

- secured op × anonymous → 401 (or the declared 401/403)
- secured op × invalid credential → 401
- secured op × valid credential → not 401/403
- public op × anonymous → not 401

What the matrix deliberately does **not** guess: role/scope semantics
(who gets 403 where). The spec can't express them, so those cells are
emitted as fixme skeletons with a `TODO(reviewer)` and a rationale saying
role expectations must be filled in by a human. Valid credentials are never
generated — they come from env config (`STS_AUTH_<SCHEME>`); invalid ones
are tampered derivatives.

**Case-explosion control:** boundary generation is capped per operation
(default 40, `--max-cases`) with a fixed priority order (required > enum >
numeric bounds > lengths > formats > additionalProperties); dropped cases
are listed in the generation report.

## Generated test header format

Every generated test is born as `test.fixme()` with this header, which is
both the reviewer's briefing and the machine interface for `promote`:

```ts
/**
 * spec-to-suite ▸ generated test — review before promoting
 * @case-id     createPet.boundary.body-name-maxLength-exceeded
 * @source      deterministic
 * @kind        boundary
 * @spec-anchor #/paths/~1pets/post
 * @constraint  #/components/schemas/NewPet/properties/name · maxLength: 64
 * @expect      400 — declared by the operation
 * @rationale   Request is valid except `name` is 65 chars, one past
 *              maxLength=64. Verifies the API enforces its declared bound.
 * @spec-hash   sha256:9c2e41ab
 * @status      needs-review
 *
 * Managed by `spec-to-suite promote` — edit the test body freely,
 * but do not hand-edit @status or the fixme marker.
 */
test.fixme('POST /pets — name exceeds maxLength(64) → 400', async ({ request }) => {
  ...
});
```

Rules:

- `@case-id` is stable across regenerations: `{operationId}.{kind}.{slug}`,
  slug derived only from the constraint anchor and case parameters.
- `@source` is always exactly `deterministic` or `llm-proposed`; llm-proposed
  headers additionally carry `@model` and `@fixture` (which recorded fixture
  produced them, so proposals are reproducible without a key).
- `@rationale` is written for the reviewer: what is being sent, why, and what
  passing/failing means. For weak expectations it names the weakness.
- `@spec-hash` is the hash of the spec the case was generated from.
- `@status` is one of `needs-review | promoted | rejected` and is only ever
  rewritten by `promote`. Promotion also appends `@reviewed-by` and
  `@reviewed-at` lines and flips `test.fixme(` → `test(`.
- Headers are parsed line-by-line (`@tag value`), so `promote` needs no AST.
- Generated files contain **no timestamps** — regeneration of an unchanged
  spec is a zero-diff operation.

## Review lifecycle & regeneration merge

- `.spec-to-suite/decisions.json` — machine-readable, source of truth
  (array of `DecisionRecord`). `REVIEW-LOG.md` — append-only human rendering
  of the same events; never parsed back.
- `promote <case-id...>` (or `--all-passing` later): flips to active, records
  reviewer (from `--reviewer` or `git config user.name`), note optional.
- `promote --reject <case-id> --reason "..."`: removes the test, records the
  rejection. **Reason is mandatory** for rejections.
- Regeneration is a merge keyed by case-id, never a clobber:
  - promoted cases: file body left untouched; if the spec-hash changed AND
    the case's constraint changed, flagged in the report as stale-review
  - rejected cases: not re-emitted (the ledger suppresses resurrection)
  - new cases: added as needs-review
  - disappeared cases (constraint removed from spec): reported, and promoted
    ones are flagged rather than silently deleted

## Output layout

Everything lives under the output directory (default `tests/generated`), so
the reviewed suite is self-contained and portable:

```
tests/generated/
  deterministic/<tag>.spec.ts
  llm-proposed/<tag>.proposed.spec.ts
  support/schemas.ts          # one zod declaration per named component schema
  support/auth.ts             # credential injection generated from the security schemes
  support/assert.ts           # status/body assertion helpers
  REVIEW-LOG.md               # append-only human record of decisions
  .spec-to-suite/
    decisions.json            # machine-readable decision ledger (merge source of truth)
    plan.json                 # last emitted TestPlan, for report diffing
```
