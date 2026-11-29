const cheerio = require("cheerio");
const { createHash } = require("node:crypto");

const ROOT = "https://learn.microsoft.com/en-us/azure/aks/";
const normalize = text => text.replace(/\s+/g, " ").trim();
const contentHash = text => createHash("sha256").update(text).digest("hex");

function learnUrl(value) {
  const url = new URL(value, ROOT);
  if (url.protocol !== "https:" || url.hostname !== "learn.microsoft.com" ||
      url.username || url.password || url.port) return null;
  if (url.pathname.startsWith("/azure/aks/")) url.pathname = `/en-us${url.pathname}`;
  if (!url.pathname.startsWith("/en-us/azure/aks/") || url.pathname.endsWith(".json")) return null;
  url.search = "";
  url.hash = "";
  return url.href;
}

function operationalNotices(paragraphs) {
  return [...new Set(paragraphs.map(normalize).filter(text =>
    text.length >= 40 && text.length <= 1500 &&
    /\b(?:no longer|deprecated|retir(?:ed|ement)|breaking change|by default|automatically|must|required|upgrades?)\b/i.test(text) &&
    /\b(?:starting|beginning|effective|after|before|from|as of|on)\b/i.test(text) &&
    /\b(?:20\d{2}|Kubernetes\s+\d+\.\d+)\b/i.test(text)
  ))];
}

function documentationUrls(toc) {
  const urls = new Set();
  function visit(node) {
    if (!node || typeof node !== "object") return;
    if (typeof node.href === "string") {
      const url = learnUrl(node.href);
      if (url) urls.add(url);
    }
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value === "object") visit(value);
    }
  }
  visit(toc);
  return [...urls].sort();
}

function documentationPage(url, html) {
  const $ = cheerio.load(html);
  const article = $("main .content").first();
  const title = article.find("h1").first().text().trim();
  const updatedAt = $('meta[name="updated_at"]').attr("content") || "";
  const editorialDate = $('meta[name="ms.date"]').attr("content") || "";
  if (!title || !article.length || !Number.isFinite(Date.parse(updatedAt))) {
    throw new Error(`Learn page is missing article content or update metadata: ${url}`);
  }
  article.find("script,style,nav,.metadata,.feedback-section").remove();
  const text = normalize(article.text());
  const canonical = $('link[rel="canonical"]').attr("href");
  const canonicalUrl = canonical ? learnUrl(canonical) : learnUrl(url);
  if (!canonicalUrl) throw new Error(`Learn page has an unsupported canonical URL: ${url}`);
  const blocks = article.find("h1,h2,h3,h4,p,li,pre,table")
    .map((_, el) => normalize($(el).text())).get().filter(Boolean);
  const notices = operationalNotices(article.find("p,li").map((_, el) => $(el).text()).get());
  return {
    url: canonicalUrl, title, updatedAt, editorialDate,
    summary: $('meta[name="description"]').attr("content")?.trim() || "",
    excerpt: text.slice(0, 2000),
    content: text, blocks, contentHash: contentHash(text),
    notices: [...new Set(notices)],
  };
}

function documentationUpdate(page) {
  return {
    title: page.title, url: page.url, date: page.updatedAt,
    summary: page.summary, summaryIsMetadata: true,
    source: "Microsoft Learn",
    commitContext: `Published page updated_at: ${page.updatedAt}. Editorial ms.date: ${page.editorialDate}. ` +
      "These dates describe documentation, not a feature announcement or effective date. " +
      `Current page excerpt (not a historical diff): ${page.excerpt}`,
  };
}

async function collectLearnDocumentation(request, inWindow, previous = null) {
  const response = await request(`${ROOT}toc.json`);
  if (!response) throw new Error("AKS Learn documentation index is unavailable.");
  const urls = documentationUrls(await response.json());
  if (!urls.length) throw new Error("AKS Learn documentation index contains no AKS pages.");
  const pages = [];
  const failures = [];
  let cursor = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (cursor < urls.length) {
      const url = urls[cursor++];
      const response = await request(url);
      if (!response) {
        failures.push({ url, reason: "Page fetch failed" });
        continue;
      }
      try {
        pages.push(documentationPage(url, await response.text()));
      } catch (error) {
        console.warn(`AKS Learn documentation page skipped: ${error.message}`);
        failures.push({ url, reason: error.message });
      }
    }
  }));
  const uniquePages = [...new Map(pages.map(page => [page.url, page])).values()]
    .sort((a, b) => a.url.localeCompare(b.url));
  const oldPages = new Map((previous?.pages || []).map(page => [page.url, page]));
  const updates = uniquePages.filter(page => inWindow(page.updatedAt)).map(documentationUpdate);
  const behavioral = [];
  for (const page of uniquePages.filter(page => inWindow(page.updatedAt))) {
    const oldPage = oldPages.get(page.url);
    // Without a previous observation, an existing notice cannot be called a new change.
    if (!oldPage) continue;
    const added = page.notices.filter(notice => !(oldPage.notices || []).includes(notice));
    if (added.length) behavioral.push({
      title: page.title, url: page.url, date: page.updatedAt,
      summary: added.join(" "),
      source: "Microsoft Learn documentation comparison",
      documentationNotice: true,
      comparisonContext: "Newly observed operational wording in documentation. Preserve stated effective dates; " +
        "do not infer that the behavior began this month or that the wording is a new announcement.",
    });
  }
  return {
    updates, behavioral,
    snapshot: {
      schemaVersion: 2,
      observedAt: new Date().toISOString(),
      pages: uniquePages.map(({ excerpt, summary, ...page }) => page),
      coverage: { indexedPages: urls.length, fetchedPages: pages.length, failures },
    },
    coverage: {
      status: failures.length ? "partial" : "available",
      indexedPages: urls.length, fetchedPages: pages.length, failures,
      uniquePages: uniquePages.length,
      baselineAvailable: !!previous,
    },
  };
}

function comparePages(page, baseline, observedAt, evidenceUrl) {
  if (!page.content || !Array.isArray(page.blocks) ||
      !baseline.content || !Array.isArray(baseline.blocks) ||
      baseline.contentHash !== contentHash(baseline.content) ||
      baseline.blocks.some(block => typeof block !== "string" || !baseline.content.includes(block))) return null;
  const oldBlocks = new Set(baseline.blocks);
  const newBlocks = new Set(page.blocks);
  return {
    url: page.url, baselineObservedAt: observedAt, baselineEvidenceUrl: evidenceUrl,
    baselineContentHash: baseline.contentHash, currentContentHash: page.contentHash,
    status: page.contentHash === baseline.contentHash ? "unchanged" : "changed",
    added: page.blocks.filter(block => !oldBlocks.has(block)),
    removed: baseline.blocks.filter(block => !newBlocks.has(block)),
    interpretation: "A content difference is not proof of a new feature or behavioral change. " +
      "Editorial versus technical changes require review of both versions.",
  };
}

function digestCandidates(html, digestUrl, start, end) {
  const $ = cheerio.load(html);
  const candidates = [];
  $("h3 a").each((_, element) => {
    const href = $(element).attr("href");
    if (!href) return;
    const url = learnUrl(href);
    if (!url) return;
    const block = $(element).closest("table");
    const detected = block.text().match(/Detected:\s*(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2})\s+UTC/);
    if (!detected) throw new Error(`Documentation digest is missing a detection date: ${digestUrl}`);
    const detectedAt = `${detected[1]}T${detected[2]}:00Z`;
    if (new Date(detectedAt) < start || new Date(detectedAt) > end) return;
    candidates.push({
      url, detectedAt, digestUrl,
      summary: normalize(block.find("p").filter((_, el) => $(el).text().trim() !== "Summary").text()),
      evidenceRole: "Third-party AI summary; discovery only, not factual evidence or a product announcement date.",
    });
  });
  return candidates;
}

async function collectDocumentationHistory(request, start, end, snapshot, previous = null, options = {}) {
  const candidates = [];
  const failures = [];
  const digests = new Set();
  const tracker = "https://pixelrobots.co.uk";
  // The archive has ten weekly posts per page. Stop once it reaches older weeks.
  for (let page = 1; page <= 12; page++) {
    const archiveUrl = `${tracker}/category/weekly-docs-updates/${page === 1 ? "" : `page/${page}/`}`;
    const response = await request(archiveUrl);
    if (!response) {
      failures.push({ url: archiveUrl, reason: "Supplemental archive unavailable" });
      break;
    }
    const $ = cheerio.load(await response.text());
    let reachedOlderWeeks = false;
    let foundWeeks = false;
    $("h2 a").each((_, element) => {
      const url = new URL($(element).attr("href") || "", tracker);
      const dates = url.pathname.match(/\/azure-container-services-docs-weekly-update-(\d{4}-\d{2}-\d{2})-to-(\d{4}-\d{2}-\d{2})\/$/);
      if (url.origin !== tracker || !dates) return;
      foundWeeks = true;
      if (new Date(`${dates[2]}T23:59:59Z`) < start) reachedOlderWeeks = true;
      else if (new Date(dates[1]) <= end) digests.add(url.href);
    });
    if (!foundWeeks) {
      failures.push({ url: archiveUrl, reason: "No recognizable weekly digest links" });
      break;
    }
    if (reachedOlderWeeks) break;
    if (page === 12) failures.push({ url: archiveUrl, reason: "Supplemental archive pagination limit reached" });
  }
  for (const url of digests) {
    const response = await request(url);
    if (!response) {
      failures.push({ url, reason: "Supplemental digest unavailable" });
      continue;
    }
    try {
      candidates.push(...digestCandidates(await response.text(), url, start, end));
    } catch (error) {
      failures.push({ url, reason: error.message });
    }
  }
  const oldPages = new Map((previous?.pages || []).map(page => [page.url, page]));
  const candidateUrls = new Set(candidates.map(candidate => candidate.url));
  const knownUrls = new Set(snapshot.pages.map(page => page.url));
  const discoveredPages = [];
  for (const url of candidateUrls) {
    if (knownUrls.has(url)) continue;
    try {
      const response = await request(url);
      if (!response) throw new Error("Discovered Learn page unavailable");
      const page = documentationPage(url, await response.text());
      if (knownUrls.has(page.url)) continue;
      knownUrls.add(page.url);
      discoveredPages.push(page);
    } catch (error) {
      failures.push({ url, reason: error.message });
    }
  }
  const pages = [...snapshot.pages, ...discoveredPages]
    .filter(page => new Date(page.updatedAt) >= start && new Date(page.updatedAt) <= end);
  const comparisons = [];
  const unavailable = [];
  const pause = options.sleep || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  let archiveUnavailable = false;
  for (const page of pages) {
      const oldPage = oldPages.get(page.url);
      const existing = oldPage && comparePages(page, oldPage, previous.observedAt, "stored-documentation-snapshot");
      if (existing) {
        comparisons.push(existing);
        continue;
      }
      if (!candidateUrls.has(page.url)) continue;
      if (archiveUnavailable) {
        unavailable.push({ url: page.url, reason: "Archive lookups stopped after a fetch failure" });
        continue;
      }
      const timestamp = new Date(start.getTime() - 1000).toISOString().replace(/\D/g, "").slice(0, 14);
      const availabilityUrl = `https://archive.org/wayback/available?url=${encodeURIComponent(page.url)}&timestamp=${timestamp}`;
      try {
        await pause(1000);
        const response = await request(availabilityUrl);
        if (!response) {
          archiveUnavailable = true;
          throw new Error("Public archive lookup unavailable; remaining archive requests stopped");
        }
        const capture = (await response.json()).archived_snapshots?.closest;
        if (!capture?.available || !/^\d{14}$/.test(capture.timestamp || "")) {
          unavailable.push({ url: page.url, reason: "No archived baseline available" });
          continue;
        }
        const time = capture.timestamp;
        const capturedAt = `${time.slice(0, 4)}-${time.slice(4, 6)}-${time.slice(6, 8)}T${time.slice(8, 10)}:${time.slice(10, 12)}:${time.slice(12, 14)}Z`;
        if (new Date(capturedAt) >= start) {
          unavailable.push({ url: page.url, reason: "Closest archive capture is after the month began" });
          continue;
        }
        // Construct the replay URL from the validated date and official page, never a returned destination.
        const archiveUrl = `https://web.archive.org/web/${time}id_/${page.url}`;
        await pause(1000);
        const replay = await request(archiveUrl);
        if (!replay) throw new Error("Archived page unavailable");
        if (replay.url && !replay.url.startsWith(`https://web.archive.org/web/${time}`)) {
          throw new Error("Archive replay did not retain the requested historical capture");
        }
        const baseline = documentationPage(page.url, await replay.text());
        if (baseline.url !== page.url || new Date(baseline.updatedAt) > new Date(capturedAt)) {
          throw new Error("Archived metadata does not match the requested historical page");
        }
        const comparison = comparePages(page, baseline, capturedAt, archiveUrl);
        if (!comparison) throw new Error("Full article content is missing or inconsistent; comparison unavailable");
        comparisons.push(comparison);
      } catch (error) {
        failures.push({ url: page.url, reason: error.message });
      }
  }
  if (failures.length) console.warn(`Supplemental documentation history is partial: ${failures.length} lookup(s) failed.`);
  return {
    status: failures.length ? "partial" : "available", candidates, discoveredPages,
    comparisons: comparisons.sort((a, b) => a.url.localeCompare(b.url)),
    unavailable, failures,
    interpretation: "Supplemental history is incomplete. Detection dates and AI summaries do not prove when a product changed.",
  };
}

module.exports = {
  collectLearnDocumentation, collectDocumentationHistory, documentationUrls,
  documentationPage, documentationUpdate, digestCandidates, operationalNotices,
};
