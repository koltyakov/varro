# Primary model router for OpenCode v2.4.3

Select model A in the picker. When OpenCode resolves a `primary` request for A, this server plugin returns model B and its configured reasoning variant. The assistant message records B; the session keeps A. Tool continuations use the same rule. The plugin leaves other models, providers, and request kinds alone.

## Enable it in a test project

Copy this directory to `plugins/primary-model-router` in a disposable v2 project. Add the following entry to that project's `opencode.jsonc`. No package install or build is needed. Keep the entry out of configs shared with v1; Varro does not load this example by default.

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "./plugins/primary-model-router",
      "options": {
        "providerID": "openai",
        "fromModel": "gpt-6-luna-fast",
        "toModel": "gpt-6-sol",
        "variant": "high"
      }
    }
  ]
}
```

Use model IDs from the same provider in your catalog, without the provider prefix. `variant` must be a variant of **B**. OpenCode reports a resolution error if B or its variant is unavailable. Remove the plugin entry to return to normal routing.

## Verify the picker and the reply

1. Open the test project in OpenCode v2.4.3. In a new session, explicitly select GPT-6 Luna Fast and its `low` variant. Send `Reply with OK.` and wait for the reply.
2. Reopen the picker in that session. It should still show Luna Fast with `low` selected.
3. Use **Copy session ID** in the command palette. In a terminal connected to the same test server and profile, run the following with that ID. If using an explicit test server, pass the same `--server` URL to both commands.

   ```sh
   SESSION_ID='paste-the-copied-id-here'
   opencode api get "/api/session/$SESSION_ID"
   opencode api get "/api/session/$SESSION_ID/message?type=assistant&order=desc&limit=1"
   ```

   The first response's `data.model` should contain `openai`, `gpt-6-luna-fast`, and `low`. The second response's `data[0].model` should contain `openai`, `gpt-6-sol`, and `high`. Use the recorded model fields as evidence; the text of the reply cannot identify the serving model.

From the Varro root, run the hook checks and the released-server check with:

```sh
npm run test -- scripts/primary-model-router.test.mjs
VARRO_OPENCODE_TEST_BINARY=/absolute/path/to/opencode \
  VARRO_OPENCODE_TEST_VERSION=2.4.3 \
  npm run test -- src/extension/opencode-v2.integration.test.ts -t 'routes a primary request'
```

The released-server test uses a loopback provider and a disposable database. It checks the model and reasoning effort on the wire, the variant on the assistant message, the saved session selection, and a separate `generate` request.

## Decide once per task (design only)

The [resolve hook](https://opencode.ai/docs/build/plugins/server/#model-resolve) gets `sessionID`, `agent`, `kind`, and `model`. It has neither the prompt nor a task ID. Decide would choose a model for an existing worker; worker selection stays with the caller that launches it.

1. **Choose at submission.** The task dispatcher has the prompt and knows whether this is a new task or a steer for the current task. Give the new task a stable ID, such as its opening user message ID. Call Decide with the prompt and the allowed same-provider model/variant pairs. Save the validated choice by `(sessionID, taskID)` and carry the task ID in admission metadata. Deduplicate concurrent submissions and reuse the saved choice on retry. If Decide times out or returns an invalid choice, record “use the selected model” for that task, so continuations don't retry the judge. A plugin-only design could use the `prompt` hook, but admission can race or be retried; it is not an exactly-once billing boundary.
2. **Activate on delivery.** Keep queued choices pending. The owner of the turn boundary must set the active task when OpenCode promotes its opening prompt, before the first primary resolution. In v2.4.3 [promotion precedes model loading](https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/session/runner/llm.ts#L195-L225). A plugin can reconcile the tagged, **delivered** user message from session history on first resolution; relying only on an asynchronous `session.inbox.delivered` listener would race that request. A steer during a task keeps its task ID. A cancelled queue item never becomes active.
3. **Reuse on each primary resolution.** Look up the active task's choice, check that the source model and provider still match, and set `event.model`. No judge call belongs here. Keep the task ID across tool calls, retries, compaction, and plugin reloads; the original prompt can disappear from the compacted context.
4. **Retire the matching task.** The runner knows whether a [completed step needs a continuation](https://github.com/anomalyco/opencode/blob/v2.4.3/packages/core/src/session/runner/llm.ts#L338-L347). Track final completion, terminal failure, or cancellation in the task owner; a tool result or a resumable interruption is not completion. Clear the active entry only if its task ID still matches. Consecutive queued turns can run without a session-idle event. If the dispatcher cannot observe that boundary reliably, serialize dispatch per session or expose the turn boundary from the runner before enabling task routing.

For example, if T1 is waiting for a tool when T2 is queued, store T2's choice under T2. T1's next primary request still reads T1's choice. Only delivery of T2's opening prompt activates T2, even if no idle event separated them.
