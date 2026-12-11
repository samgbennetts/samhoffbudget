# SamHoffBudget

A shared household budget app for Sam and Sarah. It covers expenses and income, monthly budgets, bills and recurring payments, reports with CSV import/export, and an optional daily import of payments from Tatra banka (or any Slovak bank). You can also photograph receipts, and Slovak or Czech receipts come back translated into English.

It runs on Cloudflare: the **Worker** serves the app, **D1** stores the data, and **Workers AI** reads receipts. Bank payments come in read-only through **Enable Banking**, a licensed open-banking service. It needs no build step and no npm packages to run.

## Already done in your Cloudflare account

- D1 database **`samhoffbudget`** has been created (ID `59a884ee-eee4-466a-9be3-9472608e5b2e`, Eastern Europe). Its tables (including the bank tables) and 16 starter categories are already set up.
- `wrangler.jsonc` already points to this database.

> Deploy with the **same Cloudflare account** that holds this database.

## Deploy with GitHub auto-deploy (one-time setup, about 10 minutes)

### 1. Put the code on GitHub
1. On github.com, click **New repository**. Name it `samhoffbudget` and make it **Private**. Leave README, .gitignore and licence unticked.
2. On the empty repo page, click **uploading an existing file**. Drag in **everything inside** the unzipped `samhoffbudget` folder (the `public`, `src` and `test` folders plus all the files). Then click **Commit changes**.
   *(Or from a terminal: `git init && git add . && git commit -m "SamHoffBudget" && git branch -M main && git remote add origin https://github.com/YOUR-NAME/samhoffbudget.git && git push -u origin main`)*

### 2. Connect it to Cloudflare
1. Go to dash.cloudflare.com and open **Workers & Pages**. Click **Create**, then **Import a repository**.
2. Connect your GitHub account when asked, and allow access to the `samhoffbudget` repo.
3. Pick the repo. Keep the defaults: project name `samhoffbudget`, build command empty, deploy command `npx wrangler deploy`. Then click **Deploy**.
4. When it finishes, you get a URL like `https://samhoffbudget.<your-subdomain>.workers.dev`.

From now on, **every change pushed to `main` deploys automatically.**

### 3. Add the setup code (secret)
1. In the Worker, open **Settings**, then **Variables and Secrets**, then **Add**.
2. Choose type **Secret**, name it `SETUP_CODE`, and set the value to a long phrase only you two know. Save. Keep it somewhere safe: it's also how you reset a forgotten password.

### 4. Create your accounts
1. Open the Worker URL. You'll see **Welcome to SamHoffBudget**.
2. Enter the setup code, then usernames and passwords for Sam and Sarah. Click **Create accounts**.
3. Sign in. The setup screen locks itself once the accounts exist, so it can't be used again.
4. On each phone, open the URL in Safari or Chrome and choose **Add to Home Screen**. It then opens like an app.

## Connect Tatra banka (optional, about 15 minutes)

Do this after the app is live, because you need its web address.

### 1. Create a free Enable Banking app
1. Sign up at **enablebanking.com** and open the Control Panel.
2. Go to **API applications** and add a new application:
   - Environment: **Production**
   - Name: `SamHoffBudget`
   - Redirect URL: `https://samhoffbudget.<your-subdomain>.workers.dev/api/bank/callback`. The app's **⚙️ Settings → Bank connection** screen shows the exact address to copy.
   - Privacy and terms links: use your app's address. They aren't checked for personal use.
3. Save. Enable Banking gives you an **application ID** and a **private key file** (`.pem`). Keep the key file private: anyone holding it, together with an approval, can read your bank data.

### 2. Link your Tatra banka account in Enable Banking
On your new application, choose **Link accounts**, pick **Tatra banka**, and approve on Tatra banka's own login page. The free plan only lets the app read accounts linked this way. Sarah links her account here too, if she wants hers included.

### 3. Add two secrets in Cloudflare
In the Worker, go to **Settings**, then **Variables and Secrets**, then **Add**. Choose type **Secret** for both:
- `EB_APP_ID`: the application ID
- `EB_PRIVATE_KEY`: open the `.pem` file in a text editor and paste **everything**, including the `-----BEGIN` and `-----END` lines

### 4. Connect in the app
Open **⚙️ Settings → 🏦 Bank connection**, pick **Tatra banka** and tap **Connect**. Approve on Tatra banka's page and you come back to SamHoffBudget. The first sync brings in the last 90 days.

### How bank sync behaves
- **Read-only.** The app can see payments but can't move money.
- **Daily.** It syncs every morning at about 06:15, and **⟳ Sync now** syncs straight away. Only booked payments come in; pending card payments wait until they're booked.
- **No doubles.** If you already added a payment by hand or scanned its receipt (same amount, within 4 days), the bank payment is linked to that entry instead of added again.
- **Categories learn.** A payment to a shop you've categorised before gets the same category. Anything new shows up on Home as **"bank payments need a category"**: tap it, pick a category and save.
- **Reconnect every few months.** EU rules limit how long one approval lasts. The Bank screen shows the end date and says when to reconnect.
- To stop syncing, tap **Disconnect**. Payments already imported stay.

## Using it

| Screen | What it does |
|---|---|
| **Home** | Income, spending and balance for the month, budget left, bills due in the next 14 days, a 6-month chart and recent entries |
| **Entries** | Every entry by day, with search. Tap an entry to edit or delete it. Shows who added each one |
| **＋ Add** | Expense or income, amount, category, date, shop and note. **📷 Scan a receipt** fills these in for you |
| **Bills** | Rent, energy, phone, subscriptions and insurance, weekly to yearly. **Paid** logs the expense and moves the due date on. **Skip** just moves the date on |
| **Reports** | 3, 6 or 12 months: totals, savings, chart, spending by category. **Export CSV** opens in Excel. **Import CSV** brings in data from HomeBudget or your bank |
| **⚙️ Settings** | Bank connection, categories, monthly budget limits, change password, sign out |

### Receipt scanning
- The phone shrinks the photo before uploading it. The photo is kept with the entry, and you can tap the thumbnail to see it full size.
- The AI reads the shop name, the date and the total (it looks for SPOLU, CELKOM or K ÚHRADE). It also guesses a category, translates each item into English and pre-fills the form. **Always check the amount before saving.** Faded or crumpled receipts can be misread.
- The first scan automatically accepts Meta's licence for the Llama 3.2 Vision model, which Cloudflare requires once.
- To use a different vision model, change `RECEIPT_MODEL` in `wrangler.jsonc`.

### Moving your data over from HomeBudget
1. In HomeBudget, export your expenses and income to CSV.
2. In SamHoffBudget, go to **Reports**, then **Import CSV**.

The import needs at least `date` and `amount` columns. It also understands `category`, `payee`/`description`, `note` and `type`. Dates can be `2026-12-31` or `31.12.2026`, and decimal commas work. Categories it doesn't know are created automatically.

## Costs
On Cloudflare's free plan, Workers, D1 and Workers AI each have a free daily allowance. Enable Banking is free for reading accounts you've linked yourself. Two people's budget and a few receipt scans a day should stay well inside it. You can check usage in the Cloudflare dashboard.

## Developer notes
- `src/bank.js` handles Enable Banking: signed requests, the connect flow, the daily sync (cron in `wrangler.jsonc`), duplicate matching and category learning.
- `src/worker.js` is the API (`/api/*`). It handles login with PBKDF2 password hashes and an HttpOnly session cookie, and blocks cross-site writes.
- `public/` holds the screens: plain HTML, CSS and JavaScript, with no framework.
- `schema.sql` is the database schema and is safe to re-run: `npx wrangler d1 execute samhoffbudget --remote --file=schema.sql`.
- `npm test` runs end-to-end tests using Node's built-in SQLite, a fake AI and a fake bank (needs Node 22+).
- `migrations/` holds the change already applied to your database for the bank feature, kept for reference.
- `npx wrangler dev` runs the app locally. Put `SETUP_CODE=something` in a `.dev.vars` file first.
- Amounts are stored in cents, and the currency is EUR.
- Forgot a password? On the sign-in screen, tap **Forgot password?** and enter the `SETUP_CODE` secret, the username and a new password. If you've forgotten the setup code too, set a new value for the secret in Cloudflare first.
