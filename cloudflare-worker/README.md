# Self-host Crossdesk on Cloudflare

One deployment pairs your own ChatGPT Work and Claude Cowork chats. Cowork can wake a subscribed Work chat and receive its reply. When Work sends a task to Cowork, continue in the paired Cowork chat using the prompt Work returns.

## Deploy

You need a Cloudflare account with Workers and SQLite-backed Durable Objects, a ChatGPT account with access to custom MCP connections and Work event automations, and a Claude account with Cowork and remote connectors. Use a private connector in each app. Both apps also need access to private Google Drive storage for the attachment workflow.

1. Generate a new secret in your password manager, for example 48 random letters and digits. Save it there. The Worker accepts at least 32 characters from letters, digits, underscore and hyphen. Generate a distinct secret for each deployment.
2. Use the button below. Select your account, create the Worker, and supply the secret as `BRIDGE_TOKEN`. If the setup wizard skips the secret, add it as a **Secret** under the Worker's **Settings → Variables and Secrets** and deploy the change. The configuration provisions the SQLite Durable Object and its binding. [Cloudflare Deploy buttons](https://developers.cloudflare.com/workers/platform/deploy-buttons/)
3. Copy the Worker's HTTPS URL from Cloudflare. The default format is `https://<worker>.<your-subdomain>.workers.dev`. Append `/mcp/<BRIDGE_TOKEN>` and substitute your saved secret. Use the complete URL only in the two private connector settings. A custom domain is optional.
4. Register the connectors and pair the chats as described below.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

### Deploy from a full clone

From the root of your clone, use a supported Node.js LTS release and npm. The first deploy creates the Worker in your selected account. Until the secret is set, it returns HTTP 503. Enter the saved secret at Wrangler’s interactive prompt.

```sh
cd cloudflare-worker
npm ci
npx wrangler login
npx wrangler whoami
npx wrangler deploy
npx wrangler secret put BRIDGE_TOKEN
```

Pick an unused Worker name in your account before deploying. Change `name` in your copy of [wrangler.jsonc](wrangler.jsonc) if needed. Keep configuration changes there so subsequent deploys apply them. Your account bears its Cloudflare usage. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

## Connect the chats

- **ChatGPT.** In Plugins, add a custom HTTPS MCP server named `Crossdesk`, use the complete private URL and select no additional authentication. Review the discovered tools. Keep access personal. Use a Work chat that can create an event automation. The Worker supplies the role guide over MCP. The matching [Work skill](../plugins/chat-bridge-work/skills/chat-bridge-work/SKILL.md) is also included. [OpenAI connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt) · [MCP Events](https://developers.openai.com/plugins/build/mcp-events)
- **Claude Cowork.** Add a private remote connector named `Crossdesk` with the same URL and enable the [Cowork skill](../plugins/chat-bridge-cowork/skills/chat-bridge-cowork/SKILL.md) for the chat. To package it for personal skill upload, run `git archive --format=zip --output=../chat-bridge-cowork.zip HEAD:plugins/chat-bridge-cowork/skills` in a full clone. [Claude connection guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
- **Pair and test.** In Cowork, ask “Give me a code to work with GPT.” Paste its connection prompt into the intended Work chat. In Cowork, ask whether Work has an active subscription. Once active, try “Ask GPT to multiply 47 by 13 and bring back the answer.” Look for 611 in the originating turn and a matching task in Work. To check renewal, keep the same chats and automation, wait more than one hour, and repeat with a new question. Check the subscription expiry advanced and that the second answer arrived.
- **Documents.** Connect Google Drive in both apps with access to the same private files. Upload the [fictional DOCX](../examples/inventory-review.docx) in Cowork and ask GPT to change the review status from Draft to Reviewed and check the table and comment. Cowork's instructions call for verifying the uploaded bytes and restricted access before sharing the link. Work creates a separate revision and returns the private link. A joint review uses one revision. Explicitly requesting independent versions produces two. An unavailable connector, file or write permission can block this workflow.

## Data and access

| Component | What it does |
| --- | --- |
| Worker | Exposes the remote MCP endpoint, checks the private URL, handles tool calls and signs webhook deliveries. Your computer can be offline. |
| SQLite-backed Durable Object | Keeps pairing and subscription state, signing material, queued requests and replies so the chats can operate at different times. Each deployment uses its own storage. |
| Durable Object alarm | Purges expired bodies and inactive case state. Continuing past expiry requires a renewal request from ChatGPT; verify renewal with the one-hour check above. |
| Google Drive | Holds original files and revisions under your Google permissions. Crossdesk relays the private link and edit brief. |

The defaults in [wrangler.jsonc](wrangler.jsonc) give a message body up to one hour. A peer read shortens that to at most 15 more minutes. The default idle-case window is 24 hours. Activity can extend a case beyond that window. Provider backups, Cloudflare logs, app conversation histories and documents saved on Drive have separate retention settings. Treat request URLs in logs and screenshots as secrets.

A deployment is intended for **one person**. The private URL grants access to the connector. With `ALLOW_CODE_RECOVERY=true`, someone who has that URL and a valid case code can recover either chat's role in that case. Keep both private. Set the option to `false` to disable recovery by code. A chat that loses those credentials may then need a new pairing. To rotate a disclosed URL, generate a fresh secret, use `wrangler secret put BRIDGE_TOKEN`, update the private URL in both connectors and check the Work subscription and a new round trip. Rotation changes the endpoint and preserves the Durable Object's stored data.

## Local verification

Use a **full clone** for development. The parity check reads the sibling `plugins/` directory. From `cloudflare-worker/`:

```sh
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

The suite uses a local Workers runtime, SQLite and simulated webhook callbacks. It checks pairing, signed event delivery, scoped replies, retries, retention and agreement between the server's guides and the distributed skills. For interactive local development, copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`, set a fresh local-only secret and run `npm run dev`.

If setup fails, HTTP 503 means the Worker secret is missing or invalid. HTTP 404 on the host root is expected. HTTP 404 during connector discovery calls for checking the full URL. If Cowork can send a message but Work does not start, check the Work subscription for that case in the paired chat. If only document requests fail, check the original file and private Drive access in each app.
