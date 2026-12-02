# Saffron & Sage — Restaurant Order & Kitchen Automation

A complete restaurant ordering app on Node.js + Express with a file-based SQLite
database (`data/restaurant.db`). No Docker, no external database, no API keys.

## Run

```sh
npm install
npm start
```

Then open:

- Customer QR menu — http://127.0.0.1:3000/menu?table=T1
- Kitchen & counter dashboard — http://127.0.0.1:3000/kitchen
- Owner daily summary — http://127.0.0.1:3000/admin
- Integrations & automation — http://127.0.0.1:3000/settings

Change the table in the URL (`?table=T7`) to seat a guest elsewhere.

The database is created and seeded automatically on first run with 8 menu items
and 2 sample orders. Delete `data/restaurant.db` to start fresh.

## Sign in

The customer menu stays public — guests order from the QR link without an account.
The kitchen board, daily summary and settings are behind a PIN, so nobody on the café
network can change orders, prices or payment settings.

- **Owner PIN — `2468`** · kitchen board, menu manager, daily summary, settings
- **Staff PIN — `1357`** · kitchen board and order/payment updates only

Open http://127.0.0.1:3000/login and type either PIN — the role is detected from the
PIN, so there is nothing else to pick. Change the PINs by starting the server with
`OWNER_PIN` and/or `STAFF_PIN` (4 to 8 digits); the new PIN is applied on every start
and only a scrypt hash is stored in the database:

```sh
OWNER_PIN=9182 STAFF_PIN=4286 npm start
```

A session lasts 8 hours of inactivity and slides forward while staff keep working.
Set `SESSION_TIMEOUT_MINUTES` (5–1440) to change that. **Log out** in the header ends
the session immediately. After a timeout the pages send you back to `/login` and the
APIs answer `401` with `{ login: true }`.

## Pages

- **Menu** — category tabs, item quantities, sticky cart, checkout with optional
  name/WhatsApp consent and Cash/UPI choice, then a live status tracker
  (Pending → Preparing → Ready → Completed).
- **Sign in** — one PIN field; the role comes from the PIN.
- **Kitchen** (owner + staff) — live board of Pending/Preparing/Ready orders (updates
  over SSE, polled every 3s as a fallback), one-click status and payment actions, plus
  an owner-only Menu Manager to add items, edit prices and toggle availability.
- **Admin** (owner) — today's orders, revenue, cash vs UPI split, top-selling items and
  a one-click CSV export.
- **Settings** (owner) — optional outbound webhook (Google Apps Script / n8n) fired on new
  orders and payments marked Paid, WhatsApp Business Cloud API credentials with a
  Test Mode console, a live simulated WhatsApp inbox, and an automation log of
  every delivery attempt. WhatsApp messages are only sent to customers who gave a
  number and opted in.

## API

| Method | Path | Access | Purpose |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | public | Exchange a PIN for a session cookie |
| GET | `/api/auth/session` | signed in | Current role and expiry |
| POST | `/api/auth/logout` | signed in | End the session |
| GET | `/api/menu` | public | Categories and menu items |
| POST | `/api/menu` | owner | Add a menu item |
| PATCH | `/api/menu/:id` | owner | Edit price, name, category or availability |
| GET | `/api/orders` | owner, staff | Active orders (Pending/Preparing/Ready) |
| GET | `/api/orders/:id` | public | One order with items, for the tracker |
| POST | `/api/orders` | public | Place an order |
| PATCH | `/api/orders/:id` | owner, staff | Update status or payment status |
| GET | `/api/admin/summary` | owner | Today's KPIs and top items |
| GET | `/api/admin/export.csv` | owner | Daily CSV report |
| GET | `/api/settings` | owner | Integration settings, automation logs, simulated inbox |
| PATCH | `/api/settings` | owner | Save webhook URL, WhatsApp credentials or Test Mode |
| GET | `/api/events` | owner, staff | Server-Sent Events stream |

Owner-only pages redirect staff to `/kitchen?restricted=1`, and owner-only APIs answer
`403` for a staff session.
