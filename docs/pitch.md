# iLoveMail — how to pitch it to ChatGPT, Gemini and Microsoft

Goal: iLoveMail is the email tool inside an AI assistant. A user says "send this to 300 customers".
The assistant calls our MCP tools. First 50 emails are free, then $1 per 1,000 emails.

This note records the routes, what each platform allows us to charge, the pricing math, and
the text to send. Facts come from the platform docs listed at the end (checked December 2026).

---

## 1. The one rule that shapes the plan

**You cannot charge for a digital email service inside ChatGPT.** OpenAI's app guidelines
allow commerce only for physical goods. An app may not start a new subscription or link to a
checkout page for digital features. Apps can sign a user in to an account the user already pays
for, and use what that account already includes.

So the order is:

| Platform | What we can do | Can we charge there? |
| --- | --- | --- |
| ChatGPT | List the app free. User brings their own mail account or provider key, or uses the free 50. | No, not for digital service |
| Google Workspace Marketplace | Paid listing is allowed (free, trial, paid, or free with paid features). Google handles billing. | Yes |
| Microsoft Commercial Marketplace | Transactable SaaS offer. Microsoft handles billing. | Yes |
| Any assistant that connects a custom MCP server | We bill on our own site | Yes, on our site |

In short: **ChatGPT is the shop window. Google and Microsoft are the tills.**

Do not plan revenue from ChatGPT in-chat payments. Plan it from the paid listings and from
users who buy credit packs on our own site after they used the free 50.

---

## 2. What each platform asks for

### ChatGPT (OpenAI Apps SDK)

1. Verify identity: individual or business.
2. Create a draft app in the Platform submission portal and upload a ZIP package.
3. Connect the MCP server: a **production HTTPS endpoint**, domain-verification challenge,
   and a passing tool scan.
4. Provide listing URLs: product site, support page, privacy policy, terms.
5. Provide **five positive and three negative test cases** and a demo recording a reviewer can watch.
6. Pass review. Status shows in the portal, feedback comes by email.

Two build tasks fall out of this:

- The portal's connection form supports **no authentication, OAuth, or mixed**. It has no
  API-key flow. This is done: the Worker is its own OAuth 2.1 server, with discovery at
  `/.well-known/oauth-protected-resource`, dynamic client registration, PKCE consent behind the
  owner password, and refresh tokens. Nothing in the product uses a shared API key.
- A reviewer will send a **real email**. Our demo runs in simulated mode, so we need a live
  sending identity (verified domain or a mailbox) for the review build.

### Google

- **Connected Apps Platform** (preview): MCP-based apps for Gemini and Search. Apply for
  access, build in the Connected Console, send for review, publish. No pricing policy found,
  so treat it as reach, not revenue.
- **Workspace Marketplace**: the paid route. Build the add-on, configure it in the Marketplace
  SDK, create the listing, submit for review. Paid listings are supported.
- **Gemini Enterprise**: an admin registers our MCP server as a custom data store. This is an
  enterprise sale, not an app-store listing.
- **Gemini CLI**: the extension gallery indexes public GitHub repos with the
  `gemini-cli-extension` topic and a `gemini-extension.json` at the root. Cheap reach, no fee.

### Microsoft

- **Copilot Studio**: connect the MCP server with the wizard or a custom connector.
- **Certification**: public connectors and MCP servers go through Microsoft review in Partner Center.
- **Commercial Marketplace**: publish an agent or connector with a **transactable SaaS offer**.
  Microsoft bills the customer and pays us. This is the cleanest path to real revenue.
  BYOL (bring your own licence) is the alternative.

---

## 3. Price and margin

The ask: **50 free emails per account, then $1 per 1,000 emails** — $0.001 per email.

Cost side:

- Sending over the user's own mailbox costs us nothing.
- Resend free tier: 100 a day, 3,000 a month. Paid: about $20 for 50,000 — about $0.0004 each.
- So $0.001 each leaves a margin, but only at volume. One card payment per $1 order does not work:
  a typical card fee is 2.9% + $0.30, which takes about a third of a dollar.
- Fix: sell **prepaid credit packs**, minimum $5 (5,000 emails). Keep "$1 per 1,000" as the
  headline price inside the pack. Never charge per email or per $1.

Free tier rules, to stop abuse:

- 50 free emails, once per verified account, not per month.
- Free sends only to the user's own verified address, or through their own provider key.
- Hard limits: daily cap, rate limit per account, block on bounce rate above 5% and on
  complaint rate above 0.1%.
- Unsubscribe link in every send, suppression list that sticks, verified sending domain.
- Human confirmation before any send to more than 25 recipients. Assistants must not
  bulk-send without a click.

These rules are also the pitch. Reviewers reject email tools for spam risk before anything else.

---

## 4. The pitch itself

What a platform partner or reviewer asks, in order:

1. Does it work? -> show one real send, one template with variables, one scheduled follow-up.
2. Is it safe? -> confirmation before bulk send, caps, suppression, audit log of every send.
3. Will it spam? -> verified domains only, unsubscribe, complaint limits, no purchased lists.
4. Who is liable? -> clear terms: the sender owns the list and the content; we are the pipe.

Keep the pitch to four lines and one link:

> **iLoveMail sends real email from an AI assistant.**
> An agent writes, schedules and follows up through 11 MCP tools. Delivery goes through the
> user's own mailbox or a free provider tier, so it costs nothing to start: 50 emails free,
> then $1 per 1,000. Every send has an unsubscribe link, a suppression list and a full audit
> trail, and bulk sends need a human click.
> Live: https://ilovemail-d80ump.freebuff.site — Source: https://github.com/charank-dotcom/ilovemail

Do not pitch "an email app". Pitch **the missing write tool**: assistants can read mail, draft
mail and summarise mail, but they cannot send a real, deliverable, compliant message with
follow-ups. That gap is the product.

### Short message to a platform partner

Subject: Email sending for agents — MCP server, free tier, 50 sends

> Hi — iLoveMail is an open-source MCP server that lets an agent send and schedule real email.
> It has 11 tools: send one, send bulk, templates, contacts, sequences with delays, a queue with
> retries, a daily cap and an audit log.
>
> It is already live and reviewable: an HTTPS MCP endpoint plus a REST API on one Worker.
> Pricing is simple — 50 emails free, then $1 per 1,000.
>
> Abuse control is built in, not promised: verified sending domains, one-click unsubscribe, a
> suppression list that sticks, bounce and complaint limits, and a human confirmation step for
> bulk sends.
>
> I would like to list it in <platform> and, where you support it, sell it through your
> marketplace. I can send test credentials, five positive and three negative test cases, and a
> demo recording this week.
>
> Repo: https://github.com/charank-dotcom/ilovemail

Change one thing per platform: ChatGPT -> free listing and reach; Microsoft -> transactable
SaaS offer; Google -> Workspace Marketplace paid listing.

---

## 5. Order of work

1. Make one real send work on the live site (verified domain or mailbox). Nothing gets listed
   while the demo is simulated.
2. Keep the OAuth consent screen and the privacy page in step: say what a token can reach.
3. Write the four listing pages: product, support, privacy, terms. Say what we store and for
   how long.
4. Record the demo and write the 5 + 3 test cases.
5. Submit to ChatGPT (reach) and Microsoft Commercial Marketplace (revenue). Google next.
6. Add credit packs and prepaid balances only after a listing is approved. Do not build billing first.

---

## Sources (December 2026)

- OpenAI, submit an app — https://developers.openai.com/plugins/deploy/submission
- OpenAI, app review and MCP requirements — https://developers.openai.com/plugins/deploy/app-review
- OpenAI, plugin guidelines (commerce, data) — https://developers.openai.com/plugins/plugin-guidelines
- OpenAI, monetization and checkout — https://developers.openai.com/plugins/build/monetization
- Google, Connected Apps (MCP) — https://developers.google.com/connected-apps/mcp
- Google, publish Workspace Marketplace apps — https://developers.google.com/workspace/marketplace/how-to-publish
- Google, create a listing (paid options) — https://developers.google.com/workspace/marketplace/create-listing
- Microsoft, connect an MCP server in Copilot Studio — https://learn.microsoft.com/en-us/microsoft-copilot-studio/mcp-add-existing-server-to-agent
- Microsoft, monetize through Commercial Marketplace — https://learn.microsoft.com/en-us/partner-center/marketplace-offers/monetize-addins-through-microsoft-commercial-marketplace
