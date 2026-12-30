# Stateless helper generation

Text-based title fallback, commit-message generation, and dictation polishing first check the connected v2 server's
OpenAPI document for `/api/experimental/generate/text`, then
`/api/experimental/generate`. When available, Varro sends one prompt with the
selected provider, model, and variant, and validates the returned JSON before
applying it. This operation does not create a session. The same
`tryGenerateOneShot()` helper also serves follow-up suggestions, change
walkthroughs, titles of running shell commands, and background-process
classification; those callers have no helper-session fallback.

When the opening prompt includes images and the title is a placeholder or a
generic phrase like `Empty message`, `Check this`, or `Screenshot review`, Varro
asks the chat model to consider the images together with the caption in one request.
For a generic title, Varro checks only once and only if it saw the chat created
without a title. An explicit rename in Varro cancels that check.
V2 uses `/api/session/{sessionID}/generate` because stateless text generation cannot
see attachments. This reads the session context and counts toward session usage
without adding a message. V1 sends the opening inline images to a hidden helper
using the original model. Both paths respect `varro.chat.fallbackTitle`.

For title fallback, commit messages, and dictation polishing, the existing helper-session path remains
available on v1, when the operation is absent, and when the v2 base runner rejects
the exact selected model as unavailable (`400 Model unavailable`) or missing
(`404 Model not found`) before contacting its provider.
The isolated v2.0.15 fixture demonstrated this
rejection for a configured custom provider, including one in global configuration.
The fallback made exactly one provider request and cleaned up its helper session.

OpenCode v2.4 and later can reject a follow-up request while the base model
catalog is still loading. On either exact model lookup error above, Varro waits
up to five seconds for that model in the base catalog. If the server, model,
and source turn are still current, Varro resubmits the same request once under
the original cache claim and deadline. Only one request reaches the provider.

Provider errors, authentication failures, timeouts, malformed responses, and
cancellation do not trigger a second generation. Commit messages retain their
existing source fingerprint and draft checks. A generated title still applies
only if the destination session has its placeholder title.

The released-server fixture starts without warming the base catalog and checks
the provider request count and session list using a local fixture provider.

Run the focused contract checks with:

```sh
npm run test -- src/extension/one-shot-generation.test.ts src/extension/followup-service.test.ts src/extension/session-title-fallback.test.ts src/extension/commit-message-service.test.ts src/extension/dictation-polish-service.test.ts src/extension/opencode/v2/adapter.test.ts
VARRO_OPENCODE_TEST_BINARY=/path/to/opencode npm run test -- src/extension/opencode-v2.integration.test.ts
```
