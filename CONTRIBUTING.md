# Contributing

Thanks for helping out. Bug reports, fixes and new exporters or instrumentors are welcome.

## Setup

```bash
git clone https://github.com/rootiq-ai/genai-telemetry-js.git
cd genai-telemetry-js
npm install
npm test
```

## Before you open a pull request

- `npm run typecheck && npm run typecheck:examples && npm test && npm run build` passes
- New behaviour has a test. Exporters are tested against the local HTTP server in `test/helpers.ts`. Instrumentors are tested against the real SDK with its HTTP layer stubbed (see `test/instrumentation.test.ts`).
- Span field names stay snake_case and match the Python SDK, so both SDKs feed the same dashboards.

## Adding an instrumentor

1. Create `src/instrumentation/<framework>.ts` extending `BaseInstrumentor`.
2. Load the package with `loadModuleCopies(id, modules)` and patch methods with `this.wrapMethod(proto, "method", (orig) => observe(orig, {...}))`. Use `inSpan` for calls that contain other calls (chains, agents).
3. Register it in `src/instrumentation/auto.ts` and add tests.

## Releasing

1. `npm version <patch|minor|major>` (updates `src/version.ts` too)
2. `git push --follow-tags`
3. Publish a GitHub release for the tag. The release workflow publishes to npm.
