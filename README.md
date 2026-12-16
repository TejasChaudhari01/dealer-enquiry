# Tejas Pramod Chaudhari
Dealership inquiry CLI
Given a dealership homepage URL, this tool:

Finds the new-vehicle inventory page
Opens a vehicle details page (or the vehicle’s inquiry form on the inventory card)
Submits a test lead
Reports whether the site confirmed receipt
No hard-coded dealership/inventory/vehicle URLs. Zero LLM calls — Playwright heuristics only.

Setup
npm install

On Linux / GitHub Codespaces, Chromium also needs OS libraries (libatk, etc.):

npx playwright install --with-deps chromium
# if that needs root:
sudo npx playwright install-deps chromium

Uses system Google Chrome when available (channel: "chrome"). Bundled Chromium alone is often blocked by dealer CDNs (Akamai 403 / “Too many requests”).

Usage
node inquire.mjs https://www.example-dealer.com
node inquire.mjs https://www.example-dealer.com --headed
node inquire.mjs https://www.example-dealer.com --timeout=120000

Exit 0 = confirmation detected. Non-zero = blocked, incomplete, or unconfirmed.

JSON result includes status, confirmed, URLs for inventory/vehicle when found, and a confirmation snippet when available.

Status	Meaning
confirmed	Site acknowledged the lead (on-page thank-you or lead API success such as DealerOn /api/lead/save with leadId)
blocked	Bot protection / rate limit / captcha
inventory_not_found	Could not find new inventory
vehicle_not_found	Inventory found, no vehicle/VDP
form_not_found	Vehicle page found, no fillable lead form
no_confirmation	Submitted but no receipt detected
error	Unexpected failure

Test lead
First: Test · Last: Lead · Phone: 847-654-3210 · Email: test@gmail.com
ZIP: scraped from the dealership site when the form requires it
Blockers this tool works around
CDN / bot walls — Prefer real Chrome; detect 403/429 and “Too many requests” / “Access Denied” and report blocked instead of hanging.
JS-hydrated nav — Wait for anchors before scoring inventory links (dealer.com / DealerOn shells render late).
Hidden CTAs — Some “Confirm Availability” buttons are in the DOM but not Playwright-visible; click via DOM.
API-only confirmation — DealerOn often returns { leadId } from /api/lead/save with little/no thank-you copy; that counts as confirmed.
OEM payment portals — Skip SmartPath/Monogram “Personalize Payment” / trade links; prefer first-party VDPs or SRP lead forms.
