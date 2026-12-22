# FirstSale

FirstSale is an AI sales platform for small businesses. It helps an owner find customers and make the first sale. The app runs in the browser and has a small API on the server.

Main features:

- Products: save a product, upload an image, and let AI write the description, selling points, pricing idea and page text.
- Leads: keep a small CRM with lead status, deal value, notes and follow-up dates.
- Campaigns: AI builds a sales plan with a landing page, promo texts and follow-up messages.
- Public pages: each published product or campaign gets a public link with a lead form.
- AI sales agent: a chat widget and a WhatsApp webhook answer customer questions and save leads.
- Plans: Free, Starter (€19), Growth (€49) and Business (€99) per month, paid with Stripe.
- Email login: a one-time code sent by email opens the same workspace on another device. A paid plan is linked to the email used at checkout.
- GDPR: export all data as JSON and delete all data from the Billing page.
- Languages: English and Spanish.

## Run locally

You need Node.js 18 or newer. The app has no dependencies, so there is no `npm install` step.

```bash
node server.js
```

Open http://localhost:3000.

The local server stores data in `data/db.json` and images in `data/uploads/`. Both are ignored by git.

Without any secrets the app starts, but AI, payments and email login are off. The site shows a note for each feature that is off.

On the hosted version the same code runs in `worker.js` on a Cloudflare Worker. Data goes to D1 (`env.DB`) and images go to R2 (`env.FILES`). `freebuff-site.json` is the deploy manifest.

## Server secrets

The local server reads these from the environment. On Cloudflare, set them as Worker secrets or environment variables.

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

The price in Stripe must match the plan price and must be a monthly recurring EUR price. The app checks this before it starts a checkout.

Required for email login (Resend):

| Name | What it does |
| --- | --- |
| `RESEND_API_KEY` | Resend API key. Without it, email login is off. |
| `EMAIL_FROM` | Optional. Sender address, e.g. `FirstSale <login@your-domain.com>`. Default uses the Resend test sender. |

Optional:

| Name | What it does |
| --- | --- |
| `LICENSE_SECRET` | Secret used to sign account tokens and login codes and to encrypt integration credentials. Set your own long random value in production. |
| `WHATSAPP_VERIFY_TOKEN` | Token for the WhatsApp webhook check at `/api/whatsapp/webhook`. |
| `WHATSAPP_APP_SECRET` | Meta app secret. The webhook checks the signature of each call when this is set. |
| `PORT` | Local server port. Default: `3000`. |
| `FIRSTSALE_DATA_FILE` | Local path of the JSON data file. |
| `FIRSTSALE_UPLOADS_DIR` | Local path of the uploads folder. |

Never commit secrets to this repository. Use environment variables or the hosting panel.
