# FirstSale

FirstSale is an AI sales platform for small businesses. It helps an owner find customers and make the first sale. The app runs in the browser and has a small API on the server.

Main features:

- Products: save a product, upload an image, and let AI write the description, selling points, pricing idea and page text.
- Leads: keep a small CRM with lead status, deal value, notes and follow-up dates.
- Campaigns: AI builds a sales plan with a landing page, promo texts and follow-up messages.
- Public pages: each published product or campaign gets a public link with a lead form.
- AI sales agent: a chat widget and a WhatsApp webhook answer customer questions, use the product catalogue, capture leads, hand off to a person, and respect opt-out.
- Store sync: connect Shopify or WooCommerce, then sync real products and orders. Only paid orders count as verified revenue.
- Plans: Free, Starter (€19), Growth (€49) and Business (€99) per month, paid with Stripe.
- Accounts: server-issued sessions (expire after 30 days, revocable) and email login with a one-time code. A paid plan is linked to the email used at checkout.
- GDPR: export all data as JSON and delete the account and all its data from the Billing page. Deletion also cancels an active paid subscription.
- Languages: English and Spanish.

## Run locally

You need Node.js 18 or newer. The app has no dependencies, so there is no `npm install` step.

```bash
node server.js
```

Open http://localhost:3000.

Outside production the server starts without secrets, using a fixed local dev secret. AI, payments, email login and WhatsApp stay off until you add their secrets, and the site shows a note for each feature that is off.

The local server stores data in `data/db.json` and images in `data/uploads/`. Both are ignored by git.

Run the automated checks:

```bash
npm test
```

The checks use mocked external services. They cover sessions, email login, plan limits, Stripe checkout and webhooks, account deletion, WhatsApp signature and opt-out, public forms, SSRF protection and store sync. They do not touch real payments, real stores or real messages.

On the hosted version the same code runs in `worker.js` on a Cloudflare Worker. Data goes to D1 (`env.DB`) and images go to R2 (`env.FILES`). `freebuff-site.json` is the deploy manifest.

## Server secrets

The local server reads these from the environment. On Cloudflare, set them as Worker secrets or environment variables.

Required in production:

| Name | What it does |
| --- | --- |
| `LICENSE_SECRET` | Signs login codes and encrypts integration credentials. Must be at least 32 characters. The server refuses to start or returns a setup error without it. |

Optional for key rotation:

| Name | What it does |
| --- | --- |
| `LICENSE_SECRET_PREVIOUS` | Old secret, used only to read data encrypted with it. Set it during a rotation, then remove it after a migration or after the data is re-encrypted. |

To rotate `LICENSE_SECRET`: generate a new random value of 32+ characters, set `LICENSE_SECRET_PREVIOUS` to the old value and `LICENSE_SECRET` to the new value, deploy, then let users re-save integrations (or run a re-encrypt step) before removing `LICENSE_SECRET_PREVIOUS`. Existing sessions stay valid because session tokens are random and stored hashed, not signed. Pending login codes become invalid.

Required for AI features:

| Name | What it does |
| --- | --- |
| `AI_API_KEY` | Key for an OpenAI-compatible chat API. Without it, AI features are off. |
| `AI_BASE_URL` | Optional. API base address. Default: `https://api.openai.com/v1`. |
| `AI_MODEL` | Optional. Model name. Default: `gpt-4o-mini`. |

Required for payments (Stripe):

| Name | What it does |
| --- | --- |
| `STRIPE_SECRET_KEY` | Stripe secret key (`sk_test_...` or `sk_live_...`). |
| `STRIPE_WEBHOOK_SECRET` | Signing secret of the webhook (`whsec_...`). Point the webhook to `/api/stripe/webhook`. |
| `STRIPE_PRICE_STARTER` | Stripe price ID for Starter, €19 per month in EUR. |
| `STRIPE_PRICE_GROWTH` | Stripe price ID for Growth, €49 per month in EUR. |
| `STRIPE_PRICE_BUSINESS` | Stripe price ID for Business, €99 per month in EUR. |
| `APP_URL` | Public address of the site, e.g. `https://your-domain.com`. Used for checkout return links. |

The price in Stripe must match the plan price and must be a monthly recurring EUR price. The app checks this before it starts a checkout. Stripe webhooks are checked by signature and handled once per event ID.

Required for email login (Resend):

| Name | What it does |
| --- | --- |
| `RESEND_API_KEY` | Resend API key. Without it, email login is off. |
| `EMAIL_FROM` | Optional. Sender address, e.g. `FirstSale <login@your-domain.com>`. Default uses the Resend test sender. |

Required for WhatsApp:

| Name | What it does |
| --- | --- |
| `WHATSAPP_VERIFY_TOKEN` | Token for the WhatsApp webhook check at `/api/whatsapp/webhook`. |
| `WHATSAPP_APP_SECRET` | Meta app secret. The webhook rejects every unsigned or badly signed call. Without it, WhatsApp is off. |

Optional:

| Name | What it does |
| --- | --- |
| `PORT` | Local server port. Default: `3000`. |
| `FIRSTSALE_DATA_FILE` | Local path of the JSON data file. |
| `FIRSTSALE_UPLOADS_DIR` | Local path of the uploads folder. |
| `NODE_ENV` | Set to `production` on a Node server. Then `LICENSE_SECRET` is required to start. |
| `TRUST_PROXY` | Set to `1` on a Node server only when a trusted reverse proxy (for example nginx or Cloudflare) sets the client IP. Without it, the Node server uses the socket address and ignores forwarded IP headers. The Worker always uses Cloudflare's `CF-Connecting-IP`. |

Never commit secrets to this repository. Use environment variables or the hosting panel.

## Integrations

- Shopify and WooCommerce: a successful connection test is required before sync. Sync reads every page of products and orders (Shopify cursor, WooCommerce page numbers), with a safety cap of 40 pages per list per sync; when the cap stops a sync, the result says so. Orders from earlier syncs are kept, so verified revenue history does not drop records. Products missing from a sync are kept but marked inactive. Paid orders add to verified revenue; pending, unpaid and refunded orders do not.
- WhatsApp: inbound messages are checked by signature and deduplicated by message ID. Customers can opt out (STOP / BAJA) and opt in again (START). Messages that ask for a person move the chat to "Needs a person" and the agent stops replying. Owners can send manual follow-ups. Failed sends are shown on the conversation.
- Instagram and Facebook: connection check only. Reading or sending messages and publishing posts are not available.

## Provider setup (test and sandbox accounts)

Add secrets only in the hosting panel (Sites → Secrets for the preview, or Worker secrets). Never commit them or paste them into chat.

### AI

1. Create an API key with the AI provider (OpenAI or any OpenAI-compatible chat API).
2. Set `AI_API_KEY`. Optionally set `AI_BASE_URL` and `AI_MODEL`.
3. Check `GET /api/config`: `aiConfigured` must be `true`.
4. Test: generate a product description, then open the AI Sales Agent page and send a test chat message.

### Email login (Resend)

1. Create a Resend account and add your sending domain.
2. Add the DNS records Resend shows (SPF and DKIM). Wait until the domain is verified.
3. Create an API key and set `RESEND_API_KEY` and `EMAIL_FROM` (for example `FirstSale <login@your-domain.com>`). Without a verified domain, use `onboarding@resend.dev` and send only to your own account email.
4. Check `GET /api/config`: `emailConfigured` must be `true`.
5. Test: request a login code, receive the email, sign in, sign out, and sign in again on a second browser.

### Payments (Stripe TEST mode)

1. In the Stripe dashboard (Test mode), create three products with monthly recurring EUR prices: Starter €19, Growth €49, Business €99.
2. Copy the three price IDs (`price_...`) and set `STRIPE_PRICE_STARTER`, `STRIPE_PRICE_GROWTH`, `STRIPE_PRICE_BUSINESS`.
3. Set `STRIPE_SECRET_KEY` (test key, `sk_test_...`) and `APP_URL` (the public site URL).
4. Add a webhook endpoint at `APP_URL/api/stripe/webhook`.
5. Subscribe to these events: `checkout.session.completed`, `checkout.session.async_payment_succeeded`, `customer.subscription.created`, `customer.subscription.updated`, `customer.subscription.deleted`, `invoice.payment_failed`, `invoice.payment_action_required`, `invoice.paid`, `invoice.payment_succeeded`.
6. Copy the webhook signing secret (`whsec_...`) and set `STRIPE_WEBHOOK_SECRET`.
7. Enable the Stripe billing portal for the account, so owners can change or cancel a plan.
8. Check `GET /api/config`: `paymentsConfigured` must be `true` and `planPrices` must show all three plans.
9. Test with Stripe test cards: checkout success, failed card, renewal (`invoice.paid`), plan change in the portal, and cancellation. The app reads the subscription status from Stripe on every page load, so the plan must drop to Free after cancellation.

### WhatsApp (Meta Cloud API test number)

1. In Meta for Developers, create a WhatsApp Business app and use the test phone number.
2. Copy the Phone number ID and create a permanent access token. Save them in the app on the Integrations page under WhatsApp.
3. Set `WHATSAPP_VERIFY_TOKEN` to a random string you create, and `WHATSAPP_APP_SECRET` to the app secret from Meta.
4. In Meta, set the webhook URL to `APP_URL/api/whatsapp/webhook` with the same verify token. Subscribe to the `messages` field.
5. Check `GET /api/config`: `whatsappConfigured` must be `true`. Click Test connection on the WhatsApp card.
6. Test with a test recipient number: send STOP (no reply after opt-out), START, a product question (AI reply), and "I want a person" (chat moves to Needs a person). Send one manual follow-up from the app.

### Shopify

1. In Shopify admin, create a custom app for the store with the `read_products` and `read_orders` scopes.
2. Install the app and copy the Admin API access token.
3. In FirstSale, open Integrations → Shopify. Enter the shop domain (`your-store.myshopify.com`) and the token, then click Test connection. Sync works only after a successful test.
4. Test with a development store: sync, change a product, remove a product, add an order, and sync again. Old orders stay; missing products are marked inactive.

### WooCommerce

1. In WooCommerce, open Settings → Advanced → REST API and add a read-only key for the store.
2. Copy the consumer key (`ck_...`) and secret (`cs_...`).
3. In FirstSale, open Integrations → WooCommerce. Enter the HTTPS store URL, key and secret, then click Test connection. Sync works only after a successful test.
4. Test on a staging store with more than 100 products and orders to check pagination, old order retention and duplicate prevention.

### Browser checks after deploy

1. Open the preview URL in a fresh browser profile.
2. Complete onboarding, save a product, add a lead, and confirm the free plan limits.
3. Open Plan & billing: check plan cards, Subscribe (when Stripe test keys are set), Manage subscription, Download my data and Delete my data.
4. With a paid test plan, connect each integration, test, sync, disconnect, reconnect and sync again.
5. Open the public product page, submit the lead form, and test the chat widget.

## Deploy and rollback

1. Save all required secrets in the hosting panel (or with `wrangler secret put` on Cloudflare). The Worker needs `DB` (D1), `FILES` (R2) and `ASSETS` bindings.
2. Deploy the code and check `GET /api/config`: `serverConfigured` must be `true`.
3. Rollback: redeploy the previous commit or worker version. Database data stays in D1/R2 and is not changed by a code rollback. Keep `LICENSE_SECRET_PREVIOUS` when rolling back across a secret rotation.
