# spec-to-suite

[![ci](https://github.com/qasimmahmood95/spec-to-suite/actions/workflows/ci.yml/badge.svg)](https://github.com/qasimmahmood95/spec-to-suite/actions/workflows/ci.yml)

Ingest an OpenAPI 3.1 spec, generate a reviewable Playwright API test suite —
and treat *reviewable* as the load-bearing word.

Every generated test is born disabled (`test.fixme()`) with a structured
header explaining what it sends, why, and what the spec says should happen.
A `promote` command flips reviewed tests to active and logs who decided what.
A `mutate` command then answers the question most test generators dodge:
**do these tests actually catch anything?**

```
spec.yaml ──▶ deterministic generators ──▶ tests/generated/deterministic/*.spec.ts   (fixme)
         └──▶ LLM proposals (optional) ──▶ tests/generated/llm-proposed/*.spec.ts    (fixme)

review ──▶ spec-to-suite promote <case-id>  ──▶ active test + REVIEW-LOG.md entry
check  ──▶ spec-to-suite mutate             ──▶ which promoted tests catch injected bugs
```

## Why the review gate is the point

Generating API tests from a spec is the easy 60%. A schema plus a for-loop
produces hundreds of plausible-looking tests; an LLM produces hundreds more.
The hard 40% is what teams actually pay for: knowing which of those tests
encode a *real* expectation about the system, and which merely restate the
schema, guess wrong about semantics, or pass vacuously.

Unreviewed generated tests are a liability, not an asset. They fail on
correct behavior (wasting triage time), pass on broken behavior (buying false
confidence), and rot silently as the spec drifts. Most generation tools
pretend this problem away. This one makes the review step first-class:

- **Nothing runs until a human promotes it.** Generated tests are
  `test.fixme()` — visible in reports as skipped, never green by accident.
- **Every test argues its own case.** The header carries the spec anchor, the
  exact constraint that produced it, the expectation, and a rationale written
  for the reviewer — including explicit notes when the expectation had to be
  weakened because the spec is silent (that silence is itself a finding).
- **Decisions are durable.** Promotions and rejections are recorded in a
  machine-readable ledger and a human-readable `REVIEW-LOG.md`. Rejected
  cases never resurface on regeneration; promoted tests — including your hand
  edits — survive it verbatim.
- **Credit requires promotion.** The mutation check only counts tests that
  actually run, so the kill rate measures *reviewed* coverage, not generated
  volume.

## Quickstart (bundled demo, no API key needed)

```sh
git clone <this repo> && cd spec-to-suite
pnpm install

pnpm demo:generate   # spec → 69 fixme tests (LLM layer replays committed fixtures)
pnpm cli list        # see every case and its review status
pnpm demo:test       # runs the suite against the bundled demo API
pnpm demo:mutate     # mutation check against the promoted tests
```

The repo ships with the demo suite already generated and 23 cases promoted
(see [tests/generated/REVIEW-LOG.md](tests/generated/REVIEW-LOG.md)), so every
command works from a clean clone — CI runs exactly this pipeline.

## What a generated test looks like

```ts
/**
 * spec-to-suite ▸ generated test — review before promoting
 * @case-id      createBook.boundary.body-title-maxLength-above
 * @source       deterministic
 * @kind         boundary
 * @spec-anchor  #/paths/~1books/post
 * @constraint   #/components/schemas/NewBook/properties/title · maxLength: 120
 * @expect       400 — declared by the operation
 * @rationale    Body property `title` one past maxLength=120; every other part
 *               of the request is schema-valid, so the outcome isolates this
 *               constraint (`maxLength` at ...).
 * @spec-hash    sha256:391a38dde4d2
 * @status       needs-review
 */
test.fixme("POST /books — body property `title` one past maxLength=120 → rejected", async ({ request }) => {
  const auth = applyAuth([{ scheme: "bearerAuth", credential: 'valid' }]);
  const res = await request.post("/books", {
    headers: auth.headers,
    params: auth.query,
    data: {
      title: "x".repeat(121),
      pages: 1,
    },
  });
  await expectStatus(res, { kind: 'exact', status: 400 });
});
```

The header is also the machine interface: `promote` rewrites `@status`,
appends `@reviewed-by`/`@reviewed-at`, and flips `test.fixme(` → `test(`.
Case ids are stable across regenerations, and generated files contain no
timestamps — regenerating an unchanged spec is a zero-diff operation (CI
asserts this with `git diff --exit-code`).

## What gets generated

**Deterministic layer** (no LLM, no randomness):

| Kind | Derivation |
|---|---|
| `happy-path` | One per operation: minimal schema-valid request (spec examples preferred, then canned format exemplars, then constraint-satisfying synthesis), asserting the declared success status and a zod validation of the response body derived from the spec. |
| `boundary` | Mechanical table over declared constraints: at-limit values (expect success) and one-past-limit values (expect the declared 4xx). Covers min/max length, numeric bounds (incl. exclusive), enum, required-omitted, integer-vs-float, known string formats, `additionalProperties: false`, array item bounds. |
| `authz` | Matrix from the declared security schemes: anonymous → rejected, tampered credential → rejected, each alternative credential set → accepted, anonymous-allowed → accepted. Valid credentials always come from `STS_AUTH_<SCHEME>` env vars — never fabricated. |

When an invalid-input case has no declared error response, the expectation
weakens to "any 4xx" and the header says so — a spec that is silent about its
error contract is worth raising with its owners.

**LLM layer** (optional, physically separated in `llm-proposed/`): proposes
what schemas cannot express — realistic values, semantic edge cases, negative
scenarios. Emitted through the exact same review gate. Modes:

- `--llm replay` (default): replays committed fixtures from `fixtures/llm/`.
  **CI never needs an API key.**
- `--llm record`: calls the Anthropic API (`claude-opus-4-8` by default,
  credentials from your environment) and writes fixtures for replay.
- `--llm live`: calls the API without recording. `--llm off` skips the layer.

> Honesty note: the committed demo fixtures are marked
> `"recordedWith": "hand-authored"` — written by a human in the recorded
> format, because fixtures should never be a trust-me artifact. Run
> `pnpm cli generate demo/openapi.yaml --llm record` with an API key to
> replace them with real recordings; the pipeline treats both identically.

## The review workflow

```sh
pnpm cli list                                 # what's awaiting review
pnpm cli promote createBook.happy-path.default \
  --note "verified against staging"           # reviewer defaults to git config user.name

pnpm cli promote createBook.negative.title-whitespace-only \
  --reject --reason "API accepts blank titles; filed as bug #12"
```

Both decisions land in `tests/generated/.spec-to-suite/decisions.json` (the
source of truth the regeneration merge consults) and `REVIEW-LOG.md` (the
append-only human record). On regeneration: promoted blocks are preserved
byte-for-byte (hand edits included), rejected cases stay gone, new cases
arrive as `needs-review`, and promoted tests whose spec anchor changed or
disappeared are flagged loudly rather than silently rewritten.

## The mutation check

`spec-to-suite mutate` rebuilds the demo server with one behavioral mutation
at a time — an auth check dropped, a bound off by one, a required response
field removed — runs the suite against it, and reports which **promoted**
tests noticed. Real output from this repo (`pnpm cli mutate -n 11 --seed 42`):

```
23 promoted test(s) ran against 11 mutation(s):

  CAUGHT  uuid-format-unchecked — GET /books/{bookId} answers 404 instead of 400 for malformed ids
          ↳ failed: GET /books/{bookId} — `bookId` (path) set to a malformed uuid → rejected
  CAUGHT  auth-bypass-delete-book — DELETE /books/{bookId} no longer checks the bearer token
          ↳ failed: DELETE /books/{bookId} — anonymous request is rejected
          ↳ failed: POST /loans — happy path
          ↳ failed: POST /loans — alternative credentials (apiKeyAuth) are accepted
  CAUGHT  limit-maximum-unchecked — GET /books accepts limit greater than 100
          ↳ failed: GET /books — `limit` (query) above maximum=100 → rejected
  CAUGHT  title-maxlength-unchecked — POST /books accepts titles longer than 120 characters
          ↳ failed: POST /books — body property `title` one past maxLength=120 → rejected
  MISSED  delete-status-200 — DELETE /books/{bookId} returns 200 instead of the declared 204
  CAUGHT  pages-bound-off-by-one — POST /books off-by-one: pages=0 is accepted
          ↳ failed: POST /books — body property `pages` below minimum=1 → rejected
  CAUGHT  loans-auth-bypass — GET /members/{memberId}/loans no longer checks the API key
          ↳ failed: GET /members/{memberId}/loans — anonymous request is rejected
          ↳ failed: GET /members/{memberId}/loans — tampered apiKeyAuth credential is rejected
  CAUGHT  created-status-200 — POST /books returns 200 instead of the declared 201
          ↳ failed: POST /books — happy path
  CAUGHT  pages-as-string — GET /books/{bookId} returns `pages` as a string instead of an integer
          ↳ failed: GET /books/{bookId} — happy path
  CAUGHT  genre-enum-unchecked — POST /books accepts genres outside the declared enum
          ↳ failed: POST /books — body property `genre` set to a value outside the declared enum → rejected
  CAUGHT  book-response-drops-title — GET /books/{bookId} response omits the required field `title`
          ↳ failed: GET /books/{bookId} — happy path

kill rate: 10/11
missed mutations mean no promoted test asserts that behavior — review more cases or add your own.
```

That `MISSED` line is deliberate: the demo's `deleteBook` happy path was
never promoted, so nothing asserts DELETE's status code — and the report says
so instead of letting generated-but-skipped tests take credit. Promote
`deleteBook.happy-path.default` and the kill rate goes to 11/11.

Mechanics: mutations are sampled with a seeded PRNG (`--seed` reproduces a
run exactly), the baseline must pass before anything is scored, and a
mutation counts as caught only if at least one promoted test fails. `mutate`
targets any module exporting `buildServer({mutation})` + `MUTATIONS` (see
[demo/server.ts](demo/server.ts) and [src/mutate/run.ts](src/mutate/run.ts)
for the contract) — it is a built-in answer for the bundled demo, not a
generic mutation-testing framework.

## Using it against your own spec

The tool has no dependency on the demo — point `generate` at any OpenAPI 3.1
file. For example, this is how I run it against the spec of
[VaultChain](https://github.com/qasimmahmood95/vaultchain), a separate API
project of mine:

```sh
pnpm cli generate ../vaultchain/openapi/vaultchain.yaml -o tests/generated --llm off

# review, promote, then point the suite at a running instance:
$env:STS_BASE_URL = "http://localhost:8080"          # bash: export STS_BASE_URL=...
$env:STS_AUTH_BEARERAUTH = "<a valid token>"         # one var per security scheme
pnpm exec playwright test
```

The generated `support/auth.ts` tells you exactly which `STS_AUTH_*` env vars
your spec's security schemes require. Path-parameter happy paths use
synthesized exemplar ids — expect to edit those during review to match real
fixtures in your environment (the demo sidesteps this by seeding a record
whose id equals the generator's uuid exemplar).

## Honest limitations

Specs it handles badly, and choices made deliberately:

- **JSON only.** Non-JSON request/response bodies produce a fixme skeleton
  with a warning, not a working test.
- **Boundary depth is one level.** Constraints on operation parameters and
  top-level request-body properties are boundary-tested; nested objects are
  exercised only via the happy-path value, not per-constraint.
- **No regex inversion.** `pattern` constraints derive no cases; you get a
  warning instead of a half-working guess.
- **Single-file specs.** External `$ref`s degrade to warnings. `not`/`if`/
  `then`, non-object `allOf`, and other exotic applicators degrade to
  `unknown()` assertions plus warnings rather than failing the run.
- **Role semantics aren't derivable.** The authz matrix covers anonymous /
  tampered / alternative credentials mechanically; who should get 403 where
  is not expressible in OpenAPI, so scoped-oauth2 operations get an explicit
  reviewer-TODO case instead of a guess.
- **The loader validates structure, not the full OpenAPI grammar** — it
  rejects obviously broken documents with clear messages and treats 3.0.x as
  best-effort 3.1 (`nullable` handled).
- **Data setup is yours.** Generation cannot know what records exist; the
  review step is where id-dependent tests get real fixtures.
- Cookie parameters and cookie-based API keys are not supported.

## Repository layout

```
src/loader/      OpenAPI 3.1 → normalized internal model (lossy by design; warnings are output)
src/generate/    deterministic derivation → TestPlan (pure data, snapshot-tested)
src/emit/        TestPlan → Playwright files, zod schemas, headers; regeneration merge
src/review/      promote / reject, decisions ledger, REVIEW-LOG
src/llm/         adapter interface, replay (default) / record / live modes
src/mutate/      seeded mutation sampling + kill-rate report
demo/            Fastify library API (8 endpoints, bearer + API-key auth) + its spec + mutations
fixtures/llm/    committed LLM proposal fixtures (replay mode)
tests/generated/ the demo suite, committed post-review — browse the review gate in situ
test/            the tool's own vitest suite (plan + emitter snapshots, merge, mutations)
docs/design.md   the design decisions, written before the code
```

Development: `pnpm test` · `pnpm lint` · `pnpm typecheck` · `pnpm build`.

## License

[MIT](LICENSE)
