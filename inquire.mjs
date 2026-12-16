#!/usr/bin/env node
/**
 * Dealership lead inquiry CLI.
 * Usage: node inquire.mjs <homepage-url> [--headed] [--timeout=90000]
 *
 * homepage → new inventory → vehicle details → test inquiry → report confirmation.
 * Zero LLM calls. Playwright only.
 */
import { chromium } from "playwright";

const LEAD = {
  firstName: "Test",
  lastName: "Lead",
  phone: "847-654-3210",
  email: "test@gmail.com",
};

const INVENTORY_TEXT =
  /^(new(\s+vehicles?|\s+inventory|\s+cars?|\s+trucks?)?|shop\s*(all\s*)?new|browse\s*new|search\s*new|view\s*all\s*new(\s+inventory)?|new\s+\d+|^\d+\s+new)/i;
const INVENTORY_HREF =
  /new[-_]?(vehicles?|inventory|cars?)|searchnew|\/new\/?(?:\?|$)|inventory\/new(?:\/|$|\?)|new-inventory|new_inventory|shop[-_]?new|type=new/i;
const VEHICLE_HREF =
  /(?:[?&]vin=)|\/inventory\/details|\/inventory\/(?:New|Used|Certified)[-_].{10,}|\/vdp\/|vehicle-details|for-sale|\/express\/|\/vehicle\/\d|\/new\/[^/]+\/20\d{2}|\/new-[\w+%-]*20\d{2}|\/collections\/.*\d{5,}/i;
const FORM_OPENERS =
  /confirm\s*availability|request\s*(more\s*)?(info|photos|information)|get\s*(e-?price|quote|offer)|check\s*availability|contact\s*(us|dealer)|inquire|i'?m\s*interested|ask\s*(a\s*)?question|send\s*message|check\s*availability/i;
const CONFIRM =
  /thank\s*you|thanks\s+for|we('ve| have)\s*received|submission\s*(was\s*)?successful|successfully\s*submitted|inquiry\s*(has\s*been\s*)?(received|sent)|we('ll| will)\s*(be\s*in\s*)?touch|we('ll| will)\s*contact\s*you|request\s*(has\s*been\s*)?(received|submitted)|your\s*message\s*has\s*been\s*sent|one\s*of\s*our\s*(sales\s*)?(associates|representatives)|successfully\s*sent/i;
const BLOCKED =
  /too\s*many\s*requests|access\s*denied|just\s*a\s*moment|attention\s*required|cloudflare|verify\s*you\s*are\s*human|enable\s*javascript\s*and\s*cookies|sorry,\s*you\s*have\s*been\s*blocked/i;

function parseArgs(argv) {
  const args = { url: null, headed: false, timeout: 90_000 };
  for (const a of argv.slice(2)) {
    if (a === "--headed") args.headed = true;
    else if (a.startsWith("--timeout=")) args.timeout = Number(a.slice(10)) || args.timeout;
    else if (!a.startsWith("-") && !args.url) args.url = a;
  }
  if (!args.url) {
    console.error("Usage: node inquire.mjs <homepage-url> [--headed] [--timeout=90000]");
    process.exit(2);
  }
  try {
    args.url = new URL(args.url).href;
  } catch {
    console.error("Invalid URL:", args.url);
    process.exit(2);
  }
  return args;
}

function report(result) {
  console.log(JSON.stringify(result, null, 2));
}

async function dismissNoise(page) {
  for (const sel of [
    "#onetrust-accept-btn-handler",
    ".osano-cm-accept-all",
    'button:has-text("Accept All")',
    'button:has-text("Accept")',
    'button:has-text("I Agree")',
    'button:has-text("Agree")',
    'button:has-text("Got it")',
    '[aria-label="Close"]',
  ]) {
    const el = page.locator(sel).first();
    if (await el.isVisible({ timeout: 300 }).catch(() => false)) {
      await el.click({ timeout: 800 }).catch(() => {});
    }
  }
}

async function waitForHydration(page, timeout = 25_000) {
  await page.waitForFunction(() => document.querySelectorAll("a[href]").length > 5, null, { timeout }).catch(() => {});
  await page.waitForTimeout(600);
}

function extractZip(text) {
  const m = String(text || "").match(/\b(\d{5})(?:-\d{4})?\b/);
  return m ? m[1] : null;
}

async function findZip(page) {
  const footer = await page.locator("footer, address, .footer, [itemprop='postalCode']").first().innerText().catch(() => "");
  return extractZip(footer) || extractZip(await page.locator("body").innerText().catch(() => ""));
}

async function pageBlocked(page) {
  const status = page._lastStatus;
  if (status === 403 || status === 429) return true;
  const title = await page.title().catch(() => "");
  const body = (await page.locator("body").innerText().catch(() => "")).slice(0, 500);
  return BLOCKED.test(`${title}\n${body}`);
}

async function goto(page, url) {
  const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60_000 });
  page._lastStatus = res?.status?.() ?? null;
  await waitForHydration(page);
  await dismissNoise(page);
  await page.waitForTimeout(400);
  return res;
}

async function scoreLinks(page, { preferHost } = {}) {
  return page.evaluate(
    ({ textReSource, hrefReSource, preferHost }) => {
      const textRe = new RegExp(textReSource, "i");
      const hrefRe = new RegExp(hrefReSource, "i");
      const out = [];
      for (const a of document.querySelectorAll("a[href]")) {
        const href = a.href || "";
        const raw = (a.getAttribute("href") || "").trim();
        if (!href.startsWith("http")) continue;
        if (/^(mailto:|tel:|javascript:)/i.test(raw) || raw === "#" || raw.startsWith("#")) continue;
        const text = (a.innerText || a.getAttribute("aria-label") || a.title || "").trim().replace(/\s+/g, " ");
        let score = 0;
        if (textRe.test(text)) score += 5;
        if (hrefRe.test(href)) score += 4;
        if (preferHost && href.includes(preferHost)) score += 2;
        if (/\/inventory\/new\/?$/i.test(href) || /\/new-inventory\/?(index\.htm)?$/i.test(href) || /\/new-vehicles\/?$/i.test(href))
          score += 6;
        if (/specials|featured|electric|hybrid|suv|truck|sedan/i.test(href) && !/\/inventory\/new\/?$/i.test(href)) score -= 3;
        if (/smartpath\./i.test(href) && /type=new|inventory/i.test(href)) score += 1;
        if (/used|certified|pre-?owned|service|parts|finance|about|career|blog|trade/i.test(text + href) && !/new/i.test(text + href))
          score -= 8;
        if (score > 0) out.push({ href, text: text.slice(0, 80), score });
      }
      out.sort((a, b) => b.score - a.score);
      const seen = new Set();
      return out.filter((x) => (seen.has(x.href) ? false : (seen.add(x.href), true))).slice(0, 15);
    },
    { textReSource: INVENTORY_TEXT.source, hrefReSource: INVENTORY_HREF.source, preferHost }
  );
}

async function findVehicleLinks(page) {
  return page.evaluate((hrefReSource) => {
    const hrefRe = new RegExp(hrefReSource, "i");
    const yearMake =
      /\b20(?:1[8-9]|2\d|3\d)\b.+\b(toyota|honda|ford|chevrolet|chevy|bmw|audi|nissan|kia|hyundai|subaru|mazda|jeep|ram|gmc|lexus|acura|volkswagen|vw|dodge|chrysler|buick|cadillac|mercedes|benz|porsche|volvo|infiniti|lincoln|genesis|mini|mitsubishi)\b/i;
    const out = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.href || "";
      const raw = (a.getAttribute("href") || "").trim();
      if (!href.startsWith("http")) continue;
      if (/^(mailto:|tel:|javascript:)/i.test(raw) || raw === "#" || raw.startsWith("#")) continue;
      if (href.split("#")[0] === location.href.split("#")[0]) continue;
      const text = (a.innerText || a.getAttribute("aria-label") || "").trim().replace(/\s+/g, " ");
      if (/skip to|view inventory|search|filter|compare|finance|service|parts/i.test(text)) continue;
      // Model browse pages are not VDPs (but /inventory/New-2027-Make-Model-VIN is)
      if (/\/inventory\/new-[a-z0-9_-]+\/?$/i.test(href) && !/[?&]vin=/i.test(href) && !/[A-HJ-NPR-Z0-9]{17}/i.test(href))
        continue;
      let score = 0;
      if (hrefRe.test(href)) score += 6;
      if (/[?&]vin=[A-HJ-NPR-Z0-9]{17}/i.test(href) || /[A-HJ-NPR-Z0-9]{17}/.test(href)) score += 8;
      if (yearMake.test(text)) score += 4;
      if (/details|vdp|for-sale|\/inventory\/New-/i.test(href)) score += 3;
      if (/\.(smartpath|monogram)\./i.test(href) && /vin=/i.test(href) && /\/details/i.test(href)) score += 3;
      // Prefer first-party dealer host over OEM portals when both exist
      try {
        if (new URL(href).host.endsWith(location.host.replace(/^www\./, "")) || new URL(href).host === location.host) score += 4;
      } catch {}
      // Payment / trade SmartPath deep-links are not usable lead VDPs.
      if (/trade=true|value your trade|customize your payments|personalize payment|estimate payments/i.test(text + " " + href))
        continue;
      if (score >= 6) out.push({ href, text: text.slice(0, 100), score });
    }
    out.sort((a, b) => b.score - a.score);
    const seen = new Set();
    return out.filter((x) => (seen.has(x.href) ? false : (seen.add(x.href), true))).slice(0, 20);
  }, VEHICLE_HREF.source);
}

async function openNewInventory(page, homepage) {
  await goto(page, homepage);
  if (await pageBlocked(page)) {
    return { ok: false, reason: "blocked", detail: "Homepage blocked (bot protection / rate limit)" };
  }

  const host = new URL(homepage).host.replace(/^www\./, "");
  const zip = await findZip(page);
  const candidates = await scoreLinks(page, { preferHost: host });

  for (const c of candidates) {
    try {
      await goto(page, c.href);
      if (await pageBlocked(page)) continue;
      await page
        .locator("body")
        .filter({ hasText: /\bVIN\b|Confirm Availability|Request More|vehicles?\s*found|\d+\s*Results/i })
        .first()
        .waitFor({ timeout: 12_000 })
        .catch(() => {});
      await page.waitForTimeout(800);
      const vehicles = await findVehicleLinks(page);
      const hasOpener = await page.locator("button, a").filter({ hasText: FORM_OPENERS }).first().isVisible().catch(() => false);
      const body = await page.locator("body").innerText().catch(() => "");
      const looksInventory = vehicles.length > 0 || hasOpener || /\bVIN\b|stock\s*#|vehicles?\s*found|\d+\s*results/i.test(body);
      if (looksInventory) return { ok: true, url: page.url(), zip, via: c };
    } catch {
      /* try next */
    }
  }

  // Homepage itself may list inventory
  if ((await findVehicleLinks(page)).length || (await page.getByRole("button", { name: FORM_OPENERS }).count()) > 0) {
    return { ok: true, url: page.url(), zip, via: { text: "homepage" } };
  }

  return {
    ok: false,
    reason: "inventory_not_found",
    detail: "Could not locate a new-vehicle inventory page",
    tried: candidates.slice(0, 5),
  };
}

async function openVehicle(page) {
  const inventoryUrl = page.url();

  // Wait for inventory cards to finish rendering.
  await page
    .locator("button, a, input[type='button']")
    .filter({ hasText: FORM_OPENERS })
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => {});

  // Fox/Dealer sites often embed per-VIN lead forms on the SRP. Prefer that when present —
  // navigating to OEM SmartPath payment portals usually fails lead submission.
  const openedSrp = await page
    .evaluate(() => {
      const btn =
        document.querySelector("button.srp-toggle-lead-form-btn") ||
        [...document.querySelectorAll("button, a, input[type='button']")].find((n) =>
          /confirm\s*availability|request\s*more\s*(info|photos)/i.test((n.innerText || n.value || "").replace(/\s+/g, " "))
        );
      if (!btn) return false;
      btn.scrollIntoView({ block: "center" });
      btn.click();
      return true;
    })
    .catch(() => false);
  if (openedSrp) {
    await page.waitForTimeout(1000);
    const lead = page.locator('[id^="lead_f_name"], input[placeholder*="First Name" i], input[placeholder*="First" i]').first();
    if (await lead.isVisible().catch(() => false)) {
      const id = (await lead.getAttribute("id").catch(() => "")) || "";
      return {
        ok: true,
        url: page.url(),
        title: "inventory-card-vehicle",
        viaOpener: true,
        vin: id.includes("__") ? id.split("__").pop() : null,
      };
    }
  }

  // Also accept SmartPath / VDP detail URLs that still include a VIN.
  const links = (await findVehicleLinks(page)).concat(
    await page.evaluate(() =>
      [...document.querySelectorAll("a[href*='vin=']")]
        .map((a) => ({ href: a.href, text: (a.innerText || "").trim().slice(0, 80), score: 7 }))
        .filter((x) => /[?&]vin=[A-HJ-NPR-Z0-9]{17}/i.test(x.href) && !/trade=true/i.test(x.href))
    )
  );
  for (const v of links.slice(0, 8)) {
    try {
      await goto(page, v.href);
      if (await pageBlocked(page)) continue;
      const hint = await page.locator("body").innerText().catch(() => "");
      const hasForm =
        (await page.locator('input[type="email"], input[placeholder*="Email" i], input[id^="lead_"]').count().catch(() => 0)) > 0 ||
        (await page.getByRole("button", { name: FORM_OPENERS }).count().catch(() => 0)) > 0;
      if (hasForm || /VIN|stock\s*#|msrp|request|contact|price|availability/i.test(hint)) {
        return { ok: true, url: page.url(), title: v.text || (await page.title()) };
      }
    } catch {
      /* next */
    }
  }

  if (!page.url().startsWith(inventoryUrl.split("#")[0])) {
    await goto(page, inventoryUrl).catch(() => {});
  }

  return { ok: false, reason: "vehicle_not_found", detail: "No vehicle detail page or vehicle inquiry opener found" };
}

async function fillLeadForm(page, zip) {
  const leadInputSel =
    'input[name="FirstName"], input[name*="email" i], input[id*="email" i], input[id*="EMAIL" i], input[id^="ePrice"], input[id^="dg-input"], input[id^="lead_"], input[id*="FIRST NAME" i], input[placeholder*="Email" i], input[placeholder*="First" i]';

  // Open form if still closed. Try several CTAs — some sites' "Confirm Availability"
  // is a payment widget while "Check Availability" opens the lead form.
  let sawLeadInputs = await page.locator(leadInputSel).first().isVisible().catch(() => false);
  if (!sawLeadInputs) {
    const clicked = await page
      .evaluate(() => {
        const patterns = [
          /confirmAvailabilityBtn|eprice|lead-action|srp-toggle-lead/i,
          /^check\s*availability$/i,
          /^confirm\s*availability$/i,
          /request\s*(more\s*)?(info|photos|information)/i,
          /get\s*(e-?price|quote)/i,
          /i'?m\s*interested/i,
        ];
        const nodes = [...document.querySelectorAll("button, a, input[type='button'], [role='button']")];
        const picked = [];
        for (const re of patterns) {
          for (const n of nodes) {
            const blob = `${n.className || ""} ${n.id || ""} ${(n.innerText || n.value || "").replace(/\s+/g, " ").trim()}`;
            if (re.test(blob) && !picked.includes(n)) picked.push(n);
          }
        }
        return picked.slice(0, 6).map((n, i) => {
          n.setAttribute("data-inq-opener", String(i));
          return i;
        });
      })
      .catch(() => []);

    for (const i of clicked || []) {
      const opener = page.locator(`[data-inq-opener="${i}"]`).first();
      await Promise.all([
        page.waitForURL(/monogram\.|smartpath\.|availability|eprice|lead/i, { timeout: 8000 }).catch(() => null),
        opener.evaluate((n) => n.click()).catch(() => {}),
      ]);
      await page.waitForTimeout(1500);
      await waitForHydration(page, 10_000);
      sawLeadInputs = await page.locator(leadInputSel).first().isVisible().catch(() => false);
      if (!sawLeadInputs) {
        // Monogram/DealerGrid sometimes mounts inputs without Playwright visibility.
        sawLeadInputs = (await page.locator(leadInputSel).count().catch(() => 0)) > 0;
      }
      if (sawLeadInputs) break;
    }
  }

  const matchers = {
    first: [/first\s*name/i, /fname/i, /f_name/i, /^first$/i, /given/i],
    last: [/last\s*name/i, /lname/i, /l_name/i, /^last$/i, /surname/i],
    email: [/e-?mail/i],
    phone: [/phone|mobile|cell|tel/i],
    zip: [/zip|postal/i],
    comments: [/comment|message|question|notes?|additional|request/i],
  };

  const frames = [page, ...page.frames().filter((f) => f !== page.mainFrame())];
  let filledAny = false;
  let formFrame = page;

  for (const frame of frames) {
    const inputs = frame.locator(
      'input:not([type="hidden"]):not([type="submit"]):not([type="button"]):not([type="checkbox"]):not([type="radio"]):not([type="search"]), textarea'
    );
    const n = await inputs.count().catch(() => 0);
    if (n < 2) continue;

    const used = new Set();
    const tryFill = async (keys, value) => {
      for (let i = 0; i < n; i++) {
        if (used.has(i)) continue;
        const el = inputs.nth(i);
        const visible = await el.isVisible().catch(() => false);
        const attached = (await el.count().catch(() => 0)) > 0;
        if (!visible && !attached) continue;
        // Skip clearly off-screen search boxes when we already have alternatives
        if (!visible) {
          const box = await el.boundingBox().catch(() => null);
          if (!box) {
            // still try unlabeled dealer forms that are in DOM
          }
        }
        const meta = await el.evaluate((node) => {
          const id = node.id || "";
          const name = node.getAttribute("name") || "";
          const placeholder = node.getAttribute("placeholder") || "";
          const aria = node.getAttribute("aria-label") || "";
          let label = "";
          if (id) {
            const lab = document.querySelector(`label[for="${CSS.escape(id)}"]`);
            if (lab) label = lab.innerText || "";
          }
          const parentLabel = node.closest("label");
          if (parentLabel) label += " " + (parentLabel.innerText || "");
          return { blob: `${label} ${name} ${id} ${placeholder} ${aria}`.toLowerCase() };
        });
        if (keys.some((re) => re.test(meta.blob))) {
          used.add(i);
          await el.click({ timeout: 1000, force: true }).catch(() => {});
          const ok = await el.fill(value, { force: true }).then(() => true).catch(() => false);
          if (!ok) {
            await el.evaluate((node, val) => {
              node.focus();
              node.value = val;
              node.dispatchEvent(new Event("input", { bubbles: true }));
              node.dispatchEvent(new Event("change", { bubbles: true }));
            }, value).catch(() => {});
          }
          return true;
        }
      }
      return false;
    };

    let f1 = await tryFill(matchers.first, LEAD.firstName);
    let f2 = await tryFill(matchers.last, LEAD.lastName);
    if (!f1 && !f2) await tryFill([/full\s*name|your\s*name|(^| )name$/i], `${LEAD.firstName} ${LEAD.lastName}`);
    let fe = await tryFill(matchers.email, LEAD.email);
    let fp = await tryFill(matchers.phone, LEAD.phone);
    if (zip) await tryFill(matchers.zip, zip);
    await tryFill(matchers.comments, "Test inquiry — please disregard.");

    // Label-less dealer forms (e.g. DealerGrid dg-input-N): fill by type order.
    if (!(f1 || f2 || fe || fp)) {
      const typed = await frame.evaluate(
        ({ lead, zipCode }) => {
          const nodes = [...document.querySelectorAll("input, textarea")].filter(
            (n) => n.offsetParent && !["hidden", "submit", "button", "checkbox", "radio", "search"].includes((n.type || "").toLowerCase())
          );
          const fill = (el, val) => {
            el.focus();
            el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          };
          const texts = nodes.filter((n) => (n.type || "text") === "text" && n.tagName === "INPUT");
          const email = nodes.find((n) => n.type === "email");
          const phone = nodes.find((n) => n.type === "tel");
          const area = nodes.find((n) => n.tagName === "TEXTAREA");
          let filled = 0;
          if (texts[0]) {
            fill(texts[0], lead.firstName);
            filled++;
          }
          if (texts[1]) {
            fill(texts[1], lead.lastName);
            filled++;
          }
          if (email) {
            fill(email, lead.email);
            filled++;
          }
          if (phone) {
            fill(phone, lead.phone);
            filled++;
          }
          // Remaining text often ZIP
          if (zipCode && texts[2]) {
            fill(texts[2], zipCode);
            filled++;
          }
          if (texts[3] && !phone) {
            fill(texts[3], lead.phone);
            filled++;
          }
          if (area) {
            fill(area, "Test inquiry — please disregard.");
            filled++;
          }
          return filled;
        },
        { lead: LEAD, zipCode: zip }
      );
      if (typed >= 3) {
        f1 = fe = fp = true;
      }
    }

    await frame
      .evaluate(() => {
        for (const c of document.querySelectorAll('input[type="checkbox"]')) {
          const blob = `${c.id} ${c.name} ${c.labels?.[0]?.innerText || ""} ${c.required}`;
          if (c.required || /agree|consent|privacy|terms|tcp|sms|disclaimer/i.test(blob)) {
            if (!c.checked) c.click();
          }
        }
      })
      .catch(() => {});

    if (f1 || f2 || fe || fp) {
      filledAny = true;
      formFrame = frame;
      break;
    }
  }

  if (!filledAny) {
    return { ok: false, reason: "form_not_found", detail: "Could not find a fillable lead/inquiry form on the vehicle page" };
  }

  // Watch for dealer lead APIs that confirm without visible thank-you copy (common on DealerOn).
  const apiHits = [];
  const onResp = async (res) => {
    try {
      const url = res.url();
      if (!/lead|inquiry|contact|eprice|gravity|form/i.test(url)) return;
      if (/google|facebook|analytics|tiktok|hotjar/i.test(url)) return;
      const status = res.status();
      let body = "";
      try {
        body = (await res.text()).slice(0, 500);
      } catch {
        /* ignore */
      }
      apiHits.push({ status, url: url.slice(0, 200), body });
    } catch {
      /* ignore */
    }
  };
  page.on("response", onResp);

  // Prefer submit controls inside the lead form that contains the email we filled.
  const leadForm = formFrame.locator("form").filter({
    has: formFrame.locator(
      'input[type="email"], input[name*="email" i], input[id*="email" i], input[placeholder*="Email" i], input[id^="lead_"], input[id^="ePrice"]'
    ),
  }).first();

  let submitted = false;
  // DealerOn ePrice modal
  if (await page.locator("#ePriceModalSubmitButton").count().catch(() => 0)) {
    await page.locator("#ePriceModalSubmitButton").evaluate((b) => b.click()).catch(() => {});
    submitted = true;
  }
  if (!submitted && (await leadForm.count().catch(() => 0))) {
    submitted = await leadForm
      .evaluate((f) => {
        const btn =
          f.querySelector(
            "input.leadForm--submit, #ePriceModalSubmitButton, input[type='button'], button[type='submit'], input[type='submit'], button"
          ) || f.querySelector("button");
        if (!btn) return false;
        btn.click();
        return true;
      })
      .catch(() => false);
  }
  if (!submitted) {
    submitted = await formFrame
      .evaluate(() => {
        const btn =
          document.querySelector("#ePriceModalSubmitButton, input.leadForm--submit") ||
          [...document.querySelectorAll("button, input[type='button'], input[type='submit']")].find((b) =>
            /^(submit|send|confirm availability|check availability)$/i.test((b.innerText || b.value || "").trim())
          );
        if (!btn) return false;
        btn.click();
        return true;
      })
      .catch(() => false);
  }
  if (!submitted) {
    await formFrame.locator("form").first().evaluate((f) => f.requestSubmit?.() || f.submit()).catch(() => {});
  }

  await page.waitForTimeout(4500);
  await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => {});
  page.off("response", onResp);

  const dialogText = await page.locator('[role="dialog"], .modal, .thank-you, .success, .alert-success, .lead-form').allInnerTexts().catch(() => []);
  const hay = `${await page.locator("body").innerText().catch(() => "")}\n${dialogText.join("\n")}`;

  if (CONFIRM.test(hay)) {
    return { ok: true, confirmed: true, confirmationSnippet: (hay.match(CONFIRM)?.[0] || "").slice(0, 80) };
  }

  const apiOk = apiHits.find(
    (h) =>
      h.status >= 200 &&
      h.status < 300 &&
      (/leadId|success["'\s:]*true|thank|submitted|received|inquiry/i.test(h.body) || /\/api\/lead\//i.test(h.url))
  );
  if (apiOk) {
    return {
      ok: true,
      confirmed: true,
      confirmationSnippet: `api:${apiOk.status} leadId ${(/leadId"\s*:\s*(\d+)/.exec(apiOk.body) || [])[1] || "ok"}`,
      via: "api",
    };
  }

  if (BLOCKED.test(hay) || (/captcha|recaptcha/i.test(hay) && !CONFIRM.test(hay))) {
    return { ok: false, reason: "blocked", detail: "Submission blocked (captcha / bot protection)", filled: true };
  }
  return {
    ok: false,
    reason: "no_confirmation",
    detail: "Form was filled and submitted, but no receipt confirmation was detected",
    filled: true,
    apiHits: apiHits.slice(0, 5),
  };
}

async function main() {
  const args = parseArgs(process.argv);

  // Prefer real Chrome when installed — headless Chromium is often blocked by dealer CDNs (Akamai 403).
  let browser;
  try {
    browser = await chromium.launch({
      channel: "chrome",
      headless: !args.headed,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  } catch {
    browser = await chromium.launch({
      headless: !args.headed,
      args: ["--disable-blink-features=AutomationControlled"],
    });
  }

  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36",
    viewport: { width: 1365, height: 900 },
    locale: "en-US",
  });
  await context.addInitScript(() => {
    Object.defineProperty(navigator, "webdriver", { get: () => undefined });
  });
  const page = await context.newPage();
  page.setDefaultTimeout(args.timeout);

  const result = { homepage: args.url, status: "failed", confirmed: false, steps: {} };

  try {
    const inv = await openNewInventory(page, args.url);
    result.steps.inventory = inv;
    result.zip = inv.zip || null;
    if (!inv.ok) {
      result.status = inv.reason || "failed";
      result.detail = inv.detail;
      report(result);
      return;
    }

    const veh = await openVehicle(page);
    result.steps.vehicle = veh;
    if (!veh.ok) {
      result.status = veh.reason || "failed";
      result.detail = veh.detail;
      report(result);
      return;
    }

    const sub = await fillLeadForm(page, result.zip);
    result.steps.submission = sub;
    result.vehicleUrl = veh.url;
    result.inventoryUrl = inv.url;
    if (sub.ok && sub.confirmed) {
      result.status = "confirmed";
      result.confirmed = true;
      result.confirmationSnippet = sub.confirmationSnippet;
    } else {
      result.status = sub.reason || "failed";
      result.detail = sub.detail;
      result.filled = !!sub.filled;
    }
  } catch (err) {
    result.status = "error";
    result.detail = String(err?.message || err);
  } finally {
    await browser.close().catch(() => {});
  }

  report(result);
  process.exit(result.confirmed ? 0 : 1);
}

main();
