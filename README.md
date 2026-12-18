# Nova AI

A chat website where people can talk to Claude and GPT models, pay $40/month for Pro or $100/month for Max, and use **Nova 1.0**, the site's own 3D modeling AI.

## What's included

- **Landing page** with features, pricing and FAQ, and a chat screen that works on phones.
- **Nova 1.0** (Pro and Max): the site's own 3D modeling system. See [Nova 1.0](#nova-10) below.
- **Model picker**: 6 Claude models (Fable 5.2, Opus 5.5, Opus 5, Sonnet 5.5, Sonnet 5, Haiku 5.5) and 4 GPT models (GPT-6.3 Astra, 6.2 Sol, 6.1 Terra, 6 Luna). To add or move a model, edit one line in `src/models.js`.
- **Free plan**: Claude Sonnet 5.5, Sonnet 5 and Haiku 5.5, GPT-6.1 Terra and GPT-6 Luna. 20 messages a day.
- **Pro plan ($40/month)**: adds Nova 1.0, Claude Opus 5.5, Opus 5 and GPT-6.2 Sol. 300 messages a day.
- **Max plan ($100/month)**: adds Claude Fable 5.2 and GPT-6.3 Astra, the strongest models. 500 messages a day.
- Payment runs through Stripe's checkout page. Customers switch plans in **Settings → Change plan** (the old plan ends and unused days are credited) and cancel in **Settings → Manage billing**. Prices and limits are settings in `.env`.
- **5 free messages to any AI**: every account can send 5 messages to any model, even Max ones like Claude Fable 5.2, GPT-6.3 Astra and Nova 1.0. Each one comes back 24 hours after it's used (setting `ANY_MODEL_DAILY`).
- **Owner account**: set `OWNER_EMAIL` and `OWNER_PASSWORD` in the host's settings. That login gets every AI with no daily limit. The password lives only in those settings, never in the code.
- **Bring your own key**: a user can paste their own Anthropic or OpenAI **API key** in Settings. That provider's models are then unlocked with no daily limit, and the provider bills the user directly.
- **3D (Blender) mode**: the user describes an object or scene, and the AI writes a Blender Python script that builds it. A **Download Blender script** button saves the `.py` file. In Blender, open **Scripting → New**, paste or open the file, and click **Run Script**.
- Accounts, saved chat history, and streaming replies.

## Nova 1.0

Nova 1.0 is built for 3D modeling. It is **not a model trained from scratch**: it runs on Anthropic's Claude (Claude Opus 5.5 by default, setting `NOVA_MODEL`), and the site's FAQ says so. What makes it a modeling specialist is everything around the model, in `src/nova/`:

1. **Expert instructions** (`prompt.js`): real-world sizes, exact part placement, a modeling toolkit, and the Blender API differences between 4.2 and 5.x, all checked against Blender 5.3.
2. **A helper toolkit** (`helpers.py`): tested functions for boxes, cylinders, roofs and other profiles, materials from hex colors, bevels, holes, camera and lights. Nova writes one line (`from nova_helpers import *`) and the server inserts the toolkit, so replies are faster and cheaper, and the script people download still works on its own.
3. **Real testing** (`blender_runner.py`, `blender.js`): every script runs in a real copy of Blender on the server. If Blender reports an error, Nova gets the exact error and fixes it (up to 2 tries).
4. **Visual self-review** (`engine.js`): Nova looks at renders from four sides, plus automatic checks for floating parts, parts below the ground and wrong scale, and improves the model if something's wrong.
5. **Results**: the user gets the tested script, a rendered preview, a 3D view they can turn with a finger, and a `.glb` file that opens in Blender and most 3D apps.

**Safety**: scripts are code written by an AI, so they never run with access to the site's secrets. Each test runs as a separate locked-down Linux user (`nova-sandbox`) with an empty environment, in a fresh folder, with a time limit, behind a guard that blocks networking, other programs and outside files. In tests, a deliberately malicious script couldn't read the API keys, the database or the app's files, couldn't write files and couldn't reach the network.

**Running it**: the `Dockerfile` installs Blender (the `bpy` Python module) and creates the sandbox user, and Render builds it automatically. Without Blender (for example `npm start` on your own computer), Nova still writes scripts and the reply says they weren't tested.

## Setup (about 20 minutes)

1. Install [Node.js](https://nodejs.org) 20 or newer.
2. In this folder run `npm install`.
3. Copy `.env.example` to `.env` and fill it in:
   - `APP_SECRET`: run `node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"` and paste the result.
   - `ANTHROPIC_API_KEY`: from https://console.anthropic.com → API Keys (you add credit there).
   - `OPENAI_API_KEY`: from https://platform.openai.com → API keys.
   - Stripe keys: see below.
4. Run `npm start` and open http://localhost:3000

## Getting paid (Stripe → your bank or Cash App)

1. Create an account at https://stripe.com and complete identity verification.
2. **Dashboard → Developers → API keys**: copy the *Secret key* into `STRIPE_SECRET_KEY`.
3. **Developers → Webhooks → Add endpoint**:
   - URL: `https://YOUR-DOMAIN/api/stripe/webhook`
   - Events: `checkout.session.completed`, `customer.subscription.updated`, `customer.subscription.deleted`
   - Copy the *Signing secret* into `STRIPE_WEBHOOK_SECRET`.
4. **Settings → Customer portal**: turn it on so subscribers can cancel or update their card.
5. **Settings → Payouts**: add where the money goes.
   - **Cash App**: in Cash App, tap the **Money** tab and find your *account and routing number*, then enter them in Stripe as a bank account. Many people get Stripe payouts this way, but check with Cash App and Stripe that it works for your account. A normal bank account always works.

Stripe keeps about 2.9% + 30¢ of each payment. The rest goes to your payout account on a regular schedule.

Test first with Stripe's **test mode** keys and the test card `4242 4242 4242 4242`. To test webhooks on your own computer, use the [Stripe CLI](https://docs.stripe.com/stripe-cli): `stripe listen --forward-to localhost:3000/api/stripe/webhook`.

## Putting it online (getting your website link)

The easiest way is Render, using the included `render.yaml`:

1. Put this folder in a GitHub repository.
2. Sign up at https://render.com, choose **New → Blueprint**, and pick the repository.
3. Fill in the values it asks for (your API keys and Stripe keys, plus `OWNER_EMAIL` and `OWNER_PASSWORD` for your own unlimited login). Render creates `APP_SECRET` for you.
4. When it finishes, Render gives you a link like `https://nova-ai.onrender.com`. Put that link in `APP_URL` and in your Stripe webhook URL.
5. Optional: connect your own domain name (like `novaai.com`) in Render's **Settings → Custom Domains**.

Render builds the site from the `Dockerfile`, which includes Blender for Nova 1.0, so the first build takes a few minutes. The blueprint picks Render's **Standard** plan (2 GB of memory) because Blender needs memory; it costs more than Starter, so check render.com/pricing. The Starter plan (512 MB) can work for small models but may run out of memory on big ones (a simple model used about 250 MB in testing).

Any other host that runs Docker works too (Railway, Fly.io, a VPS). Set the same values from `.env` there. The database is a single SQLite file, so the host needs a persistent disk mounted at `/var/data`.

## Design preview

`preview/` holds a version of the front end with a fake backend (sample replies, payments off), for showing the design without a server. Rebuild it after changing `public/` with `node preview/build-preview.mjs`.

## Costs to watch

You pay Anthropic and OpenAI for every message sent with **your** keys. Free users now get Claude Sonnet 5.5, which costs about 20 times more per message than Haiku, so busy free users cost you real money. Nova 1.0 makes several Claude Opus 5.5 calls per message (design, fixes, a review with four pictures), roughly $0.20 to $0.60 each, so each Nova message counts as 3 messages toward the daily limit (`NOVA_USAGE_COST`). One Pro user who sends 300 long messages a day to Opus could cost more than $40 a month, and one Max user who sends 500 a day to Fable 5.2 or GPT-6.3 Astra (the most expensive models) could cost far more than $100. Adjust `MAX_DAILY_LIMIT` too. Adjust `PRO_DAILY_LIMIT`, `FREE_DAILY_LIMIT`, and which models are marked `"pro"` in `src/models.js`, and check your usage dashboards on both platforms.

## Before launch

- Add a Terms of Service and a Privacy Policy page. Payment processors and the AI providers' terms expect them.
- Follow the [Anthropic usage policy](https://www.anthropic.com/legal/aup) and [OpenAI usage policies](https://openai.com/policies/usage-policies). Don't present the site as being run by Anthropic or OpenAI.
- Add rate limiting on login (for example `express-rate-limit`) before you get real traffic.
