# Self-host Crossdesk on Cloudflare

Crossdesk lets Claude Cowork send a task to a paired ChatGPT Work chat and receive the answer in the originating turn. In the other direction, Work saves the task for the next Cowork turn. [한국어 설치 안내](../README.md)

## Set up and test

Before starting, look for **Add custom MCP server** under **Plugins → +** in ChatGPT web and **Add custom connector** under **Customize → Connectors → + Add** in Claude. If an option is missing, check that your account can add custom connectors in that app. Work also needs permission to create automations.

If both apps already have your Crossdesk connector, go to step 4. If you have your private connector URL, go to step 3.

### 1. Make a key for your server

This key acts as the password both apps use to reach your server. Make it once and keep the same value for both apps.

1. On Windows or Mac, open the [Bitwarden password generator](https://bitwarden.com/password-generator/) in a new tab. Select **Password** and set **Characters** to `48`.
2. Turn on **A-Z**, **a-z** and **0-9**. Turn off special characters and choose **Copy password**.
3. Create a login item named `Crossdesk` in your password manager. The password manager built into your browser or device works too. Paste the key in the password field and save it. You will copy it from there for Cloudflare and both apps. [Saving an item in Bitwarden](https://bitwarden.com/help/managing-items/)

<details>
<summary>Generate the key with one command in Mac Terminal</summary>

As an alternative to the browser generator, paste this line into **Terminal** and press Return.

```sh
openssl rand -hex 24 | tr -d '\n' | pbcopy
```

The command copies the key silently. Press ⌘V in the password field of your `Crossdesk` entry and save it.

</details>

### 2. Create your server on Cloudflare

The button below creates a small server (a **Worker**) in your Cloudflare account. It relays requests and replies even when your computer is off.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/Chanjun-kim/crossdesk/tree/main/cloudflare-worker)

1. Sign in to Cloudflare and connect GitHub or GitLab. The installer copies the project to your account and uses that copy to deploy the server.
2. Choose an unused Worker name. Paste the **48-character key you saved** into the **`BRIDGE_TOKEN`** field and select **Deploy**.
3. If the installer skipped the key field, open **Workers & Pages → your new Worker → Settings → Variables and Secrets → Add** after deployment. Set **Type** to `Secret`, **Variable name** to `BRIDGE_TOKEN` and **Value** to your saved key. Select **Deploy**.
4. Under **Settings → Domains & Routes**, find the address ending in `.workers.dev`. Opening this base address by itself should show **Not Found**. If you see **BRIDGE_TOKEN secret is not configured or invalid**, check the name and value in **Variables and Secrets**.

### 3. Add the same private connector URL to both apps

Build the URL in each app’s connector URL field. Paste your server address starting with `https://`, remove any trailing slash, type `/mcp/`, then paste the saved key with no spaces. The complete address contains your secret. Reuse your private connector URL if you already have it. If one app already has the connector, add it only in the other app.

- In **ChatGPT web**, open **Plugins → + → Add custom MCP server**. Name it `Crossdesk`, enter the full URL under **Connection** and set authentication to **None**. Review the notice, select **Create as a plugin** and install it if prompted. [ChatGPT connection guide](https://help.openai.com/en/articles/12584461-connecting-custom-mcp-servers-in-chatgpt)
- In **Claude**, open **Customize → Connectors → + Add → Add custom connector**. Use the name `Crossdesk`, the same URL and **No sign-in**. Enable Crossdesk under **+ → Connectors** in your Cowork chat. [Claude connection guide](https://support.claude.com/en/articles/11175166-get-started-with-custom-connectors-using-remote-mcp)

### 4. Pair two chats and check the first reply

1. In **Cowork**, ask “Use Crossdesk to give me a code to work with GPT.” This short code pairs the chats. Keep the 48-character server key out of chat.
2. Select `@Crossdesk` in the intended **Work chat** and send the connection prompt Cowork gave you. Ask **Cowork** whether Work has an active subscription. Once Cowork confirms that Work is subscribed, you're ready. If Work has only joined, ask that same **Work chat** to receive Cowork requests automatically.
3. In **Cowork**, ask “Have GPT multiply 47 by 13 and include the words maple pencil.” Verify that the request ran automatically in **the Work chat you paired** and that **maple pencil** and **611** appeared in **the Cowork turn where you asked**.

### Optional private file transfers without Drive (experimental)

Text-only installs can skip this section. To use files, enable R2 on your Cloudflare account and create a dedicated private bucket. Leave public access disabled. Add an object lifecycle rule deleting the prefix `crossdesk-files/` after one day, so objects can also expire if the Worker is removed. In your deployment copy of [wrangler.jsonc](wrangler.jsonc), uncomment `r2_buckets`, set `bucket_name` to that bucket, keep the binding name `FILES`, and redeploy. Refresh the connector's tool list if an existing chat cannot see `prepare_bridge_file`. [Enable R2](https://developers.cloudflare.com/r2/get-started/) · [Object lifecycle rules](https://developers.cloudflare.com/r2/buckets/object-lifecycles/)

Attach the [sample DOCX](../examples/inventory-review.docx) in Cowork and ask GPT to change Draft to Reviewed while preserving the table and comment. Open the revision returned in the originating chat. Both file runtimes need permission to read the file and send binary requests to your Worker host. Live host compatibility must be checked in your chats. Private Drive and existing accessible shared-file links remain available.

## Data and access

The Worker handles MCP requests. Its SQLite-backed Durable Object stores pairing state, webhook signing material, message bodies and replies. By default, a body is available for up to one hour. A peer read shortens that to at most 15 more minutes. An alarm cleans up expired data. Chat history, Drive files, provider logs and backups have separate retention settings. Usage is billed to your Cloudflare account. [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) · [Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing/)

With file transfer enabled, R2 temporarily holds each exact original or revision. SQLite keeps its name, size, hash and access metadata. Each transfer reserves up to 4 MiB, with eight slots per case and 128 per deployment, including unfinished transfers. Access expires one hour after reservation. The cleanup alarm deletes expired objects and metadata. The bucket lifecycle rule provides independent object cleanup. Download links are bearer credentials until expiry. Keep them within the intended chats and avoid recording file URLs in access logs. Save revisions before expiry. [R2 pricing](https://developers.cloudflare.com/r2/pricing/)

The deployment configuration keeps a chat pair for 30 days after its last Crossdesk activity. Sending a task or checking its status restarts that period. Automatic Work subscription renewals do not extend it. To apply the new window to an older deployment, set `CASE_IDLE_SECONDS` to `2592000` in your Worker configuration and redeploy. If a pairing has already expired, pair the same chats again with a fresh code. [Worker configuration](wrangler.jsonc)

Use one deployment per person. With the default `ALLOW_CODE_RECOVERY=true`, anyone with the connector URL and a valid case code can recover either chat's role. Keep both private. Rotating the connector key immediately invalidates existing temporary file URLs. To rotate the URL, set a new `BRIDGE_TOKEN`, update both connectors, and check the Work subscription again.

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

For a local Worker, copy [.dev.vars.example](.dev.vars.example) to `.dev.vars`, set a local-only key and run `npm run dev`.

### Wrangler and the Cloudflare CLI

Crossdesk ships with [wrangler.jsonc](wrangler.jsonc). From `cloudflare-worker/`, sign in with `npx wrangler login` and confirm the account with `npx wrangler whoami`.

- **First deployment from the terminal.** Choose an unused Worker name in your configuration, run `npm run deploy`, then set the key from step 1 with `npx wrangler secret put BRIDGE_TOKEN`.
- **Updating an existing Worker.** Use your deployment's configuration with the existing Worker name, routes, and `VAULT` Durable Object that holds chat pairings. If you enabled private files, check that `FILES` points to your existing R2 bucket. The repository template leaves R2 disabled. Run `npx wrangler deploy --dry-run` to inspect the bindings, then `npm run deploy`. If your configuration lives elsewhere, pass `--config <path>` to Wrangler for both commands (use `npm run deploy -- --config <path>` for the second).

Cloudflare recommends its newer CLI, `cf`, for new and existing projects. You can use it alongside Wrangler for account tasks such as listing R2 buckets with `cf r2 buckets list`. It has its own sign-in command, `cf auth login`. [Cloudflare CLI overview](https://developers.cloudflare.com/cf/)

To switch project builds and deployments to `cf`, start with `cf migrate --dry-run` in the directory containing your deployment's Wrangler configuration. When ready, run `cf migrate` and review the generated `cloudflare.config.ts`, including any Durable Object migration steps it flags. Check the same `VAULT` and optional `FILES` bindings, then run `cf build` and `cf deploy --dry-run` before your first deployment with `cf`. [Cloudflare's Wrangler migration guide](https://developers.cloudflare.com/cf/wrangler/)
