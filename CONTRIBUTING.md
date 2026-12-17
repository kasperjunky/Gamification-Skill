# Contributing

Thanks for helping improve the Gamification Engine! This is a small, deliberately
focused library — contributions that keep it tight and well-tested are very welcome.

## Development setup

There is **no `package.json`** (the plugin directory refuses lockfile-based installs
for non-verified orgs). The tests need no install; the typecheck needs two packages, which
go into the git-ignored `node_modules/`:

```bash
# behavior spec
npx tsx skills/gamification-engine/test.ts
# typecheck
npm install --prefix . --no-save --no-package-lock typescript @types/node
npx tsc -p tsconfig.json
```

Both must pass — CI runs the tests and typechecks everything, the Firestore adapters
included, on every push to `main` and every pull request. No
build step is required; the engine is plain TypeScript consumed from source.

The skill's source lives under **`skills/gamification-engine/`** (`src/`, `references/`,
`examples/`, `test.ts`); the `src/...` paths below are relative to that folder.

> The Firestore adapters (`src/adapters/firestore*.ts`) need `firebase` / `firebase-admin`,
> so the default typecheck leaves them out. To include them, as CI does, add those two
> packages to the install command and run `npx tsc -p tsconfig.all.json`.

## Architecture in one minute

The engine is a **pure reducer over a stream of events** plus a thin persistence
wrapper. Understanding this split is most of what you need:

- `src/engine.ts` — `applyEvent(state, event, config, now)` is pure (no I/O). The
  `GamificationEngine` class wraps it with a storage adapter.
- `src/rules.ts` — level curve, badge-condition evaluation, tracker progress.
- `src/streak.ts` — timezone day-math and streak advance/reset.
- `src/validate.ts` — static config checks (`validateConfig`).
- `src/adapters/*` — persistence. The contract is two methods; see
  [writing-an-adapter.md](skills/gamification-engine/references/writing-an-adapter.md).

Two invariants to preserve:

1. **`applyEvent` stays pure and deterministic** — no `Date.now()`, no I/O, no
   randomness inside it. Time comes in as `now`/`event.at`.
2. **`update` must be an atomic read-modify-write.** Idempotency (`once` awards,
   `eventId` replay dedup) depends on it. Don't add an adapter that does a plain
   `load()` then `save()`.

## Adding functionality

- **New reward mechanic** (leaderboards, quests, currency): follow the same
  reducer-over-events pattern — add config types, handle them in `applyEvent`,
  extend `AppliedAward`. Don't push game logic into app code.
- **New storage backend**: implement `StorageAdapter`. Prefer extending
  `OptimisticAdapter` if your store lacks interactive transactions. Add a
  concurrency test (fire the same `once`/`eventId` event twice via `Promise.all`
  and assert it applies once).
- **New config field**: add a check to `validateConfig` so mistakes fail loudly.

Every behavioral change needs a matching check in `test.ts` (the file is a plain
assertion script — copy an existing block). Keep new code in the style of the
surrounding code: same naming, comment density, and idioms.

## Ethical design

This library makes it easy to build streaks and points, which slide into dark
patterns. Please read [ethical-design.md](skills/gamification-engine/references/ethical-design.md)
before adding a mechanic that pressures users (loss framing, fake urgency,
manufactured scarcity). Contributions that add manipulative defaults will be asked
to change.

## Pull requests

1. Fork and branch from `main`.
2. Make the change **plus tests**; run the tests and the typecheck above.
3. Keep the diff focused — one logical change per PR.
4. Open the PR with a clear description of the behavior change and why.

By contributing you agree your contributions are licensed under the repository's
[MIT license](LICENSE).
