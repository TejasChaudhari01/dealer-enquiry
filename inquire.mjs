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
