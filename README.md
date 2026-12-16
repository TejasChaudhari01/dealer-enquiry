# Tejas Pramod Chaudhari
# Dealership inquiry CLI
A single-page digital résumé: experience, skills, education, and contact details, laid out for reading on a phone or a desktop and for printing to PDF.
Given a dealership homepage URL, this tool:
## Run locally
1. Finds the new-vehicle inventory page
2. Opens a vehicle details page (or the vehicle’s inquiry form on the inventory card)
3. Submits a test lead
4. Reports whether the site confirmed receipt
No hard-coded dealership/inventory/vehicle URLs. **Zero LLM calls** — Playwright heuristics only.
## Setup
```bash
npm install
npm run dev
npx playwright install --with-deps chromium
```
Open [http://127.0.0.1:43123](http://127.0.0.1:43123).
Uses system Google Chrome when available (`channel: "chrome"`). Headless Chromium alone is often blocked by dealer CDNs (Akamai 403 / “Too many requests”).
## Print
## Usage
Use the Print button on the page, or the browser print dialog, to save a PDF. Navigation and action buttons are omitted from the printed page.
```bash
node inquire.mjs https://www.example-dealer.com
node inquire.mjs https://www.example-dealer.com --headed
node inquire.mjs https://www.example-dealer.com --timeout=120000
```
Exit `0` = confirmation detected. Non-zero = blocked, incomplete, or unconfirmed.
JSON result includes `status`, `confirmed`, URLs for inventory/vehicle when found, and a confirmation snippet when available.
| Status | Meaning |
|--------|---------|
| `confirmed` | Site acknowledged the lead (on-page thank-you **or** lead API success such as DealerOn `/api/lead/save` with `leadId`) |
| `blocked` | Bot protection / rate limit / captcha |
| `inventory_not_found` | Could not find new inventory |
| `vehicle_not_found` | Inventory found, no vehicle/VDP |
| `form_not_found` | Vehicle page found, no fillable lead form |
| `no_confirmation` | Submitted but no receipt detected |
| `error` | Unexpected failure |
## Test lead
- First: Test · Last: Lead · Phone: 847-654-3210 · Email: test@gmail.com
- ZIP: scraped from the dealership site when the form requires it
## Blockers this tool works around
1. **CDN / bot walls** — Prefer real Chrome; detect 403/429 and “Too many requests” / “Access Denied” and report `blocked` instead of hanging.
2. **JS-hydrated nav** — Wait for anchors before scoring inventory links (dealer.com / DealerOn shells render late).
3. **Hidden CTAs** — Some “Confirm Availability” buttons are in the DOM but not Playwright-visible; click via DOM.
4. **API-only confirmation** — DealerOn often returns `{ leadId }` from `/api/lead/save` with little/no thank-you copy; that counts as confirmed.
5. **OEM payment portals** — Skip SmartPath/Monogram “Personalize Payment” / trade links; prefer first-party VDPs or SRP lead forms.
