# Kob AI Provider — v1.25.0

## Quick connection

1. Create a fresh Kob AI API key. Revoke any key that was visible in an earlier screenshot or chat.
2. Paste the key into the AI Code Chat quick-key field. Keys beginning with `kob_` are detected automatically.
3. The provider Base URL is `https://kob-ai.dev/v1`.
4. The app reads the live `/v1/models` catalog and presents up to ten recommended text models.
5. The chat model selector separates flagship models from coding/reasoning specialists and fast/economy choices. Other IDs may still be typed manually.

## Flagship models prioritized

When the signed-in Kob account returns these exact IDs, the shortlist prioritizes them in this order:

1. `anthropic/claude-opus-5.5`
2. `openai/gpt-6.1-sol-pro`
3. `anthropic/claude-sonnet-5.5`
4. `openai/gpt-6.1-terra-pro`
5. `openai/gpt-6-luna-pro`
6. `deepseek-v4-pro:0813` (or another returned DeepSeek V4 Pro ID)
7. `glm-5.2`

After those, the shortlist includes available code-specialist models such as Kimi Code / Kimi K3 Pro and Qwen Coder, followed by other reasoning-capable models. The exact returned account catalog remains authoritative: a missing model is not fabricated or inserted.

## Default model behavior

For a newly connected Kob key, the app prefers Claude Sonnet 5.5 when available, then GPT-6.1 Terra Pro, DeepSeek V4 Pro, GLM 5.2, and code-specialist fallbacks. This avoids silently selecting Opus as the default while keeping Opus immediately available in the model selector. Selecting another model in the chat header remains remembered.

## API compatibility and request usage

The app uses the existing OpenAI-compatible transport:

- `GET /v1/models` to read the account catalog
- `POST /v1/chat/completions` for chat and streamed Agent responses
- `Authorization: Bearer <API key>` authentication

Pasting a key performs one catalog lookup. The app skips a paid Chat Completion ping during setup. The first actual chat or Agent run is the first generation request. Pressing “Load Models” again manually performs another catalog lookup.

## Security and limits

API keys are stored encrypted on the server using the app's existing settings store. The browser receives only `hasKey` and the last four characters. Never paste keys into chat or include them in uploaded ZIP files. If a key is visible in a screenshot, revoke it and create a new one.

Offline tests cover the model IDs visible in the supplied screenshots, model ranking and defaults. A live Kob generation request still needs to be verified with a fresh user key after deployment.
