#!/usr/bin/env node
/**
 * Dealership lead inquiry CLI.
 * Usage: node inquire.mjs <homepage-url> [--headed] [--timeout=90000]
 *
 * homepage → new inventory → vehicle details → test inquiry → report confirmation.
 * Zero LLM calls. Playwright heuristics only — no hard-coded dealer URLs.
 */
import { chromium } from "playwright";

const LEAD = {
  firstName: "Test",
  lastName: "Lead",
  phone: "847-654-3210",
  email: "test@gmail.com",
};

/** Common new-inventory paths across Dealer.com / DealerOn / Fox / Team Velocity / etc. */
const INVENTORY_FALLBACKS = [
  "/new-inventory/index.htm",
  "/new-inventory/",
  "/new-inventory",
  "/inventory/new/",
  "/inventory/new",
  "/searchnew.aspx",
  "/new-vehicles/",
  "/new-vehicles",
  "/collections/new-inventory",
  "/inventory?type=new",
  "/new/",
  "/shop/new",
];

const INVENTORY_TEXT =
  /new\s*(vehicles?|inventory|cars?|trucks?)|shop\s*(all\s*)?new|browse\s*new|search\s*new|view\s*all\s*new|new\s+inventory|^\d+\s+new\b|^new\b/i;
const INVENTORY_HREF =
  /new[-_]?(vehicles?|inventory|cars?)|searchnew|\/new\/?(?:\?|$)|inventory\/new|new-inventory|new_inventory|shop[-_]?new|type=new|car_condition.*New|filters=.*New/i;
const VEHICLE_HREF =
  /(?:[?&]vin=)|\/viewdetails\/|\/inventory\/details|\/inventory\/(?:New|Used|Certified)[-_].{8,}|\/vdp\/|vehicle-details|for-sale|\/express\/|\/vehicle\/\d|\/(?:electric-)?new\/[^/]+\/20\d{2}|\/new-[\w+%-]*20\d{2}|\/collections\/.*[A-HJ-NPR-Z0-9]{17}|\/vehicle\/|\/autos\//i;
const FORM_OPENERS =
  /confirm\s*availability|check\s*availability|request\s*(more\s*)?(info|photos|information|pricing)|get\s*(e-?price|quote|offer|out the door)|contact\s*(us|dealer)|inquire|i'?m\s*interested|ask\s*(a\s*)?question|send\s*(a\s*)?message|check\s*availability|more\s*information|tell\s*me\s*more|schedule\s*(a\s*)?(test\s*)?drive|lead\s*form|get\s*started/i;
const CONFIRM =
  /thank\s*you|thanks\s+for|we('ve| have)\s*received|submission\s*(was\s*)?successful|successfully\s*submitted|inquiry\s*(has\s*been\s*)?(received|sent)|we('ll| will)\s*(be\s*in\s*)?touch|we('ll| will)\s*contact\s*you|request\s*(has\s*been\s*)?(received|submitted)|your\s*message\s*has\s*been\s*sent|one\s*of\s*our\s*(sales\s*)?(associates|representatives)|successfully\s*sent|lead\s*(has\s*been\s*)?submitted/i;
const BLOCKED =
  /too\s*many\s*requests|access\s*denied|just\s*a\s*moment|attention\s*required|cloudflare|verify\s*you\s*are\s*human|enable\s*javascript\s*and\s*cookies|sorry,\s*you\s*have\s*been\s*blocked|verifying you are human/i;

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
    "#accept-btn",
    'button:has-text("Accept All")',
    'button:has-text("Accept Cookies")',
    'button:has-text("Accept")',
    'button:has-text("I Agree")',
    'button:has-text("Agree")',
    'button:has-text("Got it")',
    'button:has-text("Close")',
    '[aria-label="Close"]',
    '[aria-label="close"]',
  ]) {
    const el = page.locator(sel).first();
    if (await el.isVisible({ timeout: 250 }).catch(() => false)) {
      await el.click({ timeout: 800 }).catch(() => {});
    }
  }
}

async function waitForHydration(page, timeout = 25_000) {
  await page.waitForFunction(() => document.querySelectorAll("a[href]").length > 5, null, { timeout }).catch(() => {});
  await page.waitForTimeout(700);
}

function extractZip(text) {
  const withState = String(text || "").match(/\b[A-Z]{2}\s+(\d{5})(?:-\d{4})?\b/);
  if (withState) return withState[1];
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
  await page.waitForTimeout(500);
  return res;
}

async function scrollInventory(page) {
  for (let i = 0; i < 4; i++) {
    await page.mouse.wheel(0, 1800).catch(() => {});
    await page.waitForTimeout(400);
  }
  await page.evaluate(() => window.scrollTo(0, 0)).catch(() => {});
  await page.waitForTimeout(300);
}

function isModelBrowseUrl(href) {
  try {
    const u = new URL(href);
    if (/\/viewdetails\//i.test(u.pathname)) return false;
    if (/[A-HJ-NPR-Z0-9]{17}/i.test(href)) return false;
    if (/\/inventory\/(?:new|used)\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(u.pathname)) return true;
    if (/\/inventory\/new-[a-z0-9_-]+\/?$/i.test(u.pathname)) return true;
  } catch {
    /* ignore */
  }
  return false;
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
        if (/\/inventory\/new\/?$/i.test(href) || /\/new-inventory\/?(index\.htm)?$/i.test(href) || /\/new-vehicles\/?$/i.test(href) || /searchnew\.aspx$/i.test(href))
          score += 6;
        if (/specials|featured|electric|hybrid|suv|truck|sedan/i.test(href) && !/\/inventory\/new\/?$/i.test(href) && !/searchnew/i.test(href))
          score -= 3;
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
      if (/^\d+\s+20\d{2}\b/.test(text) && /starting at/i.test(text)) continue;
      try {
        const path = new URL(href).pathname;
        if (/\/inventory\/(?:new|used)\/[a-z0-9-]+\/[a-z0-9-]+\/?$/i.test(path) && !/[A-HJ-NPR-Z0-9]{17}/i.test(href)) continue;
        if (/\/inventory\/new-[a-z0-9_-]+\/?$/i.test(path) && !/[A-HJ-NPR-Z0-9]{17}/i.test(href)) continue;
      } catch {
        /* ignore */
      }
      let score = 0;
      if (hrefRe.test(href)) score += 6;
      if (/\/viewdetails\//i.test(href)) score += 10;
      if (/for-sale/i.test(href)) score += 8;
      if (/[?&]vin=[A-HJ-NPR-Z0-9]{17}/i.test(href) || /\/[A-HJ-NPR-Z0-9]{17}(?:\/|$|\?|-)/i.test(href)) score += 8;
      if (yearMake.test(text) && !/^\d+\s+20\d{2}\b/.test(text)) score += 4;
      if (/details|vdp|for-sale|\/inventory\/New-/i.test(href)) score += 3;
      if (/\.(smartpath|monogram)\./i.test(href) && /vin=/i.test(href) && /\/details/i.test(href)) score += 3;
      try {
        if (new URL(href).host.endsWith(location.host.replace(/^www\./, "")) || new URL(href).host === location.host) score += 4;
      } catch {}
      if (/trade=true|value your trade|customize your payments|personalize payment|estimate payments/i.test(text + " " + href))
        continue;
      if (score >= 6) out.push({ href, text: text.slice(0, 100), score });
    }
    // data-vin cards often wrap a detail link
    for (const el of document.querySelectorAll("[data-vin], [data-vehicle-vin], [data-stock]")) {
      const a = el.closest("a[href]") || el.querySelector("a[href]");
      if (!a?.href) continue;
      out.push({ href: a.href, text: (a.innerText || "").trim().slice(0, 100), score: 15 });
    }
    out.sort((a, b) => b.score - a.score);
    const seen = new Set();
    return out.filter((x) => (seen.has(x.href) ? false : (seen.add(x.href), true))).slice(0, 25);
  }, VEHICLE_HREF.source);
}

async function inventoryLooksReady(page) {
  await scrollInventory(page);
  const vehicles = await findVehicleLinks(page);
  const hasOpener = (await page.locator("button, a").filter({ hasText: FORM_OPENERS }).count().catch(() => 0)) > 0;
  const body = await page.locator("body").innerText().catch(() => "");
  return {
    vehicles,
    ok:
      vehicles.length > 0 ||
      hasOpener ||
      /\bVIN\b|stock\s*#|vehicles?\s*found|\d+\s*results|viewdetails|for-sale/i.test(body),
  };
}

async function openNewInventory(page, homepage) {
  await goto(page, homepage);
  if (await pageBlocked(page)) {
    return { ok: false, reason: "blocked", detail: "Homepage blocked (bot protection / rate limit)" };
  }

  const origin = new URL(homepage).origin;
  const host = new URL(homepage).host.replace(/^www\./, "");
  const zip = await findZip(page);
  const candidates = await scoreLinks(page, { preferHost: host });

  const tried = [];
  for (const c of candidates) {
    tried.push(c.href);
    try {
      await goto(page, c.href);
      if (await pageBlocked(page)) continue;
      await page
        .locator("body")
        .filter({ hasText: /\bVIN\b|Confirm Availability|Request More|vehicles?\s*found|\d+\s*Results|Starting at|for sale/i })
        .first()
        .waitFor({ timeout: 12_000 })
        .catch(() => {});
      const ready = await inventoryLooksReady(page);
      if (ready.ok) return { ok: true, url: page.url(), zip, via: c };
    } catch {
      /* try next */
    }
  }

  // Path fallbacks when nav scoring misses platform-specific URLs
  for (const path of INVENTORY_FALLBACKS) {
    const href = origin + path;
    if (tried.includes(href)) continue;
    try {
      await goto(page, href);
      if (await pageBlocked(page)) continue;
      const ready = await inventoryLooksReady(page);
      if (ready.ok) return { ok: true, url: page.url(), zip, via: { href, text: "fallback-path", score: 1 } };
    } catch {
      /* next */
    }
  }

  if ((await findVehicleLinks(page)).length || (await page.locator("button, a").filter({ hasText: FORM_OPENERS }).count()) > 0) {
    return { ok: true, url: page.url(), zip, via: { text: "homepage" } };
  }

  return {
    ok: false,
    reason: "inventory_not_found",
    detail: "Could not locate a new-vehicle inventory page",
    tried: tried.slice(0, 8),
  };
}

async function collectVehicleCandidates(page) {
  await scrollInventory(page);
  const links = await findVehicleLinks(page);
  const extra = await page.evaluate(() => {
    const out = [];
    for (const a of document.querySelectorAll("a[href]")) {
      const href = a.href || "";
      const text = (a.innerText || "").trim().replace(/\s+/g, " ").slice(0, 80);
      if (/\/viewdetails\//i.test(href)) out.push({ href, text, score: 20 });
      else if (/for-sale/i.test(href)) out.push({ href, text, score: 16 });
      else if (/\/(?:electric-)?new\/[^/]+\/20\d{2}-/i.test(href)) out.push({ href, text, score: 15 });
      else if (/[?&]vin=[A-HJ-NPR-Z0-9]{17}/i.test(href) && !/trade=true/i.test(href)) out.push({ href, text, score: 12 });
      else if (/\/[A-HJ-NPR-Z0-9]{17}(?:\/|$|\?|-)/i.test(href)) out.push({ href, text, score: 14 });
    }
    return out;
  });
  const merged = [...links, ...extra].sort((a, b) => b.score - a.score);
  const seen = new Set();
  return merged.filter((x) => (seen.has(x.href) ? false : (seen.add(x.href), true)));
}

async function openVehicle(page, { skipUrls = new Set() } = {}) {
  const inventoryUrl = page.url();

  await page
    .locator("button, a, input[type='button']")
    .filter({ hasText: FORM_OPENERS })
    .first()
    .waitFor({ state: "visible", timeout: 12_000 })
    .catch(() => {});

  // Fox/Dealer: per-VIN lead form on the SRP card.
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

  let links = await collectVehicleCandidates(page);

  // Team Velocity: model groups first → drill for /viewdetails/
  if (!links.some((l) => /\/viewdetails\/|[?&]vin=|for-sale|[A-HJ-NPR-Z0-9]{17}/i.test(l.href))) {
    const modelLink = await page.evaluate(() => {
      const a = [...document.querySelectorAll("a[href]")].find((el) => {
        const t = (el.innerText || "").replace(/\s+/g, " ");
        const h = el.href || "";
        return /^\d+\s+20\d{2}\b/.test(t) && /\/inventory\/(?:new|used)\//i.test(h);
      });
      return a ? { href: a.href, text: (a.innerText || "").replace(/\s+/g, " ").slice(0, 80) } : null;
    });
    if (modelLink?.href) {
      await goto(page, modelLink.href);
      await page.waitForTimeout(2000);
      links = await collectVehicleCandidates(page);
    }
  }

  for (const v of links.slice(0, 12)) {
    if (skipUrls.has(v.href) || isModelBrowseUrl(v.href)) continue;
    try {
      await goto(page, v.href);
      if (await pageBlocked(page)) continue;
      if (isModelBrowseUrl(page.url())) {
        const nested = await collectVehicleCandidates(page);
        const vdp = nested.find((n) => /\/viewdetails\/|[?&]vin=|for-sale|[A-HJ-NPR-Z0-9]{17}/i.test(n.href));
        if (vdp && !skipUrls.has(vdp.href)) await goto(page, vdp.href);
        else continue;
      }
      const hint = await page.locator("body").innerText().catch(() => "");
      const hasForm =
        (await page
          .locator('input[type="email"], input[placeholder*="Email" i], input[id^="lead_"], #firstName, #emailAddress')
          .count()
          .catch(() => 0)) > 0 ||
        (await page.locator("button, a").filter({ hasText: FORM_OPENERS }).count().catch(() => 0)) > 0;
      if (hasForm || /VIN|stock\s*#|msrp|request|contact|price|availability|viewdetails|for-sale/i.test(hint + page.url())) {
        return { ok: true, url: page.url(), title: v.text || (await page.title()), candidates: links.slice(0, 8) };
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
    'input[name="FirstName"], #firstName, #emailAddress, input[name*="email" i], input[id*="email" i], input[id*="EMAIL" i], input[id^="ePrice"], input[id^="dg-input"], input[id^="lead_"], input[id*="FIRST NAME" i], input[placeholder*="Email" i], input[placeholder*="First" i], input[autocomplete="email"], input[autocomplete="given-name"]';

  await dismissNoise(page);

  // DealerOn first: Confirm Availability opens #ePriceModal* fields.
  if (!(await page.locator("#ePriceModalFirstName").isVisible().catch(() => false))) {
    await page.evaluate(() => document.querySelector("button.confirmAvailabilityBtn")?.click()).catch(() => {});
    await page.waitForSelector("#ePriceModalFirstName", { state: "visible", timeout: 5000 }).catch(() => {});
  }

  let sawLeadInputs = await page.locator(leadInputSel).first().isVisible().catch(() => false);
  if (!sawLeadInputs) {
    const clicked = await page
      .evaluate(() => {
        const classRes = [/confirmAvailabilityBtn|eprice|lead-action|srp-toggle-lead|check-availability|lead-form/i];
        const textRes = [
          /^check\s*availability$/i,
          /^confirm\s*availability$/i,
          /request\s*(more\s*)?(info|photos|information|pricing)/i,
          /get\s*(e-?price|quote|out the door)/i,
          /i'?m\s*interested/i,
          /tell\s*me\s*more/i,
        ];
        const nodes = [...document.querySelectorAll("button, a, input[type='button'], [role='button']")];
        const picked = [];
        const consider = (n) => {
          if (!picked.includes(n)) picked.push(n);
        };
        for (const n of nodes) {
          const cls = `${n.className || ""} ${n.id || ""}`;
          const text = (n.innerText || n.value || "").replace(/\s+/g, " ").trim();
          // Skip generic Contact Us / nav — they open unrelated forms.
          if (/^contact\s*us$/i.test(text)) continue;
          if (classRes.some((re) => re.test(cls))) consider(n);
          else if (textRes.some((re) => re.test(text))) consider(n);
        }
        return picked.slice(0, 10).map((n, i) => {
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
      await dismissNoise(page);
      sawLeadInputs = await page.locator(leadInputSel).first().isVisible().catch(() => false);
      if (!sawLeadInputs) sawLeadInputs = (await page.locator(leadInputSel).count().catch(() => 0)) > 0;
      if (sawLeadInputs) break;
    }
  }

  // DealerOn ePrice modal — fill by stable ids when present.
  if (await page.locator("#ePriceModalFirstName").isVisible().catch(() => false)) {
    await page.fill("#ePriceModalFirstName", LEAD.firstName).catch(() => {});
    await page.fill("#ePriceModalLastName", LEAD.lastName).catch(() => {});
    await page.fill("#ePriceModalEmail", LEAD.email).catch(() => {});
    await page.fill("#ePriceModalPhone", LEAD.phone).catch(() => {});
    await page.fill("#ePriceModalComments", "Test inquiry — please disregard.").catch(() => {});
    await page
      .evaluate(() => {
        for (const id of ["tcpaDisclaimerEPrice", "PrivacyTermsCheckbox"]) {
          const c = document.getElementById(id);
          if (c && !c.checked) {
            c.click();
            c.checked = true;
          }
        }
      })
      .catch(() => {});
  }

  const matchers = {
    first: [/first\s*name/i, /fname/i, /f_name/i, /^first$/i, /given/i, /autocomplete["\s:=]+given-name/i],
    last: [/last\s*name/i, /lname/i, /l_name/i, /^last$/i, /surname/i, /family-name/i],
    email: [/e-?mail/i],
    phone: [/phone|mobile|cell|tel/i],
    zip: [/zip|postal/i],
    comments: [/comment|message|question|notes?|additional|request/i],
  };

  const frames = [page, ...page.frames().filter((f) => f !== page.mainFrame() && !/google|facebook|doubleclick|adsrvr|youtube/i.test(f.url()))];
  let filledAny = await page.locator("#ePriceModalFirstName").isVisible().catch(() => false);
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
        if (!(await el.count().catch(() => 0))) continue;
        const meta = await el.evaluate((node) => {
          const id = node.id || "";
          const name = node.getAttribute("name") || "";
          const placeholder = node.getAttribute("placeholder") || "";
          const aria = node.getAttribute("aria-label") || "";
          const auto = node.getAttribute("autocomplete") || "";
          let label = "";
          if (id) {
            const lab = document.querySelector(`label[for="${CSS.escape(id)}"]`);
            if (lab) label = lab.innerText || "";
          }
          const parentLabel = node.closest("label");
          if (parentLabel) label += " " + (parentLabel.innerText || "");
          return { blob: `${label} ${name} ${id} ${placeholder} ${aria} ${auto}`.toLowerCase() };
        });
        if (/honey\s*pot|honeypot|assistant/i.test(meta.blob)) continue;
        if (keys.some((re) => re.test(meta.blob))) {
          used.add(i);
          await el.click({ timeout: 1000, force: true }).catch(() => {});
          const ok = await el
            .fill(value, { force: true })
            .then(() => true)
            .catch(() => false);
          if (!ok) {
            await el
              .evaluate((node, val) => {
                node.focus();
                node.value = val;
                node.dispatchEvent(new Event("input", { bubbles: true }));
                node.dispatchEvent(new Event("change", { bubbles: true }));
              }, value)
              .catch(() => {});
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

    if (!(f1 || f2 || fe || fp)) {
      const typed = await frame.evaluate(
        ({ lead, zipCode }) => {
          const nodes = [...document.querySelectorAll("input, textarea")].filter(
            (n) =>
              n.offsetParent &&
              !["hidden", "submit", "button", "checkbox", "radio", "search"].includes((n.type || "").toLowerCase()) &&
              !/honey|assistant/i.test(`${n.id}${n.name}${n.placeholder}`)
          );
          const fill = (el, val) => {
            el.focus();
            el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
            el.dispatchEvent(new Event("change", { bubbles: true }));
          };
          const texts = nodes.filter((n) => (n.type || "text") === "text" && n.tagName === "INPUT");
          const email = nodes.find((n) => n.type === "email" || /email/i.test(n.id + n.name + n.placeholder));
          const phone = nodes.find((n) => n.type === "tel" || /phone|tel/i.test(n.id + n.name + n.placeholder));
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
          if (zipCode && texts[2]) {
            fill(texts[2], zipCode);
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
      if (typed >= 3) f1 = fe = fp = true;
    }

    await frame
      .evaluate(() => {
        for (const c of document.querySelectorAll('input[type="checkbox"]')) {
          if (!c.offsetParent && getComputedStyle(c).display === "none") continue;
          const blob = `${c.id} ${c.name} ${c.labels?.[0]?.innerText || ""} ${c.required}`;
          // Lead modals often require TCPA / privacy boxes — check anything consent-like, or required.
          if (c.required || /agree|consent|privacy|terms|tcp|sms|disclaimer|offer|contact/i.test(blob)) {
            if (!c.checked) {
              c.click();
              c.checked = true;
              c.dispatchEvent(new Event("change", { bubbles: true }));
            }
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

  const apiHits = [];
  const onResp = async (res) => {
    try {
      const url = res.url();
      if (!/\/api\/lead|lead\/save|submitLead|createLead|eprice|gravity|adf|salesforce|hubspot|inquiry|contact.?form/i.test(url)) return;
      if (/google|facebook|analytics|tiktok|hotjar|doubleclick|1x1\.gif|tagging\.|pixel/i.test(url)) return;
      const status = res.status();
      const ct = (res.headers()["content-type"] || "").toLowerCase();
      if (/image\//.test(ct)) return;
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

  const leadForm = formFrame
    .locator("form")
    .filter({
      has: formFrame.locator(
        'input[type="email"], input[name*="email" i], input[id*="email" i], input[placeholder*="Email" i], input[id^="lead_"], input[id^="ePrice"], #emailAddress, #firstName'
      ),
    })
    .first();

  let submitted = false;
  const ePriceOpen = await page.locator("#ePriceModalFirstName").isVisible().catch(() => false);
  if (ePriceOpen && (await page.locator("#ePriceModalSubmitButton").count().catch(() => 0))) {
    // Re-assert values + required checkboxes right before submit (DealerOn validates on click).
    await page.fill("#ePriceModalFirstName", LEAD.firstName).catch(() => {});
    await page.fill("#ePriceModalLastName", LEAD.lastName).catch(() => {});
    await page.fill("#ePriceModalEmail", LEAD.email).catch(() => {});
    await page.fill("#ePriceModalPhone", LEAD.phone.replace(/\D/g, "")).catch(() => {});
    await page
      .evaluate(() => {
        for (const id of ["tcpaDisclaimerEPrice", "PrivacyTermsCheckbox"]) {
          const c = document.getElementById(id);
          if (c && !c.checked) {
            c.click();
            c.checked = true;
            c.dispatchEvent(new Event("change", { bubbles: true }));
          }
        }
      })
      .catch(() => {});
    const leadWait = page.waitForResponse((r) => /\/api\/lead\//i.test(r.url()), { timeout: 15_000 }).catch(() => null);
    await page.locator("#ePriceModalSubmitButton").click({ force: true }).catch(async () => {
      await page.locator("#ePriceModalSubmitButton").evaluate((b) => b.click());
    });
    const leadRes = await leadWait;
    if (leadRes) {
      let body = "";
      try {
        body = (await leadRes.text()).slice(0, 400);
      } catch {
        /* ignore */
      }
      apiHits.push({ status: leadRes.status(), url: leadRes.url().slice(0, 200), body });
    }
    submitted = true;
  }
  if (!submitted && (await leadForm.count().catch(() => 0))) {
    submitted = await leadForm
      .evaluate((f) => {
        const btn =
          f.querySelector(
            "input.leadForm--submit, #ePriceModalSubmitButton, #focusLastEventContactUs, input[type='button'], button[type='submit'], input[type='submit'], button"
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
          document.querySelector("#ePriceModalSubmitButton, input.leadForm--submit, #focusLastEventContactUs") ||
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
      (/leadId|success["'\s:]*true|thank|submitted|received|"ok"\s*:\s*true/i.test(h.body) ||
        (/\/api\/lead\/|lead\/save|submitLead|createLead/i.test(h.url) && /\{|leadId|success/i.test(h.body)))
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

  let browser;
  const launchArgs = ["--disable-blink-features=AutomationControlled", "--no-sandbox", "--disable-dev-shm-usage"];
  try {
    browser = await chromium.launch({ channel: "chrome", headless: !args.headed, args: launchArgs });
  } catch (chromeErr) {
    try {
      browser = await chromium.launch({ headless: !args.headed, args: launchArgs });
    } catch (chromiumErr) {
      const msg = String(chromiumErr?.message || chromiumErr);
      const missingLibs = /shared libraries|libatk|libnss|libgbm|libasound/i.test(msg);
      report({
        homepage: args.url,
        status: "error",
        confirmed: false,
        detail: missingLibs
          ? "Playwright Chromium is missing OS libraries. Run: npx playwright install --with-deps chromium (or: sudo npx playwright install-deps chromium)"
          : msg,
        chromeError: String(chromeErr?.message || chromeErr).slice(0, 200),
      });
      process.exit(1);
    }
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

    // Try up to 3 vehicles if a VDP has no usable form
    const skipUrls = new Set();
    let veh = null;
    let sub = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      if (attempt > 0) await goto(page, inv.url).catch(() => {});
      veh = await openVehicle(page, { skipUrls });
      result.steps.vehicle = veh;
      if (!veh.ok) break;
      skipUrls.add(veh.url);
      sub = await fillLeadForm(page, result.zip);
      result.steps.submission = sub;
      if (sub.ok && sub.confirmed) break;
      if (sub.reason !== "form_not_found") break;
    }

    if (!veh?.ok) {
      result.status = veh?.reason || "failed";
      result.detail = veh?.detail;
      report(result);
      return;
    }

    result.vehicleUrl = veh.url;
    result.inventoryUrl = inv.url;
    if (sub?.ok && sub.confirmed) {
      result.status = "confirmed";
      result.confirmed = true;
      result.confirmationSnippet = sub.confirmationSnippet;
    } else {
      result.status = sub?.reason || "failed";
      result.detail = sub?.detail;
      result.filled = !!sub?.filled;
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
