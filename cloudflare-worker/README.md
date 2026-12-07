# Self-host Crossdesk on Cloudflare

Crossdesk lets Claude Cowork send a task to a paired ChatGPT Work chat and receive the answer in the originating turn. In the other direction, Work saves the task for the next Cowork turn. [한국어 설치 안내](../README.md)

## Set up and test

You need a private custom connector in each app and permission to create Work event automations. To get help, give an assistant this repository URL and ask it to walk you through setup. Enter secrets yourself in the provider settings.

1. **Prepare the server.** If you have a personal Crossdesk Worker, reuse its connector URL. Otherwise, generate 48 random letters and digits in your password manager. Use the button below with your Cloudflare and GitHub or GitLab accounts. Choose an unused Worker name and enter the saved key as `BRIDGE_TOKEN`. If the wizard skips that field, add it as a **Secret** under the Worker's **Settings → Variables and Secrets** and apply the change.

   [![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

2. **Connect both apps.** Enter `https://<worker>.<subdomain>.workers.dev/mcp/<BRIDGE_TOKEN>` only in the two private connectors, both named `Crossdesk`. Use your deployed host and saved key, with a single slash before `mcp`.
   - **ChatGPT web:** open **Plugins → + → Add custom MCP server**, select **None** for authentication, choose **Create as a plugin**, and install it if prompted. [ChatGPT connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
   - **Claude:** open **Customize → Connectors → + Add → Add custom connector**, choose **No sign-in**, then enable Crossdesk under **+ → Connectors** in your Cowork chat. [Claude connection guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)
3. **Pair the chats.** In Cowork, ask “Use Crossdesk to give me a code to work with GPT.” Select `@Crossdesk` in the intended Work chat and send the connection prompt Cowork gave you. Ask Cowork whether Work has an active subscription. If Work has only joined, ask that Work chat to receive Cowork requests automatically.
4. **Verify the first reply.** In Cowork, ask “Have GPT multiply 47 by 13 and include the words maple pencil.” Check that the task started automatically in Work and that **maple pencil** and **611** appeared in the original Cowork turn.

For document editing, connect Google Drive in both apps with access to the same private original and permission to save a revision. Try the [sample DOCX](../examples/inventory-review.docx) and ask GPT to change Draft to Reviewed while preserving the table and comment.

## Data and access

The Worker handles MCP requests. Its SQLite-backed Durable Object stores pairing state, webhook signing material, message bodies and replies. By default, a body is available for up to one hour. A peer read shortens that to at most 15 more minutes. An alarm cleans up expired data. The default idle-case window is 24 hours. Chat history, Drive files, provider logs and backups have separate retention settings. Usage is billed to your Cloudflare account. [Configuration](wrangler.jsonc) · [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

Use one deployment per person. With the default `ALLOW_CODE_RECOVERY=true`, anyone with the connector URL and a valid case code can recover either chat's role. Keep both private. To rotate the URL, set a new `BRIDGE_TOKEN`, update both connectors, and check the Work subscription again.

## Troubleshooting

- **Connection:** on the bare Worker URL, `Not Found` (404) is expected. A missing or invalid `BRIDGE_TOKEN` returns 503. If connector setup returns 404, check the full URL in its settings.
- **Later requests:** to verify renewal, wait more than an hour and check that the subscription expiry advanced before sending a new request in the same chats. If it expired, ask Work to subscribe again. An end-to-end first install and automatic renewal on a fresh account still need live verification.

## Local development

From `cloudflare-worker/` in a full clone, run:

```sh
npm ci
npm run typecheck
npm test
npx wrangler deploy --dry-run
```

For a local Worker, copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`, set a local-only key and run `npm run dev`. To deploy from the CLI, log in with `npx wrangler login`, check the account with `npx wrangler whoami`, choose an unused name in [wrangler.jsonc](wrangler.jsonc), run `npx wrangler deploy` and set the secret interactively with `npx wrangler secret put BRIDGE_TOKEN`.
