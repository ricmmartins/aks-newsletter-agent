const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { ContentCollector } = require("./collector");
const { NewsletterGenerator } = require("./generator");
const { NewsletterPolisher } = require("./polisher");
const {
  collectLearnDocumentation, collectDocumentationHistory, documentationUrls,
  documentationPage, digestCandidates,
  comparePages, reviewDocumentationChanges, documentationSelection,
  documentationUpdate, editorialDate, documentationPublication, reviewDocumentationContent,
} = require("./learn-docs");

function learnPage(title, updatedAt, notice = "") {
  return `<html><head><meta name="updated_at" content="${updatedAt}">
    <meta name="ms.date" content="${updatedAt.slice(0, 10)}">
    <meta name="description" content="An official description."></head>
    <body><main><div class="content"><h1>${title}</h1><p>${notice}</p></div></main></body></html>`;
}

test("Learn collection serializes requests and honors rate-limit cooldowns before retrying", async t => {
  const collector = new ContentCollector(2026, 12);
  const urls = ["https://learn.microsoft.com/en-us/azure/aks/one", "https://learn.microsoft.com/en-us/azure/aks/two"];
  const requests = [];
  const sleeps = [];
  let destroyed = 0;
  t.mock.method(collector, "_sleep", async ms => { sleeps.push(ms); });
  t.mock.method(collector, "_fetch", async (url, options) => {
    requests.push(url);
    assert.equal(options.headers["User-Agent"], "AKS-Newsletter-Agent/1.0");
    assert.equal(options.headers.Accept, "application/json");
    if (requests.length === 1) return {
      status: 429, ok: false, headers: { get: () => "2" },
      body: { destroy: () => { destroyed++; } },
    };
    return { status: 200, ok: true };
  });
  const responses = await Promise.all(urls.map(url => collector._safeFetch(url, {
    headers: { Accept: "application/json" },
  })));
  assert.deepEqual(requests, [urls[0], urls[0], urls[1]]);
  assert.deepEqual(sleeps, [250, 2000, 250]);
  assert.equal(destroyed, 1);
  assert.ok(responses.every(response => response.ok));
});

test("Learn retries are bounded and exhausted pages remain failed without blocking later requests", async t => {
  const collector = new ContentCollector(2026, 12);
  const sleeps = [];
  const requests = [];
  t.mock.method(collector, "_sleep", async ms => { sleeps.push(ms); });
  t.mock.method(collector, "_fetch", async url => {
    requests.push(url);
    return url.endsWith("/failed")
      ? { status: 429, statusText: "Too Many Requests", ok: false, headers: { get: () => null } }
      : { status: 200, ok: true };
  });
  const [failed, recovered] = await Promise.all(["failed", "next"].map(name =>
    collector._safeFetch(`https://learn.microsoft.com/en-us/azure/aks/${name}`)));
  assert.equal(failed, null);
  assert.ok(recovered.ok);
  assert.equal(requests.length, 4);
  assert.deepEqual(sleeps, [250, 1000, 2000, 250]);
});

test("Learn Retry-After dates are respected and excessive cooldowns are not retried early", async t => {
  for (const retryAfter of ["Mon, 28 Dec 2026 15:00:03 GMT", "120"]) {
    const collector = new ContentCollector(2026, 12);
    const sleeps = [];
    let calls = 0;
    t.mock.method(Date, "now", () => Date.parse("Mon, 28 Dec 2026 15:00:00 GMT"));
    t.mock.method(collector, "_sleep", async ms => { sleeps.push(ms); });
    t.mock.method(collector, "_fetch", async () => {
      if (++calls === 1) return { status: 429, ok: false, headers: { get: () => retryAfter } };
      return { status: 200, ok: true };
    });
    const result = await collector._safeFetch("https://learn.microsoft.com/en-us/azure/aks/page");
    if (retryAfter === "120") {
      assert.equal(result, null);
      assert.equal(calls, 1);
      assert.deepEqual(sleeps, [250]);
    } else {
      assert.ok(result.ok);
      assert.equal(calls, 2);
      assert.deepEqual(sleeps, [250, 3000]);
    }
    t.mock.restoreAll();
  }
});

test("collection does not retry non-Learn rate limits or permanent Learn HTTP failures", async t => {
  const collector = new ContentCollector(2026, 12);
  let calls = 0;
  t.mock.method(collector, "_sleep", async () => {});
  t.mock.method(collector, "_fetch", async url => {
    calls++;
    return { status: url.includes("learn.microsoft.com") ? 404 : 429, ok: false, statusText: "Failed" };
  });
  assert.equal(await collector._safeFetch("https://example.com/page"), null);
  assert.equal(await collector._safeFetch("https://learn.microsoft.com/en-us/azure/aks/missing"), null);
  assert.equal(calls, 2);
});

test("Learn extraction includes title and body in separate content containers and rejects old title-only baselines", () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const html = learnPage("Sandbox", "2026-11-23")
    .replace("</main>", '<div class="content"><p>The cluster requires network isolation.</p><pre>az aks update --enable-feature</pre></div></main>');
  const page = documentationPage(url, html);
  assert.match(page.content, /Sandbox.*requires network isolation/);
  assert.ok(page.blocks.includes("az aks update --enable-feature"));
  const old = { ...page };
  delete old.extractionVersion;
  assert.equal(comparePages(page, old, "2026-10-01", "stored-documentation-snapshot"), null);
});

test("reviewed documentation selection excludes editorial and unchanged pages and keeps unknown pages separate", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const old = documentationPage(url, learnPage("Sandbox", "2026-10-20", "This cluster requires a public endpoint for every deployment."));
  const current = documentationPage(url, learnPage("Sandbox", "2026-11-23", "This cluster requires a private endpoint for every deployment."));
  const comparison = comparePages(current, old, "2026-10-20", `https://web.archive.org/web/20261020120000id_/${url}`);
  const technical = { title: "Sandbox", url, date: current.updatedAt, source: "Microsoft Learn", contentComparison: comparison };
  const editorial = { ...technical, url: `${url}-editorial` };
  const unchanged = { ...technical, url: `${url}-unchanged`, contentComparison: comparePages(old, old, "2026-10-20", comparison.baselineEvidenceUrl) };
  const unknown = { ...technical, url: `${url}-unknown`, contentComparison: undefined };
  await reviewDocumentationChanges([technical, editorial], { callCopilot: async () => JSON.stringify([
    { id: 0, category: "technical", summary: "The documented endpoint requirement changed from public to private.", quotes: [
      { side: "added", text: comparison.added[0] }, { side: "removed", text: comparison.removed[0] },
    ] },
    { id: 1, category: "editorial", summary: "Editorial wording.", quotes: [
      { side: "added", text: comparison.added[0] }, { side: "removed", text: comparison.removed[0] },
    ] },
  ]) });
  const groups = documentationSelection([technical, editorial, unchanged, unknown]);
  assert.deepEqual(Object.values(groups).map(items => items.length), [1, 1, 1, 1]);
  technical.contentComparison = { ...comparison, currentContentHash: "changed-after-review" };
  assert.equal(documentationSelection([technical]).unclassified.length, 1);
  await assert.rejects(() => reviewDocumentationChanges([technical], { callCopilot: async () => JSON.stringify([
    { id: 0, category: "technical", summary: "Invented summary.", quotes: [{ side: "added", text: "A fabricated long quotation not present in the input." }] },
  ]) }), /lacks both sides|Invalid documentation diff quotation/);
});

test("documentation publication uses ms.date and current summaries, never old comparisons or unreviewed lists", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const guidance = "This cluster requires a private endpoint for every deployment.";
  const page = documentationPage(url, learnPage("Sandbox", "2026-11-23", guidance)
    .replace('name="ms.date" content="2026-11-23"', 'name="ms.date" content="2026-11-05"'));
  const current = documentationUpdate(page);
  const old = { ...current, url: `${url}-old`, editorialDate: "2026-10-31" };
  const invalid = { ...current, url: `${url}-invalid`, editorialDate: "11/31/2026" };
  const missing = { ...current, url: `${url}-missing`, editorialDate: undefined };
  const edition = { year: 2026, month: 11 };
  const summary = "The guide documents the private endpoint requirement for cluster deployments.";
  const review = { id: 0, category: "technical", summary, quotes: [guidance] };
  const updates = [current, old, invalid, missing];
  await reviewDocumentationContent(updates, [page], edition, {
    callCopilot: async messages => {
      assert.equal(JSON.parse(messages[1].content).length, 1);
      return JSON.stringify([review]);
    },
  });
  assert.equal(editorialDate("11/05/2026"), "2026-11-05");
  assert.equal(editorialDate("2026-11-31"), null);
  assert.deepEqual(Object.values(documentationPublication(updates, edition)).map(items => items.length), [1, 0, 3]);
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = { aks_docs_commits: [...updates, { ...current, url: `${url}-unknown`, contentReview: undefined }] };
  const section = generator.generateDocumentationUpdates();
  assert.match(section, /private endpoint requirement/);
  assert.match(section, /editorial ms\.date in November 2026/);
  assert.doesNotMatch(section, /Documentation review date \(ms\.date\):/);
  assert.doesNotMatch(section, /sandbox-old|sandbox-invalid|sandbox-missing|sandbox-unknown|<details>|baseline|2026-10-31/);
  current.editorialDate = "2026-11-06";
  assert.equal(documentationPublication([current], edition).eligible.length, 0);
  current.editorialDate = "2026-11-05";
  const uncertain = { ...current, contentReview: undefined };
  await reviewDocumentationContent([uncertain], [page], edition, {
    callCopilot: async () => JSON.stringify([{ ...review, quotes: ["An invented quotation that does not appear in the documentation."] }]),
  });
  assert.equal(uncertain.contentReview.category, "uncertain");
  assert.deepEqual(uncertain.contentReview.quotes, []);
  await assert.rejects(reviewDocumentationContent([{ ...current, contentHash: "a".repeat(64) }], [page], edition), /inconsistent current documentation evidence/);
});

test("documentation review recovers a valid JSON array followed by trailing model text", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-custom-vnet";
  const quote = "Configure a custom virtual network for node auto-provisioning before creating the cluster.";
  const page = documentationPage(url, `<html><head><meta name="updated_at" content="2026-12-14">
    <meta name="ms.date" content="2026-12-03">
    <meta name="description" content="Metadata description."></head>
    <body><main><div class="content"><h1>NAP custom VNet</h1><p>${quote}</p></div></main></body></html>`);
  const item = documentationUpdate(page);
  await reviewDocumentationContent([item], [page], { year: 2026, month: 12 }, {
    callCopilot: async () => JSON.stringify([{
      id: 0,
      category: "technical",
      summary: "The article describes custom virtual network configuration before cluster creation.",
      quotes: [quote],
    }]) + "\nThe review is complete.",
  });
  assert.equal(item.contentReview.category, "technical");
});

test("December Learn review preserves valid siblings and retries only failed articles after malformed JSON", async () => {
  const edition = { year: 2026, month: 12 };
  const quotes = [
    "Create a node auto-provisioning (NAP) cluster in a custom virtual network in Azure Kubernetes Service (AKS)",
    "Configure node disruption policies for node auto-provisioning (NAP) nodes in Azure Kubernetes Service (AKS)",
  ];
  const pages = ["custom-vnet", "disruption"].map((slug, id) => documentationPage(
    `https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-${slug}`,
    `<html><head><meta name="updated_at" content="2026-12-14"><meta name="ms.date" content="2026-12-14"></head>
     <body><main><div class="content"><h1>NAP ${slug}</h1><p>${quotes[id]}</p></div></main></body></html>`));
  const items = pages.map(page => documentationUpdate(page));
  const valid = { id: 0, category: "technical", summary: quotes[0], quotes: [quotes[0]] };
  const responses = [JSON.stringify([valid, { ...valid, id: 1 }]), '[{"id" 0}]', '[{"summary" "broken"}]'];
  const requests = [];
  await reviewDocumentationContent(items, pages, edition, {
    callCopilot: async messages => {
      requests.push(JSON.parse(messages[1].content).map(article => article.title));
      return responses.shift();
    },
  });
  assert.deepEqual(requests, [pages.map(page => page.title), [pages[1].title], [pages[1].title]]);
  assert.deepEqual(documentationPublication(items, edition).eligible, [items[0]]);
  assert.equal(items[1].contentReview.category, "uncertain");
  assert.deepEqual(items[1].contentReview.quotes, []);
  await reviewDocumentationContent(items, pages, edition, {
    callCopilot: async () => JSON.stringify([{ ...valid, summary: quotes[1], quotes: [quotes[1]] }]),
  });
  assert.deepEqual(documentationPublication(items, edition).eligible, items);
});

test("malformed or incomplete responses never publish a summary; provider outages still fail", async () => {
  const page = documentationPage("https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-disruption",
    `<html><head><meta name="updated_at" content="2026-12-14"><meta name="ms.date" content="2026-12-14"></head>
     <body><main><div class="content"><h1>NAP</h1><p>Configure node disruption policies for NAP nodes.</p></div></main></body></html>`);
  const edition = { year: 2026, month: 12 };
  for (const raw of ['[{"id" 0}]', "{}", "[null]", "[]"]) {
    const item = documentationUpdate(page);
    await reviewDocumentationContent([item], [page], edition, { callCopilot: async () => raw });
    assert.equal(item.contentReview.category, "uncertain");
    assert.equal(documentationPublication([item], edition).eligible.length, 0);
  }
  await assert.rejects(reviewDocumentationContent([documentationUpdate(page)], [page], edition, {
    callCopilot: async () => { throw new Error("Provider unavailable"); },
  }), /Provider unavailable/);
});

test("repeated invalid documentation review falls back safely to uncertain", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-custom-vnet";
  const page = documentationPage(url, `<html><head><meta name="updated_at" content="2026-12-14">
    <meta name="ms.date" content="2026-12-03">
    <meta name="description" content="Current metadata description."></head>
    <body><main><div class="content"><h1>NAP custom VNet</h1>
    <p>The article documents custom virtual network setup for node auto-provisioning.</p></div></main></body></html>`);
  const item = documentationUpdate(page);
  let calls = 0;
  await reviewDocumentationContent([item], [page], { year: 2026, month: 12 }, {
    callCopilot: async () => {
      calls++;
      return JSON.stringify([{
        id: 0,
        category: "technical",
        summary: "The article documents custom virtual network setup.",
        quotes: ["A fabricated quote that is not present in the article."],
      }]);
    },
  });
  assert.equal(calls, 3);
  assert.equal(item.contentReview.category, "uncertain");
  assert.deepEqual(item.contentReview.quotes, []);
});

test("invalid documentation review quotes are retried and then converted to uncertain", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-custom-vnet";
  const page = documentationPage(url, `<html><head><meta name="updated_at" content="2026-12-14">
    <meta name="ms.date" content="2026-12-03">
    <meta name="description" content="Current metadata description."></head>
    <body><main><div class="content"><h1>NAP custom VNet</h1>
    <p>Configure a custom virtual network for node auto-provisioning before creating the cluster.</p></div></main></body></html>`);
  const item = documentationUpdate(page);
  let calls = 0;
  await reviewDocumentationContent([item], [page], { year: 2026, month: 12 }, {
    callCopilot: async () => {
      calls++;
      return JSON.stringify([{ id: 0, category: "technical",
        summary: "The article describes custom virtual network configuration.",
        quotes: calls === 1
          ? ["A fabricated quote that is not present in the article."]
          : ["Configure a custom virtual network for node auto-provisioning before creating the cluster."],
      }]);
    },
  });
  assert.equal(calls, 2);
  assert.equal(item.contentReview.category, "technical");

  calls = 0;
  await reviewDocumentationContent([{ ...item, contentReview: undefined }], [page], { year: 2026, month: 12 }, {
    callCopilot: async () => {
      calls++;
      return JSON.stringify([{ id: 0, category: "technical",
        summary: "The article describes custom virtual network configuration.",
        quotes: ["A fabricated quote that is not present in the article."],
      }]);
    },
  });
  assert.equal(calls, 3);
});

test("Learn monthly candidates use ms.date even when updated_at falls in another month", async () => {
  const collector = new ContentCollector(2026, 11);
  const result = await collectLearnDocumentation(async url => ({
    json: async () => ({ items: [{ href: "reviewed" }, { href: "rebuilt" }] }),
    text: async () => url.endsWith("/reviewed")
      ? learnPage("Reviewed", "2026-12-01", "Current technical guidance.").replace('name="ms.date" content="2026-12-01"', 'name="ms.date" content="11/30/2026"')
      : learnPage("Rebuilt", "2026-11-18", "Older technical guidance.").replace('name="ms.date" content="2026-11-18"', 'name="ms.date" content="2026-10-01"'),
  }), date => collector._isWithinWindow(date));
  assert.deepEqual(result.updates.map(item => item.title), ["Reviewed"]);
  assert.equal(result.updates[0].editorialDate, "11/30/2026");
});

test("Learn documentation collection deduplicates AKS pages and ignores external services", async () => {
  const toc = { items: [
    { href: "agent-sandbox-cluster-extension#intro" },
    { href: "/azure/aks/agent-sandbox-cluster-extension?view=current" },
    { href: "../aks-hybrid-edge/overview" },
    { href: "https://example.com/azure/aks/article" },
    { href: "older" },
  ] };
  assert.equal(documentationUrls(toc).length, 2);
  const collector = new ContentCollector(2026, 11);
  const result = await collectLearnDocumentation(async url => ({
    json: async () => toc,
    text: async () => learnPage("Official title", url.endsWith("/older") ? "2026-10-25" : "2026-11-23"),
  }), date => collector._isWithinWindow(date));
  assert.equal(result.updates.length, 1);
  assert.match(result.updates[0].commitContext, /not a feature announcement/);
  assert.equal(result.coverage.status, "available");
  assert.equal(result.snapshot.pages.length, 2);
  assert.deepEqual(result.behavioral, []);
});

test("Learn collection records partial coverage and fails when its index is unavailable", async () => {
  const result = await collectLearnDocumentation(async url => url.endsWith("toc.json") ? {
    json: async () => ({ items: [{ href: "missing" }, { href: "invalid" }] }),
  } : url.endsWith("/missing") ? null : { text: async () => "<html>No metadata</html>" }, () => true);
  assert.equal(result.coverage.status, "partial");
  assert.equal(result.coverage.failures.length, 2);
  await assert.rejects(collectLearnDocumentation(async () => null, () => true), /index is unavailable/);
});

test("redirect aliases produce one documentation entry per canonical Learn page", async () => {
  const result = await collectLearnDocumentation(async url => url.endsWith("toc.json")
    ? { json: async () => ({ items: [{ href: "alias" }, { href: "canonical" }] }) }
    : { text: async () => learnPage("Canonical title", "2026-11-23").replace("</head>",
      '<link rel="canonical" href="https://learn.microsoft.com/azure/aks/canonical"></head>') },
    () => true);
  assert.equal(result.updates.length, 1);
  assert.equal(result.updates[0].url, "https://learn.microsoft.com/en-us/azure/aks/canonical");
  assert.equal(result.snapshot.pages.length, 1);
  assert.equal(result.coverage.fetchedPages, 2);
});

test("documentation notices require a previous page observation and retain effective dates", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/operational";
  const notice = "Starting June 1, 2027, AKS automatically upgrades clusters on unsupported versions.";
  const request = async requestedUrl => requestedUrl.endsWith("toc.json")
    ? { json: async () => ({ items: [{ href: "operational" }] }) }
    : { text: async () => learnPage("Operational requirements", "2026-11-23", notice) };
  const baseline = await collectLearnDocumentation(request, () => true);
  assert.equal(baseline.behavioral.length, 0);
  const changed = await collectLearnDocumentation(request, () => true, { pages: [{ url, notices: [], extractionVersion: 2 }] });
  assert.equal(changed.behavioral.length, 1);
  assert.match(changed.behavioral[0].summary, /June 1, 2027/);
  assert.match(changed.behavioral[0].comparisonContext, /do not infer that the behavior began this month/);
  const unchanged = await collectLearnDocumentation(request, () => true, baseline.snapshot);
  assert.equal(unchanged.behavioral.length, 0);
  const incomplete = await collectLearnDocumentation(request, () => true, { pages: [{ url, notices: [] }] });
  assert.equal(incomplete.behavioral.length, 0);
});

test("collector persists documentation snapshots without requesting GitHub", async t => {
  const os = require("node:os");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aks-docs-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const collector = new ContentCollector(2026, 11, dir);
  collector._safeFetch = async url => {
    if (url === "https://pixelrobots.co.uk/category/weekly-docs-updates/") {
      return { text: async () => '<h2><a href="/2026/10/azure-container-services-docs-weekly-update-2026-10-18-to-2026-10-25/">Older digest</a></h2>' };
    }
    assert.ok(url.startsWith("https://learn.microsoft.com/en-us/azure/aks/"));
    return {
      json: async () => ({ items: [{ href: "sandbox" }] }),
      text: async () => learnPage("Sandbox", "2026-11-23"),
    };
  };
  await collector.collectAKSDocumentation();
  assert.equal(collector.collected.metadata.documentationUpdatesStatus, "available");
  assert.equal(collector.collected.aks_docs_commits.length, 1);
  assert.equal(fs.existsSync(path.join(dir, "2026-11.docs-snapshot.json")), true);
});

test("update-date-only Learn pages remain internal rather than appearing in a collapsed list", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = {
    metadata: { documentationUpdatesStatus: "partial" },
    aks_docs_commits: Array.from({ length: 60 }, (_, index) => ({
      title: `Page ${index}`, url: `https://learn.microsoft.com/en-us/azure/aks/page-${index}`,
      date: "2026-11-23T23:09:00Z", source: "Microsoft Learn",
      summaryIsMetadata: true, summary: "A metadata description.",
    })),
  };
  const section = generator.generateDocumentationUpdates();
  assert.doesNotMatch(section, /page-\d|updated_at|<details>/);
  assert.match(section, /No documentation articles qualified/);
  assert.doesNotMatch(section, /last updated on/);
  assert.match(section, /partial documentation coverage/);
  assert.doesNotMatch(section, /\[NEEDS DESCRIPTION\]|generally available|new capability/);
});

test("public digest discovery filters dates and services and never makes its summary authoritative", () => {
  const block = (url, date) => `<table><tr><td><h3><a href="${url}">Candidate</a></h3></td></tr>
    <tr><td>Detected: ${date} 00:15 UTC</td></tr>
    <tr><td><p>Summary</p><p>A potentially inaccurate AI summary.</p></td></tr></table>`;
  const candidates = digestCandidates(
    block("https://learn.microsoft.com/azure/aks/sandbox?x=1", "2026-11-21") +
    block("https://learn.microsoft.com/en-us/azure/aks/older", "2026-10-31") +
    block("https://learn.microsoft.com/en-us/azure/aks/future", "2026-12-01") +
    block("https://learn.microsoft.com/en-us/azure/storage/blob", "2026-11-21"),
    "https://pixelrobots.co.uk/digest",
    new Date("2026-11-01"), new Date("2026-11-30T23:59:59Z")
  );
  assert.equal(candidates.length, 1);
  assert.equal(candidates[0].url, "https://learn.microsoft.com/en-us/azure/aks/sandbox");
  assert.match(candidates[0].evidenceRole, /discovery only/);
});

test("documentation history uses only pre-month public captures and retains actual content differences", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const snapshot = { pages: [documentationPage(url, learnPage("Sandbox", "2026-11-23",
    "The current configuration requires network isolation for this deployment."))] };
  const archive = `<h2><a href="/2026/11/azure-container-services-docs-weekly-update-2026-11-15-to-2026-11-22/">Digest</a></h2>
    <h2><a href="/2026/10/azure-container-services-docs-weekly-update-2026-10-18-to-2026-10-25/">Older</a></h2>`;
  const digest = `<table><tr><td><h3><a href="${url}">Sandbox</a></h3></td></tr>
    <tr><td>Detected: 2026-11-21 00:15 UTC</td></tr><tr><td><p>Summary</p><p>New feature!</p></td></tr></table>`;
  const requests = [];
  let captured = "20261025120000";
  const request = async requested => {
    requests.push(requested);
    if (requested.includes("/category/")) return { text: async () => archive };
    if (requested.includes("weekly-update")) return { text: async () => digest };
    if (requested.startsWith("https://archive.org/")) return {
      json: async () => ({ archived_snapshots: { closest: { available: true, timestamp: captured, url: "https://untrusted.invalid/" } } }),
    };
    assert.equal(requested, `https://web.archive.org/web/${captured}id_/${url}`);
    return { text: async () => learnPage("Sandbox", "2026-10-20", "The prior configuration uses a different network setting.") };
  };
  const history = await collectDocumentationHistory(request, new Date("2026-11-01"), new Date("2026-11-30"), snapshot);
  assert.equal(history.comparisons.length, 1);
  assert.equal(history.comparisons[0].status, "changed");
  assert.match(history.comparisons[0].added.join(" "), /requires network isolation/);
  assert.match(history.comparisons[0].removed.join(" "), /different network setting/);
  assert.match(history.comparisons[0].interpretation, /not proof of a new feature/);
  assert.ok(requests.every(requested => !requested.includes("untrusted.invalid")));

  requests.length = 0;
  const discoveryOnly = await collectDocumentationHistory(
    request, new Date("2026-11-01"), new Date("2026-11-30"), snapshot, null, { currentContentOnly: true }
  );
  assert.equal(discoveryOnly.candidates.length, 1);
  assert.equal(discoveryOnly.comparisons.length, 0);
  assert.ok(requests.every(requested => !requested.startsWith("https://archive.org/") && !requested.startsWith("https://web.archive.org/")));

  captured = "20261107120000";
  requests.length = 0;
  const late = await collectDocumentationHistory(request, new Date("2026-11-01"), new Date("2026-11-30"), snapshot);
  assert.equal(late.comparisons.length, 0);
  assert.match(late.unavailable[0].reason, /after the month began/);
  assert.ok(requests.every(requested => !requested.startsWith("https://web.archive.org/")));
});

test("stored full-content snapshots distinguish metadata changes from article changes", async () => {
  const url = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const text = "Existing guidance remains unchanged across documentation publication dates.";
  const oldPage = documentationPage(url, learnPage("Sandbox", "2026-10-20", text));
  const current = documentationPage(url, learnPage("Sandbox", "2026-11-23", text));
  const request = async () => ({ text: async () =>
    '<h2><a href="/2026/10/azure-container-services-docs-weekly-update-2026-10-18-to-2026-10-25/">Older</a></h2>' });
  const history = await collectDocumentationHistory(request, new Date("2026-11-01"), new Date("2026-11-30"),
    { pages: [current] }, { observedAt: "2026-10-31", pages: [oldPage] });
  assert.equal(history.comparisons[0].status, "unchanged");
  assert.deepEqual(history.comparisons[0].added, []);
  assert.deepEqual(history.comparisons[0].removed, []);
});

test("unavailable archive lookups stop rather than repeatedly requesting a failing service", async () => {
  const urls = ["sandbox", "operational"].map(slug => `https://learn.microsoft.com/en-us/azure/aks/${slug}`);
  const snapshot = { pages: urls.map(url => documentationPage(url, learnPage("Page", "2026-11-23", "Current guidance."))) };
  let archiveRequests = 0;
  const history = await collectDocumentationHistory(async url => {
    if (url.includes("/category/")) return { text: async () =>
      '<h2><a href="/2026/11/azure-container-services-docs-weekly-update-2026-11-15-to-2026-11-22/">Digest</a></h2>' +
      '<h2><a href="/2026/10/azure-container-services-docs-weekly-update-2026-10-18-to-2026-10-25/">Older</a></h2>' };
    if (url.includes("weekly-update")) return { text: async () => urls.map(link =>
      `<table><tr><td><h3><a href="${link}">Page</a></h3></td></tr><tr><td>Detected: 2026-11-21 00:15 UTC</td></tr></table>`).join("") };
    archiveRequests++;
    return null;
  }, new Date("2026-11-01"), new Date("2026-11-30"), snapshot, null, { sleep: async () => {} });
  assert.equal(archiveRequests, 1);
  assert.equal(history.status, "partial");
  assert.equal(history.comparisons.length, 0);
  assert.match(history.unavailable[0].reason, /stopped after a fetch failure/);
});

test("dated engineering notices are independent of release collection and retain future dates", async () => {
  const collector = new ContentCollector(2026, 11);
  collector.collected.aks_blog = [{
    title: "Platform-initiated upgrades", url: "https://blog.aks.azure.com/2026/11/17/upgrades",
    date: "2026-11-17",
  }];
  collector._safeFetch = async () => ({
    text: async () => `<article><div class="markdown"><p>
      Starting June 1, 2027, AKS upgrades clusters that remain on unsupported versions.
    </p><p>This is an existing capability without a dated change.</p></div></article>`,
  });
  await collector.collectOperationalNotices();
  assert.equal(collector.collected.behavioral_changes.length, 1);
  assert.match(collector.collected.behavioral_changes[0].summary, /June 1, 2027/);
  assert.match(collector.collected.behavioral_changes[0].comparisonContext, /may repeat an earlier announcement/);
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = collector.collected;
  assert.match(generator.generateBehavioralChanges(), /June 1, 2027/);
  assert.doesNotMatch(generator.generateBehavioralChanges(), /repeat earlier announcements/);
});

test("documentation section reports unavailable tracking instead of claiming no updates", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = {
    metadata: { documentationUpdatesStatus: "unavailable" },
    aks_docs_commits: [],
  };

  const section = generator.generateDocumentationUpdates();
  assert.match(section, /change tracking is unavailable/);
  assert.doesNotMatch(section, /No documentation updates were identified/);
});

test("video entries distinguish YouTube publication dates from earlier session titles", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = { youtube: [{
    title: "AKS Community Calls - October Announcements",
    url: "https://www.youtube.com/watch?v=LtRXFKXGJBQ",
    date: "2026-11-24T12:00:07+00:00",
    summary: "An October community call about platform-initiated upgrades.",
  }] };
  const section = generator.generateWatchLearn();
  assert.match(section, /October Announcements/);
  assert.match(section, /Published on YouTube: November 24, 2026\./);
  assert.doesNotMatch(section, /The recording may cover an earlier session/);
  generator.data.youtube[0].date = "invalid";
  assert.throws(() => generator.generateWatchLearn(), /Invalid video publication date/);
});

test("intro highlights selected Azure Updates without claiming monthly totals or inferring status transitions", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = {
    azure_updates: [
      { title: "Generally Available: Feature A" },
      { title: "Public Preview: Feature B" },
      { title: "Preview feature C updated" },
    ],
    techcommunity_search: [{ title: "Another GA announcement" }],
  };

  const intro = generator.generateIntro();
  assert.match(intro, /Announcement highlights:/);
  assert.match(intro, /\*\*Generally Available: Feature A\*\*/);
  assert.match(intro, /\*\*Public Preview: Feature B\*\*/);
  assert.match(intro, /\*\*Preview feature C updated\*\*/);
  assert.doesNotMatch(intro, /This month brings|enters public preview|is now generally available/);

  generator.data.azure_updates = [];
  assert.doesNotMatch(generator.generateIntro(), /Announcement highlights:/);
});

test("Foundry announcement is not attributed to Azure Updates or duplicated as a blog", () => {
  const generator = new NewsletterGenerator(2026, 12);
  const url = "https://devblogs.microsoft.com/foundry/hosted-agents-on-your-own-aks-public-preview";
  const title = "Hosted agents on your own AKS cluster, in public preview";
  generator.data = { azure_updates: [{ title, url: url + "/", source: "Microsoft Foundry Blog" }],
    techcommunity_search: [{ title, url }] };
  assert.doesNotMatch(generator.generateIntro(), /Azure Updates/);
  assert.ok(generator.generatePreviewAnnouncements().includes(url));
  assert.doesNotMatch(generator.generateCommunityBlogs(), /hosted-agents/);
});

test("empty sections and closing do not claim comprehensive monthly coverage", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = { azure_updates: [{ title: "Public Preview: AKS networking" }] };

  assert.match(generator.generateBehavioralChanges(), /No behavioral changes are listed in this section/);
  assert.match(generator.generateGAAnnouncements(), /No announcements are listed in this section/);
  assert.match(generator.generateCommunityBlogs(), /No community blog posts are listed in this section/);
  assert.match(generator.generateWatchLearn(), /No videos are listed in this section/);
  assert.doesNotMatch(generator.generateClosing(), /brought \d+ platform announcements|updates to operations, documentation/);
  assert.match(generator.generateClosing(), /Networking/);
});

test("clipped source summaries are marked for rewriting instead of publication", () => {
  const generator = new NewsletterGenerator(2026, 11);
  const url = "https://example.com/aks";
  const clipped = "A".repeat(200) + " while Windows Server";
  assert.match(generator._formatEntry({ title: "AKS article", url, summary: clipped }), /\[NEEDS DESCRIPTION\]/);
  assert.match(generator._formatEntry({ title: "AKS video", url, summary: "A video explaining AKS networking..." }), /\[NEEDS DESCRIPTION\]/);
  assert.doesNotMatch(generator._formatEntry({ title: "AKS article", url, summary: "A".repeat(200) + "." }), /\[NEEDS DESCRIPTION\]/);
});

test("AKS release descriptions come from the public Learn page", async () => {
  const collector = new ContentCollector(2026, 11);
  const requests = [];
  collector._safeFetch = async (url) => {
    requests.push(url);
    return {
      text: async () => '<html><head><meta name="description" content="Official Learn description"></head></html>',
    };
  };

  const description = await collector._fetchDocDescription(
    "https://learn.microsoft.com/azure/aks/overview"
  );

  assert.equal(description, "Official Learn description");
  assert.deepEqual(requests, ["https://learn.microsoft.com/azure/aks/overview"]);
});

test("TechCommunity search snippets with markup are replaced by article-body evidence", async () => {
  const collector = new ContentCollector(2026, 11);
  const articleUrl = "https://techcommunity.microsoft.com/blog/azurearcblog/ct-p/4569134";
  collector.collected.techcommunity_search = [
    {
      title: "Simplify Kubernetes operations with Upgrade Insights and GitOps",
      url: articleUrl,
      summary: '...<SPAN class="lia-search-match-lithium">AKS</SPAN> Ignite session results...',
    },
    {
      title: "Untrusted host",
      url: "https://example.com/article",
      summary: "<span>bad snippet</span>",
    },
  ];
  const requests = [];
  collector._safeFetch = async (url) => {
    requests.push(url);
    return {
      text: async () => `
        <div class="styles_lia-g-message-body-blog__TUnqH">
          <p>Upgrade Insights helps teams assess Kubernetes upgrade readiness before beginning an upgrade.</p>
          <li>Flux GitOps integration with Azure Kubernetes Fleet Manager brings GitOps together with workload placement.</li>
        </div>`,
    };
  };

  await collector.enrichTechCommunitySummaries();

  assert.deepEqual(requests, [articleUrl]);
  assert.match(collector.collected.techcommunity_search[0].summary, /Upgrade Insights helps teams assess Kubernetes upgrade readiness/);
  assert.match(collector.collected.techcommunity_search[0].summary, /Flux GitOps integration/);
  assert.doesNotMatch(collector.collected.techcommunity_search[0].summary, /lia-search-match|Ignite session results/);
  assert.equal(collector.collected.techcommunity_search[1].summary, "<span>bad snippet</span>");

  const polisher = new NewsletterPolisher(2026, 11);
  const section = polisher._splitIntoSections(
    `## 📚 Community Blogs\n\n* **[${collector.collected.techcommunity_search[0].title}](${articleUrl})**: [NEEDS DESCRIPTION]`,
    { techcommunity_search: collector.collected.techcommunity_search }
  )[0];
  assert.match(section.context, /Flux GitOps integration/);
});

test("October NAP enhancements are not GA announcements or standalone references", async () => {
  const snapshot = JSON.parse(fs.readFileSync(path.join(__dirname, "collected", "2026-10.json"), "utf8"));
  const collector = new ContentCollector(2026, 10);
  collector.collected.aks_releases = snapshot.aks_releases;
  collector._fetchDocDescription = async () => { throw new Error("Release context must be retained"); };
  await collector._extractUpdatesFromReleases();
  const ga = collector.collected.azure_updates.filter(item => item.title.includes("generally available"));
  assert.deepEqual(ga.map(item => item.title), ["Identity bindings – now generally available"]);
  const nap = collector.collected.behavioral_changes.filter(item => item.title === "Node Auto Provisioning (NAP)");
  assert.equal(nap.length, 2);
  assert.match(nap[0].summary, /Capacity Buffers CRD/);
  assert.match(nap[0].summary, /osDiskType/);
  assert.match(nap[1].summary, /aksmanagednap/);
  assert.match(nap[1].summary, /external load balancers/);
  assert.equal(nap[0].sourceUrl, snapshot.aks_releases[0].url);
  assert.ok(!collector.collected.behavioral_changes.some(item => /^(document|Azure Karpenter Provider github issue)$/.test(item.title)));
});

test("corrected October data and edition distinguish NAP enhancements from GA", () => {
  const data = JSON.parse(fs.readFileSync(path.join(__dirname, "collected", "2026-10.json"), "utf8"));
  const generator = new NewsletterGenerator(2026, 10);
  generator.data = data;
  const ga = generator.generateGAAnnouncements();
  assert.equal((ga.match(/\*\*\[/g) || []).length, 3);
  assert.doesNotMatch(ga, /Node Auto Provisioning|NAP|Karpenter/);
  assert.match(generator.generateBehavioralChanges(), /Capacity Buffers/);
  const edition = fs.readFileSync(path.join(__dirname, "newsletters", "2026", "2026-10.md"), "utf8");
  const gaSection = edition.split("## ✅ General Availability Announcements")[1].split("\n---")[0];
  assert.equal((gaSection.match(/\*\*\[/g) || []).length, 3);
  assert.doesNotMatch(gaSection, /NAP|Node Auto Provisioning/);
  assert.doesNotMatch(edition, /NAP reaches general availability|NAP general availability transition|12 features reaching General Availability|18 platform announcements/);
  assert.match(edition, /Capacity Buffers CRD/);
});

test("community blog generation deduplicates alternate TechCommunity URLs by post ID", () => {
  const generator = new NewsletterGenerator(2026, 11);
  generator.data = {
    techcommunity: [{
      title: "AKS networking announcement",
      url: "https://techcommunity.microsoft.com/blog/azurenetworkingblog/aks-networking-announcement/4571806",
      summary: "The full source summary.",
      source: "TechCommunity",
    }],
    techcommunity_search: [{
      title: "AKS networking announcement",
      url: "https://techcommunity.microsoft.com/blog/azurenetworkingblog/ct-p/4571806",
      summary: "A shorter search snippet.",
      source: "TechCommunity Search",
    }],
  };

  const section = generator.generateCommunityBlogs();
  assert.equal((section.match(/\*\*\[/g) || []).length, 1);
  assert.match(section, /\/aks-networking-announcement\/4571806/);
  assert.match(section, /The full source summary\./);
  assert.doesNotMatch(section, /\/ct-p\/4571806/);
});

test("release headings support both depths and retain nested evidence without promoting it", async () => {
  for (const heading of ["###", "####"]) {
    const collector = new ContentCollector(2026, 10);
    collector.collected.aks_releases = [{
      date: "2026-10-25",
      url: "https://example.com/release",
      body: `${heading} Features
* [Existing service](https://example.com/service) now supports additional settings:
  * [A child feature](https://example.com/child) is now generally available.
* [New capability](https://example.com/new) is now generally available.

${heading} Behavioral changes
* [Service defaults](https://example.com/defaults) now use explicit settings.
`,
    }];
    await collector._extractUpdatesFromReleases();
    assert.deepEqual(collector.collected.azure_updates.map(item => item.url), ["https://example.com/new"]);
    assert.equal(collector.collected.behavioral_changes.length, 2);
    assert.match(collector.collected.behavioral_changes[0].summary, /child feature/);
    assert.ok(!collector.collected.azure_updates.some(item => item.title.includes("Existing service")));
  }
});

test("GA announcement summaries do not publish pre-release limitations as current facts", async () => {
  const collector = new ContentCollector(2026, 11);
  collector._safeFetch = async () => ({
    json: async () => ({ value: [{
      id: 581130,
      title: "[Launched] Generally Available: Confidential VMs with Intel TDX support on AKS",
      generalAvailabilityDate: "2026-11-17",
      description: "Customers standardized on Intel TDX can't run those workloads on AKS node pools today, because images only support AMD SEV-SNP. AKS now adds Intel TDX support.",
    }] }),
  });

  await collector.collectAzureUpdates();
  const update = collector.collected.azure_updates[0];
  assert.equal(update.summary, "");
  assert.equal(update.suppressGeneratedDescription, true);

  const generator = new NewsletterGenerator(2026, 11);
  generator.data = collector.collected;
  const section = generator.generateGAAnnouncements();
  assert.match(section, /Generally Available: Confidential VMs with Intel TDX support on AKS/);
  assert.doesNotMatch(section, /can't run|only support AMD/);
  assert.doesNotMatch(section, /\[NEEDS DESCRIPTION\]/);
});

test("Azure Updates RSS is a labeled fallback only when the OData source is unavailable", async () => {
  const collector = new ContentCollector(2026, 12);
  collector._safeFetch = async url => {
    if (url.includes("/rss")) return {
      text: async () => `<rss><channel>
        <item><guid>100</guid><title>[In preview] AKS preview update</title>
          <description>Azure Kubernetes Service AKS update.</description>
          <pubDate>Mon, 07 Dec 2026 12:00:00 Z</pubDate></item>
        <item><guid>101</guid><title>[Launched] SQL Database update</title>
          <description>Database update for Azure SQL Database.</description>
          <pubDate>Tue, 08 Dec 2026 12:00:00 Z</pubDate></item>
      </channel></rss>`,
    };
    return null;
  };
  await collector.collectAzureUpdates();
  const rssItems = collector.collected.azure_updates.filter(item => item.source === "Azure Updates RSS");
  assert.equal(rssItems.length, 1);
  assert.equal(rssItems[0].url, "https://azure.microsoft.com/en-us/updates/100/");
  assert.equal(rssItems[0].date, "2026-12-07");
  assert.equal(collector.collected.metadata.azureUpdatesStatus, "partial");
});

test("Azure Updates pagination retrieves every AKS product page and filters availability dates locally", async () => {
  const collector = new ContentCollector(2026, 12);
  const requests = [];
  collector._safeFetch = async (url) => {
    requests.push(url);
    if (url.includes("$skip=0")) return {
      json: async () => ({
        "@odata.count": 101,
        value: [{
          id: "1",
          title: "Public Preview: December AKS update",
          description: "<p>AKS preview update.</p>",
          products: ["Azure Kubernetes Service (AKS)"],
          previewAvailabilityDate: "2026-12",
          generalAvailabilityDate: null,
          privatePreviewAvailabilityDate: null,
          status: "In preview",
        }],
      }),
    };
    if (url.includes("$skip=100")) return {
      json: async () => ({
        "@odata.count": 101,
        value: [{
          id: "2",
          title: "Generally Available: November AKS update",
          description: "<p>Older AKS update.</p>",
          products: ["Azure Kubernetes Service (AKS)"],
          previewAvailabilityDate: null,
          generalAvailabilityDate: "2026-11",
          privatePreviewAvailabilityDate: null,
          status: "Launched",
        }],
      }),
    };
    return { json: async () => ({ "@odata.count": 101, value: [] }) };
  };
  await collector.collectAzureUpdates();
  assert.equal(requests.length, 2);
  assert.ok(requests.every(url => url.includes("top=100") && url.includes("Azure%20Kubernetes%20Service")));
  assert.equal(collector.collected.azure_updates.filter(item => item.source === "Azure Updates").length, 1);
  assert.equal(collector.collected.azure_updates[0].id, undefined);
  assert.equal(collector.collected.azure_updates[0].date, "2026-12");
  assert.equal(collector.collected.metadata.azureUpdatesStatus, "partial");
});

test("Microsoft Foundry feed adds the official AKS public-preview announcement and rejects unrelated or out-of-window posts", async () => {
  const collector = new ContentCollector(2026, 12);
  collector._safeFetch = async () => ({
    text: async () => `<?xml version="1.0"?>
      <rss><channel>
        <item><title>Hosted agents on your own AKS cluster, in public preview</title>
          <link>https://devblogs.microsoft.com/foundry/hosted-agents-on-your-own-aks-public-preview/</link>
          <pubDate>Mon, 07 Dec 2026 12:00:00 +0000</pubDate>
          <description>Hosted agents in Foundry Agent Service can now be deployed to your own AKS cluster in public preview.</description>
        </item>
        <item><title>Foundry model performance update</title>
          <link>https://devblogs.microsoft.com/foundry/model-performance/</link>
          <pubDate>Tue, 08 Dec 2026 12:00:00 +0000</pubDate>
          <description>Model performance improved for managed infrastructure.</description>
        </item>
        <item><title>Another AKS preview</title>
          <link>https://devblogs.microsoft.com/foundry/another-aks-preview/</link>
          <pubDate>Tue, 05 Jan 2027 12:00:00 +0000</pubDate>
          <description>AKS preview update outside the December window.</description>
        </item>
      </channel></rss>`,
  });
  await collector.collectMicrosoftFoundryBlog();
  assert.equal(collector.collected.azure_updates.length, 1);
  assert.equal(collector.collected.azure_updates[0].title, "Hosted agents on your own AKS cluster, in public preview");
  assert.equal(collector.collected.azure_updates[0].source, "Microsoft Foundry Blog");
  assert.equal(collector.collected.azure_updates[0].url, "https://devblogs.microsoft.com/foundry/hosted-agents-on-your-own-aks-public-preview/");
  assert.match(collector.collected.azure_updates[0].summary, /public preview/);
});

test("Tavily search uses the exact month window, source domains, and published dates", async () => {
  const originalKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "test-key";
  try {
    const collector = new ContentCollector(2026, 11);
    const requests = [];
    collector._safeFetch = async (url, options) => {
      requests.push({ url, options });
      return { json: async () => ({ results: [
        {
          title: "Azure Kubernetes Service (AKS) | Microsoft Azure Blog",
          url: "https://azure.microsoft.com/en-us/blog/product/azure-kubernetes-service-aks?ep_filter_category=containers",
          published_date: "2026-11-18",
        },
        {
          title: "AKS networking update",
          url: "https://techcommunity.microsoft.com/blog/aksblog/123",
          content: "Azure Kubernetes Service AKS networking changes.",
          published_date: "2026-11-18",
        },
        {
          title: "AKS update outside month",
          url: "https://techcommunity.microsoft.com/blog/aksblog/december",
          content: "Azure Kubernetes Service AKS networking changes.",
          published_date: "2026-12-01",
        },
        {
          title: "AKS result on another domain",
          url: "https://example.com/blog/aks",
          content: "Azure Kubernetes Service AKS networking changes.",
          published_date: "2026-11-18",
        },
      ] }) };
    };

    await collector.collectTavilySearch();
    assert.equal(requests.length, 4);
    assert.ok(requests.every(({ url }) => url === "https://api.tavily.com/search"));
    const payload = JSON.parse(requests[0].options.body);
    assert.equal(payload.api_key, "test-key");
    assert.equal(payload.start_date, "2026-10-31");
    assert.equal(payload.end_date, "2026-12-01");
    assert.equal(payload.filter_by_published_date, true);
    assert.deepEqual(payload.include_domains, ["techcommunity.microsoft.com"]);
    assert.equal(collector.collected.techcommunity_search.length, 1);
    assert.equal(collector.collected.techcommunity_search[0].source, "Tavily Search");
    assert.equal(collector.collected.techcommunity_search[0].posted, "2026-11-18");
  } finally {
    if (originalKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = originalKey;
  }
});

test("web search falls back to Bing HTML when Tavily is not configured", async () => {
  const originalKey = process.env.TAVILY_API_KEY;
  delete process.env.TAVILY_API_KEY;
  try {
    const collector = new ContentCollector(2026, 11);
    const requests = [];
    collector._safeFetch = async url => {
      requests.push(url);
      return {
        text: async () => `<ul><li class="b_algo">
          <h2><a href="https://techcommunity.microsoft.com/blog/aksblog/123">AKS networking update</a></h2>
          <div class="b_caption"><p>Azure Kubernetes Service AKS networking changes.</p></div>
        </li></ul>`,
      };
    };

    await collector.collectTavilySearch();
    assert.equal(requests.length, 4);
    assert.ok(requests.every(url => url.startsWith("https://www.bing.com/search?")));
    assert.equal(collector.collected.techcommunity_search.length, 1);
    assert.equal(collector.collected.techcommunity_search[0].source, "Bing Search");
  } finally {
    if (originalKey !== undefined) process.env.TAVILY_API_KEY = originalKey;
  }
});

test("web search falls back to Bing HTML when Tavily is unavailable", async () => {
  const originalKey = process.env.TAVILY_API_KEY;
  process.env.TAVILY_API_KEY = "test-key";
  try {
    const collector = new ContentCollector(2026, 11);
    const requests = [];
    collector._safeFetch = async (url) => {
      requests.push(url);
      if (url === "https://api.tavily.com/search") return null;
      return {
        text: async () => `<ul><li class="b_algo">
          <h2><a href="https://techcommunity.microsoft.com/blog/aksblog/123">AKS networking update</a></h2>
          <div class="b_caption"><p>Azure Kubernetes Service AKS networking changes.</p></div>
        </li></ul>`,
      };
    };

    await collector.collectTavilySearch();
    assert.equal(requests.length, 8);
    assert.equal(requests.filter(url => url === "https://api.tavily.com/search").length, 4);
    assert.equal(requests.filter(url => url.startsWith("https://www.bing.com/search?")).length, 4);
    assert.equal(collector.collected.techcommunity_search.length, 1);
    assert.equal(collector.collected.techcommunity_search[0].source, "Bing Search");
  } finally {
    if (originalKey === undefined) delete process.env.TAVILY_API_KEY;
    else process.env.TAVILY_API_KEY = originalKey;
  }
});
