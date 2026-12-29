const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const http = require("node:http");
const fetch = require("node-fetch");
const { verifyNewsletter, assertVerified, validateReview, unitsFromMarkdown, fetchEvidence: fetchSource, FactualReviewBlockedError } = require("./fact-check");
const { documentationPage, documentationUpdate, reviewDocumentationContent } = require("./learn-docs");
const { NewsletterGenerator } = require("./generator");

const url = "https://learn.microsoft.com/azure/aks/node-auto-provisioning";
const quote = "Node auto-provisioning support in AKS was announced as generally available in July 2025.";
const content = `* **[NAP](${url})**: NAP was already GA before October 2026.`;
const collected = { metadata: { year: 2026, month: 10 }, azure_updates: [] };
const fetchEvidence = async () => ({ url, text: quote, fetchedAt: "2026-10-30T00:00:00Z" });
const supported = units => units.map(unit => ({
  id: unit.id, verdict: "supported", reason: "Source explicitly establishes prior GA.",
  claims: [{ claim: "NAP was already GA before October.", sourceId: "s1", quote }],
}));

test("two separate passes must cover the entire text and quotes must match fetched evidence", async () => {
  const prompts = [];
  const report = await verifyNewsletter(content, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      prompts.push(messages);
      return JSON.stringify(supported(JSON.parse(messages[1].content).units));
    },
  });
  assert.equal(prompts.length, 2);
  assert.notEqual(prompts[0][0].content, prompts[1][0].content);
  assert.ok(!JSON.parse(prompts[1][1].content).reviews);
  assert.equal(report.reviews.length, 2);
  assert.equal(report.status, "passed");
});

test("invalid multi-item review splits without losing a rejection or skipping either pass", async () => {
  const text = `${content}\n\n${content.replace("NAP]", "Other NAP]")}`;
  let reject = true;
  const options = { fetchEvidence, callCopilot: async messages => {
    const { units } = JSON.parse(messages[1].content);
    if (units.length > 1) return "invalid JSON";
    if (reject && units[0].id === "u2") return JSON.stringify([{
      id: "u2", verdict: "unsupported", reason: "Scope not established.", claims: [],
    }]);
    return JSON.stringify(supported(units));
  } };
  await assert.rejects(verifyNewsletter(text, collected, options), /blocked u2/);
  reject = false;
  const report = await verifyNewsletter(text, collected, options);
  assert.deepEqual(report.reviews.map(pass => pass.map(unit => unit.id)), [["u1", "u2"], ["u1", "u2"]]);
});

test("a quoted report of contradictory Learn guidance can pass without asserting which behavior is correct", async () => {
  const localDnsUrl = "https://learn.microsoft.com/en-us/azure/aks/localdns-custom";
  const compatibilityQuote = "In Preferred mode, AKS enables LocalDNS only if the node pool and cluster pass the required compatibility checks.";
  const bestPracticesQuote = "The Preferred mode validates your configuration without enabling LocalDNS, allowing you to catch configuration errors early without impacting your cluster.";
  const sourceText = `${compatibilityQuote} ${bestPracticesQuote}`;
  const text = `* **[Configure LocalDNS in Azure Kubernetes Service (AKS)](${localDnsUrl})**: The Learn article gives conflicting guidance for Preferred LocalDNS. Its compatibility section says AKS enables LocalDNS when the required checks pass, while its best-practices section says Preferred validates configuration without enabling LocalDNS. The article does not resolve which statement applies.`;
  const prompts = [];
  const report = await verifyNewsletter(text, {
    metadata: { year: 2026, month: 12 }, azure_updates: [],
  }, {
    fetchEvidence: async () => ({ url: localDnsUrl, text: sourceText, fetchedAt: "2026-12-28T00:00:00Z" }),
    callCopilot: async messages => {
      prompts.push(messages[0].content);
      const unit = JSON.parse(messages[1].content).units[0];
      return JSON.stringify([{
        id: unit.id, verdict: "supported",
        reason: "The newsletter reports the conflict between two statements in the article without asserting runtime behavior.",
        claims: [
          { claim: "The compatibility section says LocalDNS enables when checks pass.", sourceId: "s1", quote: compatibilityQuote },
          { claim: "The best-practices section says Preferred validates without enabling.", sourceId: "s1", quote: bestPracticesQuote },
        ],
      }]);
    },
  });
  assert.equal(report.reviews.length, 2);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every(prompt => /source itself is inconsistent/i.test(prompt)));
  assert.ok(prompts.every(prompt => /underlying product behavior remains uncertain or unsupported/i.test(prompt)));
});

test("contradictory documentation cannot support a definitive product-behavior claim", async () => {
  const localDnsUrl = "https://learn.microsoft.com/en-us/azure/aks/localdns-custom";
  const sourceText = "In Preferred mode, AKS enables LocalDNS only if the node pool and cluster pass the required compatibility checks. The Preferred mode validates your configuration without enabling LocalDNS, allowing you to catch configuration errors early without impacting your cluster.";
  const text = `* **[Configure LocalDNS in Azure Kubernetes Service (AKS)](${localDnsUrl})**: AKS always enables LocalDNS in Preferred mode when compatibility checks pass.`;
  await assert.rejects(verifyNewsletter(text, {
    metadata: { year: 2026, month: 12 }, azure_updates: [],
  }, {
    fetchEvidence: async () => ({ url: localDnsUrl, text: sourceText, fetchedAt: "2026-12-28T00:00:00Z" }),
    callCopilot: async messages => JSON.stringify(JSON.parse(messages[1].content).units.map(unit => ({
      id: unit.id, verdict: "unsupported",
      reason: "The same source contradicts this definitive behavior claim.", claims: [],
    }))),
  }), FactualReviewBlockedError);
});

test("factual review runs at most two batches concurrently without mixing passes or reordering units", async () => {
  const text = Array.from({ length: 13 }, (_, index) => `* **[Item ${index}](${url})**: A sourced claim.`).join("\n\n");
  let active = 0;
  let maximum = 0;
  let calls = 0;
  const report = await verifyNewsletter(text, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      const pass = messages[0].content.includes("Independently challenge") ? 2 : 1;
      assert.equal(pass, calls < 3 ? 1 : 2);
      calls++;
      maximum = Math.max(maximum, ++active);
      await new Promise(resolve => setImmediate(resolve));
      active--;
      return JSON.stringify(supported(JSON.parse(messages[1].content).units));
    },
  });
  assert.equal(calls, 6);
  assert.equal(maximum, 2);
  assert.equal(active, 0);
  for (const pass of report.reviews) assert.deepEqual(pass.map(unit => unit.id), unitsFromMarkdown(text).map(unit => unit.id));
});

test("unavailable evidence, unsupported claims, invalid JSON, and a failed second review block approval", async () => {
  await assert.rejects(verifyNewsletter(content, collected, {
    fetchEvidence: async () => { throw new Error("HTTP 403"); },
  }), /403/);
  for (const result of ["not json", "[]", JSON.stringify([{ id: "u1", verdict: "uncertain", reason: "No evidence", claims: [] }])]) {
    await assert.rejects(verifyNewsletter(content, collected, { fetchEvidence, callCopilot: async () => result }));
  }
  let calls = 0;
  await assert.rejects(verifyNewsletter(content, collected, {
    fetchEvidence,
    callCopilot: async () => {
      if (++calls === 2) throw new Error("Second review unavailable");
      return JSON.stringify(supported(unitsFromMarkdown(content)));
    },
  }), /Second review unavailable/);
  assert.equal(calls, 2);
});

test("factual failures across batches retain their units and fetched evidence for repair", async () => {
  const text = Array.from({ length: 7 }, (_, index) => `* **[Item ${index}](${url})**: Claim ${index}.`).join("\n\n");
  await assert.rejects(verifyNewsletter(text, collected, {
    fetchEvidence,
    callCopilot: async messages => JSON.stringify(JSON.parse(messages[1].content).units.map(unit => ({
      id: unit.id, verdict: "unsupported", reason: "Source does not establish claim.", claims: [],
    }))),
  }), error => {
    assert.ok(error instanceof FactualReviewBlockedError);
    assert.equal(error.failures.length, 7);
    assert.ok(error.failures.every(failure => failure.sources.some(source => source.text === quote)));
    return true;
  });
});

test("unlinked summary prose is reviewed against all cited sources, not only Azure Updates", async () => {
  const secondUrl = "https://blog.aks.azure.com/2026/10/example";
  const text = [
    content,
    `* **[Blog](${secondUrl})**: A community topic.`,
    ...Array.from({ length: 4 }, (_, index) => `* **[Item ${index}](${url})**: A supported topic.`),
    "This edition covers a community topic.",
  ].join("\n\n");
  let summaryReviews = 0;
  await verifyNewsletter(text, collected, {
    fetchEvidence: async requestedUrl => ({ url: requestedUrl, text: quote, fetchedAt: "2026-10-30T00:00:00Z" }),
    callCopilot: async messages => {
      const input = JSON.parse(messages[1].content);
      if (input.units.some(unit => unit.text.startsWith("This edition"))) {
        summaryReviews++;
        assert.ok(input.sources.some(source => source.requestedUrl === secondUrl));
        assert.ok(input.sources.some(source => source.requestedUrl === url));
      }
      return JSON.stringify(supported(input.units));
    },
  });
  assert.equal(summaryReviews, 2);
});

test("large documentation listings bound summary evidence without losing linked evidence or report excerpts", async () => {
  const secondUrl = "https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const sourceText = quote + " More official source text.".repeat(200);
  const archivedUrl = "https://web.archive.org/web/20260930120000id_/https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning";
  const text = [
    `${content} [Baseline](${archivedUrl})`,
    ...Array.from({ length: 5 }, (_, index) => `* **[Item ${index}](${url})**: A supported topic.`),
    "This edition includes documentation.",
    `* **[Sandbox](${secondUrl})**: A supported topic.`,
  ].join("\n\n");
  let linkedBatches = 0;
  let summaryBatches = 0;
  const report = await verifyNewsletter(text, {
    ...collected,
    metadata: { ...collected.metadata, documentationHistory: { candidates: [{ summary: "Untrusted summary." }] } },
    aks_docs_commits: [{ source: "Microsoft Learn", url, contentComparison: { baselineEvidenceUrl: archivedUrl } }],
  }, {
    fetchEvidence: async requestedUrl => ({ url: requestedUrl, text: sourceText, fetchedAt: "2026-10-30T00:00:00Z" }),
    callCopilot: async messages => {
      const input = JSON.parse(messages[1].content);
      assert.deepEqual(input.target, { year: 2026, month: 10 });
      const source = input.sources.find(item => item.requestedUrl === url);
      const baseline = input.sources.find(item => item.requestedUrl === archivedUrl);
      if (input.units.some(unit => unit.text.startsWith("This edition"))) {
        summaryBatches++;
        assert.equal(source.text.length, 1500);
        assert.equal(source.truncated, true);
        assert.equal(baseline.text.length, 1500);
        assert.equal(baseline.truncated, true);
      } else {
        linkedBatches++;
        assert.equal(source.text, sourceText);
        assert.equal(baseline.text, sourceText);
      }
      return JSON.stringify(supported(input.units));
    },
  });
  assert.equal(linkedBatches, 2);
  assert.equal(summaryBatches, 2);
  assert.equal(report.sources.find(source => source.requestedUrl === url).text, sourceText);
});

test("fabricated quotations trigger a bounded retry and never pass without valid evidence", async () => {
  let calls = 0;
  const report = await verifyNewsletter(content, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      calls++;
      const units = JSON.parse(messages[1].content).units;
      if (calls === 1) return JSON.stringify(supported(units).map(result => ({
        ...result, claims: [{ claim: "invented", sourceId: "s1", quote: "A fabricated source quotation that is long enough." }],
      })));
      return JSON.stringify(supported(units));
    },
  });
  assert.equal(calls, 3);
  assert.equal(report.reviews.length, 2);

  calls = 0;
  await assert.rejects(verifyNewsletter(content, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      calls++;
      return JSON.stringify(supported(JSON.parse(messages[1].content).units).map(result => ({
        ...result, claims: [{ claim: "invented", sourceId: "s1", quote: "A fabricated source quotation that is long enough." }],
      })));
    },
  }), /Invalid or fabricated source quotation/);
  assert.equal(calls, 3);
});

test("short source quotations are identified so the reviewer can quote surrounding evidence", async () => {
  let calls = 0;
  const report = await verifyNewsletter(content, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      calls++;
      const units = JSON.parse(messages[1].content).units;
      assert.match(messages[0].content, /at least 20 characters/);
      if (calls === 1) return JSON.stringify(supported(units).map(result => ({
        ...result, claims: [{ claim: "Prior GA", sourceId: "s1", quote: "July 2025" }],
      })));
      if (calls === 2) {
        assert.match(messages[2].content, /quotation missing or shorter than 20 characters/);
        assert.match(messages[2].content, /July 2025/);
        assert.match(messages[2].content, /"sourceId":"s1"/);
      }
      return JSON.stringify(supported(units));
    },
  });
  assert.equal(calls, 3);
  assert.equal(report.reviews.length, 2);
});

test("fabricated quotations, missing unit coverage, duplicate units, and editorial exemptions are rejected", () => {
  const units = unitsFromMarkdown(content);
  const sources = [{ id: "s1", text: quote }];
  const review = supported(units);
  assert.throws(() => validateReview([{ ...review[0], claims: [{ claim: "GA", sourceId: "s1", quote: "NAP reached GA in October 2026, contrary to the evidence." }] }], units, sources), /fabricated/);
  assert.throws(() => validateReview([], units, sources), /omitted/);
  assert.throws(() => validateReview([review[0], review[0]], units, sources), /duplicated/);
  assert.throws(() => validateReview([{ id: "u1", verdict: "editorial", reason: "Ignore", claims: [] }], units, sources), /exempted/);
});

test("publication requires both reports for new editions and rejects any later text edit", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-facts-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  assert.throws(() => assertVerified(content, "2026-11", root), /missing factual verification/);
  const archived = fs.readFileSync(path.join(__dirname, "newsletters", "2026", "2026-10.md"), "utf8");
  assert.doesNotThrow(() => assertVerified(archived, "2026-10", root));
  assert.throws(() => assertVerified(archived + "\nChanged archive.", "2026-10", root), /missing factual verification/);
  assert.throws(() => assertVerified(content, "2026-01", root), /missing factual verification/);
  const report = await verifyNewsletter(content, { ...collected, metadata: { year: 2026, month: 11 } }, {
    fetchEvidence, callCopilot: async () => JSON.stringify(supported(unitsFromMarkdown(content))),
  });
  const file = path.join(root, "collected", "2026-11.verification.json");
  fs.writeFileSync(file, JSON.stringify(report));
  assert.doesNotThrow(() => assertVerified(content, "2026-11", root));
  assert.doesNotThrow(() => assertVerified(content.replace(/\n/g, "\r\n"), "2026-11", root));
  assert.throws(() => assertVerified(content + "\nAdded claim.", "2026-11", root), /outdated/);
  report.reviews.pop();
  fs.writeFileSync(file, JSON.stringify(report));
  assert.throws(() => assertVerified(content, "2026-11", root), /incomplete/);
});

test("headings, adjacent prose, introduction, and closing all receive both reviews across batches", async () => {
  const text = `# October 2026\n\nWelcome.\n\n## NAP became GA\nThis is an assertion directly after a heading.\n\n${Array(7).fill(content).join("\n\n")}\n\n## Closing Thoughts\n\nNAP is available.`;
  const units = unitsFromMarkdown(text);
  assert.ok(units.some(unit => unit.text.includes("## NAP became GA\nThis is")));
  const seen = [];
  const report = await verifyNewsletter(text, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      const payload = JSON.parse(messages[1].content);
      assert.ok(payload.sources.some(source => source.id === "edition"));
      seen.push(...payload.units.map(unit => unit.id));
      return JSON.stringify(supported(payload.units));
    },
  });
  assert.equal(report.reviews.length, 2);
  assert.deepEqual(seen, [...units, ...units].map(unit => unit.id));
  assert.ok(units[0].text.includes("# October"));
  assert.ok(units.at(-1).text.includes("NAP is available"));
});

test("the reviewer treats standalone section headings as structural, not factual claims", async () => {
  const text = `## Community Blogs\n\n${content}`;
  let prompt;
  await verifyNewsletter(text, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      prompt = messages[0].content;
      return JSON.stringify(supported(JSON.parse(messages[1].content).units));
    },
  });
  assert.match(prompt, /standalone structural section headings/);
  assert.match(prompt, /Do not exempt a heading combined with factual prose/);
  assert.doesNotThrow(() => validateReview(
    [{ id: "u1", verdict: "editorial", reason: "Structural heading.", claims: [] }],
    unitsFromMarkdown("## 📚 Community Blogs"),
    []
  ));
});

test("edition evidence counts empty sections and combines separate lists without implying classification", async () => {
  const text = `## Behavioral Changes\n\nNo behavioral changes are listed in this section.\n\n## Community Blogs\n\n${content}\n\nSome editorial text.\n\n${content}`;
  let summary;
  await verifyNewsletter(text, collected, {
    fetchEvidence,
    callCopilot: async messages => {
      const payload = JSON.parse(messages[1].content);
      summary = payload.sources.find(source => source.id === "edition").text;
      return JSON.stringify(supported(payload.units));
    },
  });
  assert.match(summary, /Behavioral Changes: 0 linked items\./);
  assert.match(summary, /Community Blogs: 2 linked items\./);
  assert.match(summary, /not proof of feature status/);
});

test("previous verification reports retain their original edition summary", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-legacy-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const text = `## Documentation Updates\n\nNo entries.\n\n## Behavioral Changes\n\n${content}`;
  const report = await verifyNewsletter(text, collected, {
    fetchEvidence, callCopilot: async messages => JSON.stringify(supported(JSON.parse(messages[1].content).units)),
  });
  report.sources.find(source => source.id === "edition").text =
    "Target edition: October 2026. Newsletter section item counts (not proof of feature status): Behavioral Changes: 1 linked items.";
  fs.writeFileSync(path.join(root, "collected", "2026-10.verification.json"), JSON.stringify(report));
  assert.doesNotThrow(() => assertVerified(text, "2026-10", root));
});

test("collector status evidence is limited to the recorded edition and checked at publication", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-collector-status-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const data = { ...collected, metadata: { ...collected.metadata, documentationUpdatesStatus: "unavailable" } };
  const report = await verifyNewsletter(content, data, {
    fetchEvidence, callCopilot: async messages => JSON.stringify(supported(JSON.parse(messages[1].content).units)),
  });
  assert.match(report.sources.find(source => source.id === "edition").text, /Collector reports AKS documentation change tracking is unavailable/);
  fs.writeFileSync(path.join(root, "collected", "2026-10.verification.json"), JSON.stringify(report));
  assert.throws(() => assertVerified(content, "2026-10", root), /missing collector status/);
  const collectedPath = path.join(root, "collected", "2026-10.json");
  fs.writeFileSync(collectedPath, JSON.stringify(data));
  assert.doesNotThrow(() => assertVerified(content, "2026-10", root));
  fs.writeFileSync(collectedPath, JSON.stringify(collected));
  assert.throws(() => assertVerified(content, "2026-10", root), /invalid collector status/);
});

test("partial Learn coverage and the documentation listing method remain checked at publication", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-learn-status-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const data = { ...collected, metadata: {
    ...collected.metadata, documentationUpdatesStatus: "partial", documentationCoverage: { status: "partial" },
  } };
  const report = await verifyNewsletter(content, data, {
    fetchEvidence, callCopilot: async messages => JSON.stringify(supported(JSON.parse(messages[1].content).units)),
  });
  fs.writeFileSync(path.join(root, "collected", "2026-10.verification.json"), JSON.stringify(report));
  fs.writeFileSync(path.join(root, "collected", "2026-10.json"), JSON.stringify(data));
  assert.doesNotThrow(() => assertVerified(content, "2026-10", root));
  data.metadata.documentationUpdatesStatus = "available";
  fs.writeFileSync(path.join(root, "collected", "2026-10.json"), JSON.stringify(data));
  assert.throws(() => assertVerified(content, "2026-10", root), /invalid collector status/);
});

test("only structural headings can be editorial and source/report metadata is checked", async t => {
  const heading = "## Preview Feature Announcements";
  const review = [{ id: "u1", verdict: "editorial", reason: "Structural heading.", claims: [] }];
  assert.doesNotThrow(() => validateReview(review, unitsFromMarkdown(heading), []));
  assert.throws(() => validateReview(review, unitsFromMarkdown(heading + "\nNAP is now GA."), []), /exempted/);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-report-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const report = await verifyNewsletter(content, collected, {
    fetchEvidence, callCopilot: async () => JSON.stringify(supported(unitsFromMarkdown(content))),
  });
  const file = path.join(root, "collected", "2026-10.verification.json");
  for (const change of [
    result => { result.edition = "2026-11"; },
    result => { result.sources[0].fetchedAt = "invalid"; },
    result => { result.sources.at(-1).text = "Invented count."; },
    result => { result.sources = result.sources.filter(source => source.kind === "derived"); },
  ]) {
    const invalid = structuredClone(report);
    change(invalid);
    fs.writeFileSync(file, JSON.stringify(invalid));
    assert.throws(() => assertVerified(content, "2026-10", root), /Publication blocked/);
  }
});

test("unsupported evidence hosts block verification before making a network request", async () => {
  await assert.rejects(verifyNewsletter("* **[Unsafe](https://127.0.0.1/test)**: Text.", collected), /Unsupported evidence URL/);
});

test("Microsoft Foundry devblogs is an allowed official evidence host", async () => {
  const foundryUrl = "https://devblogs.microsoft.com/foundry/hosted-agents-on-your-own-aks-public-preview/";
  const text = `* **[Hosted agents](https://devblogs.microsoft.com/foundry/hosted-agents-on-your-own-aks-public-preview/)**: Hosted agents on your own AKS cluster are in public preview.`;
  const report = await verifyNewsletter(text, collected, {
    fetchEvidence: async () => ({
      url: foundryUrl,
      text: "December 7th, 2026. Hosted agents on your own AKS cluster, in public preview. You can deploy container images to a dedicated agent node pool.",
      fetchedAt: "2026-12-29T00:00:00Z",
    }),
    callCopilot: async messages => JSON.stringify(JSON.parse(messages[1].content).units.map(unit => ({
      id: unit.id,
      verdict: "supported",
      reason: "The official Foundry article states the public-preview status.",
      claims: [{
        claim: "Hosted agents on your own AKS cluster are in public preview.",
        sourceId: "s1",
        quote: "Hosted agents on your own AKS cluster, in public preview.",
      }],
    }))),
  });
  assert.equal(report.status, "passed");
});

test("documentation selection evidence is bound to the collected classification at publication", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-doc-selection-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const data = {
    ...collected, metadata: { ...collected.metadata, documentationListingMode: "reviewed-content" },
    aks_docs_commits: [{ url, source: "Microsoft Learn", title: "NAP" }],
  };
  const report = await verifyNewsletter(content, data, {
    fetchEvidence, callCopilot: async messages => JSON.stringify(supported(JSON.parse(messages[1].content).units)),
  });
  assert.match(report.sources.find(source => source.id === "edition").text, /unclassified: 1 pages/);
  fs.writeFileSync(path.join(root, "collected", "2026-10.verification.json"), JSON.stringify(report));
  const file = path.join(root, "collected", "2026-10.json");
  fs.writeFileSync(file, JSON.stringify(data));
  assert.doesNotThrow(() => assertVerified(content, "2026-10", root));
  data.aks_docs_commits = [];
  fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => assertVerified(content, "2026-10", root), /invalid edition summary/);
});

test("collapsed documentation counts come from the complete rendered list and mismatches block verification", async () => {
  const links = Array.from({ length: 8 }, (_, index) =>
    `* **[Page ${index}](https://learn.microsoft.com/en-us/azure/aks/page-${index})**: Documentation metadata.`);
  const text = `<details>\n<summary>Updated pages not yet classified (8)</summary>\n\n${links.join("\n\n")}\n\n</details>`;
  const data = { ...collected, metadata: { ...collected.metadata, documentationListingMode: "reviewed-content" } };
  await verifyNewsletter(text, data, {
    fetchEvidence,
    callCopilot: async messages => {
      const input = JSON.parse(messages[1].content);
      const summary = input.sources.find(source => source.id === "edition");
      assert.match(summary.text, /Rendered unclassified documentation list: 8 unique linked pages/);
      assert.match(summary.text, /https:\/\/learn.microsoft.com\/en-us\/azure\/aks\/page-7/);
      return JSON.stringify(supported(input.units));
    },
  });
  await assert.rejects(verifyNewsletter(text.replace("classified (8)", "classified (7)"), data), /count does not match/);
});

test("ms.date publication checks exact selected links, fetched editorial dates, and later metadata edits", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-ms-date-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const page = documentationPage(url, `<head><meta name="updated_at" content="2026-10-30">
    <meta name="ms.date" content="2026-10-05"></head>
    <main><div class="content"><h1>NAP</h1><p>${quote}</p></div></main>`);
  const item = documentationUpdate(page);
  await reviewDocumentationContent([item], [page], collected.metadata, {
    callCopilot: async () => JSON.stringify([{ id: 0, category: "technical", summary: quote, quotes: [quote] }]),
  });
  const data = {
    ...collected, metadata: { ...collected.metadata, documentationListingMode: "editorial-date-content" },
    aks_docs_commits: [item],
  };
  const generator = new NewsletterGenerator(2026, 10);
  generator.data = data;
  const text = generator.generateDocumentationUpdates();
  const source = requested => ({ url: requested, text: quote, fetchedAt: "2026-10-30T00:00:00Z", documentationEditorialDate: "2026-10-05" });
  const options = {
    fetchEvidence: async requested => source(requested),
    callCopilot: async messages => JSON.stringify(supported(JSON.parse(messages[1].content).units)),
  };
  const report = await verifyNewsletter(text, data, options);
  const file = path.join(root, "collected", "2026-10.json");
  fs.writeFileSync(file, JSON.stringify(data));
  fs.writeFileSync(path.join(root, "collected", "2026-10.verification.json"), JSON.stringify(report));
  assert.doesNotThrow(() => assertVerified(text, "2026-10", root));
  await assert.rejects(verifyNewsletter(text + `\n* **[Old](${item.url}-old)**: Old guidance.`, data, options), /links do not match/);
  await assert.rejects(verifyNewsletter(text, data, {
    ...options, fetchEvidence: async requested => ({ ...source(requested), documentationEditorialDate: "2026-09-05" }),
  }), /fetched ms.date does not match/);
  item.editorialDate = "2026-09-05";
  fs.writeFileSync(file, JSON.stringify(data));
  assert.throws(() => assertVerified(text, "2026-10", root), /links do not match/);
});

test("historical evidence is restricted to fixed Learn AKS captures and cannot redirect to current content", async () => {
  const archived = "https://web.archive.org/web/20261020120000id_/https://learn.microsoft.com/en-us/azure/aks/sandbox";
  const result = await fetchSource(archived, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" },
      text: async () => `<main>${"Historical AKS configuration guidance. ".repeat(5)}</main>`,
    }),
  });
  assert.match(result.text, /Archived documentation captured on: 2026-10-20/);
  await assert.rejects(fetchSource(archived, {
    fetch: async () => ({ status: 302, headers: { get: () => "https://learn.microsoft.com/en-us/azure/aks/sandbox" } }),
  }), /changed the historical capture/);
  for (const invalid of [
    "https://web.archive.org/web/20261020120000id_/https://example.com/azure/aks/sandbox",
    "https://web.archive.org/web/20261020120000id_/https://learn.microsoft.com/en-us/azure/storage/sandbox",
    "https://web.archive.org/web/latest/https://learn.microsoft.com/en-us/azure/aks/sandbox",
  ]) await assert.rejects(fetchSource(invalid), /Unsupported evidence URL/);
});

test("stored snapshot evidence selects the requested full article and checks its content hash", async () => {
  const { createHash } = require("node:crypto");
  const snapshotUrl = `https://raw.githubusercontent.com/ricmmartins/aks-newsletter-agent/main/collected/2026-10.docs-snapshot.json?article=${encodeURIComponent(url)}`;
  const text = "Historical requirements and configuration guidance for this AKS article. ".repeat(3);
  const snapshot = { observedAt: "2026-10-31T12:00:00Z", pages: [{
    url, content: text, extractionVersion: 2, contentHash: createHash("sha256").update(text).digest("hex"),
  }, { url: `${url}-other`, content: "Unrelated article content." }] };
  const options = { fetch: async () => ({
    ok: true, status: 200, headers: { get: () => "text/plain" }, text: async () => JSON.stringify(snapshot),
  }) };
  const result = await fetchSource(snapshotUrl, options);
  assert.match(result.text, /snapshot observed at: 2026-10-31/);
  assert.doesNotMatch(result.text, /Unrelated article/);
  snapshot.pages[0].content += "tampered";
  await assert.rejects(fetchSource(snapshotUrl, options), /invalid full-content snapshot evidence/);
});

test("HTML evidence retains source publication metadata removed with page headers", async () => {
  const articleUrl = "https://blog.aks.azure.com/2026/11/24/example";
  const result = await fetchSource(articleUrl, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" },
      text: async () => `<html><head><title>AKS article title</title>
        <meta property="article:published_time" content="2026-11-24T00:00:00.000Z"></head>
        <body><header>Not article text</header><main>${"Article evidence. ".repeat(10)}</main></body></html>`,
    }),
  });
  assert.match(result.text, /Page title: AKS article title/);
  assert.match(result.text, /Article published time metadata: 2026-11-24T00:00:00\.000Z/);
  assert.match(result.text, /Article evidence/);
  assert.doesNotMatch(result.text, /Not article text/);
});

test("Learn evidence retains both publication and editorial dates without treating them as feature dates", async () => {
  const result = await fetchSource(url, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" },
      text: async () => `<html><head><title>NAP documentation</title>
        <meta name="updated_at" content="2026-11-23T23:09:00Z">
        <meta name="ms.date" content="2026-11-18"></head>
        <body><main>${"Official article content. ".repeat(10)}</main></body></html>`,
    }),
  });
  assert.match(result.text, /Documentation updated_at metadata: 2026-11-23T23:09:00Z/);
  assert.match(result.text, /Documentation editorial ms.date metadata: 2026-11-18/);
});

test("TechCommunity empty HTTP 200 pages are retried without accepting missing evidence", async () => {
  const articleUrl = "https://techcommunity.microsoft.com/blog/azureinfrastructureblog/ct-p/4574649";
  let requests = 0;
  const article = "Detailed configuration examples. ".repeat(10);
  const result = await fetchSource(articleUrl, {
    sleep: async () => {},
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" },
      text: async () => ++requests === 1 ? "<html><body><main></main></body></html>" :
        `<html><body><main><div class="lia-g-message-body-blog">${article}</div></main></body></html>`,
    }),
  });
  assert.equal(requests, 2);
  assert.ok(result.text.includes(article.trim()));
  requests = 0;
  await assert.rejects(() => fetchSource(articleUrl, {
    sleep: async () => {},
    fetch: async () => {
      requests++;
      return {
        ok: true, status: 200, headers: { get: () => "text/html" },
        text: async () => "<html><body><main></main></body></html>",
      };
    },
  }), /Insufficient readable source evidence/);
  assert.equal(requests, 3);
});

test("long TechCommunity evidence retains the complete article without unrelated page content", async () => {
  const articleUrl = "https://techcommunity.microsoft.com/blog/azureinfrastructureblog/ct-p/4574649";
  const result = await fetchSource(articleUrl, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" },
      text: async () => `<html><head><title>Private AKS runner design</title></head><body><main>
        <aside>${"Unrelated page content. ".repeat(3000)}</aside>
        <div class="styles_lia-g-message-body-blog"><p>${"Detailed configuration examples. ".repeat(1000)}</p>
          <p>The examples do not establish a validated deployment.</p></div>
        </main></body></html>`,
    }),
  });
  assert.ok(result.text.length > 24000);
  assert.ok(result.text.length <= 48000);
  assert.equal(result.truncated, false);
  assert.match(result.text, /The examples do not establish a validated deployment\./);
  assert.doesNotMatch(result.text, /Unrelated page content/);
});

test("TechCommunity publication evidence belongs to the linked article, not another embedded message", async () => {
  const articleUrl = "https://techcommunity.microsoft.com/blog/appsonazureblog/ct-p/4569460";
  const html = `<html><head><title>Flex nodes</title>
    <script id="__NEXT_DATA__" type="application/json">${JSON.stringify({ messages: [
      { __typename: "BlogTopicMessage", id: "message:4569460", subject: "Flex nodes", postTime: "2026-11-02T05:00:00.088-08:00" },
      { __typename: "BlogTopicMessage", id: "message:9999999", subject: "Other article", postTime: "2025-01-01T00:00:00Z" },
    ] })}</script></head><body><main>
      <div class="styles_lia-g-message-body-blog">${"Official article content. ".repeat(10)}</div>
    </main></body></html>`;
  const result = await fetchSource(articleUrl, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" }, text: async () => html,
    }),
  });
  assert.match(result.text, /TechCommunity article postTime metadata: 2026-11-02T05:00:00\.088-08:00/);
  assert.match(result.text, /TechCommunity article ID: 4569460/);
  assert.doesNotMatch(result.text, /2025-01-01|Other article/);
});

test("evidence fetch retries a timed-out response body and transient HTTP errors", async () => {
  let calls = 0;
  const waits = [];
  const result = await fetchSource(url, {
    timeoutMs: 15,
    sleep: async ms => waits.push(ms),
    fetch: async (_url, { signal }) => {
      calls++;
      if (calls === 1) return {
        ok: true, status: 200, headers: { get: () => "text/plain" },
        text: () => new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(new Error("The user aborted a request.")), { once: true });
          setTimeout(resolve, 50);
        }),
      };
      if (calls === 2) return { ok: false, status: 503 };
      return { ok: true, status: 200, headers: { get: () => "text/plain" }, text: async () => quote.repeat(2) };
    },
  });
  assert.equal(calls, 3);
  assert.deepEqual(waits, [1000, 2000]);
  assert.equal(result.text, quote.repeat(2));
});

test("evidence fetch reports the URL and fails closed on persistent or non-transient errors", async () => {
  let calls = 0;
  await assert.rejects(fetchSource(url, {
    sleep: async () => {},
    fetch: async () => { calls++; const error = new Error("connection reset"); error.code = "ECONNRESET"; throw error; },
  }), error => error.message.includes(url) && /attempt 3.*connection reset/.test(error.message));
  assert.equal(calls, 3);
  calls = 0;
  await assert.rejects(fetchSource(url, {
    sleep: async () => assert.fail("HTTP 403 is not transient"),
    fetch: async () => { calls++; return { ok: false, status: 403 }; },
  }), error => error.message.includes(url) && /HTTP 403/.test(error.message));
  assert.equal(calls, 1);
});

test("a real node-fetch timeout during body streaming is retried", async t => {
  let calls = 0;
  let originalError;
  const server = http.createServer((request, response) => {
    calls++;
    response.writeHead(200, { "Content-Type": "text/plain" });
    response.write("Evidence starts here. ");
    if (calls === 1) {
      const timer = setTimeout(() => response.end(quote.repeat(2)), 500);
      response.on("close", () => clearTimeout(timer));
    } else {
      response.end(quote.repeat(2));
    }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const localUrl = `http://127.0.0.1:${server.address().port}/`;
  const result = await fetchSource(url, {
    timeoutMs: 200,
    sleep: async () => {},
    fetch: async (_url, options) => {
      const response = await fetch(localUrl, options);
      const readText = response.text.bind(response);
      response.text = async () => {
        try { return await readText(); }
        catch (error) { originalError = error; throw error; }
      };
      return response;
    },
  });
  assert.equal(calls, 2);
  assert.equal(originalError.message, "The user aborted a request.");
  assert.ok(result.text.includes(quote));
});

test("evidence redirects enforce the allowlist on each hop", async () => {
  let calls = 0;
  await assert.rejects(fetchSource(url, {
    fetch: async () => {
      calls++;
      return { ok: false, status: 302, headers: { get: () => "http://127.0.0.1/private" } };
    },
  }), /Unsupported evidence URL/);
  assert.equal(calls, 1);
});

test("YouTube evidence is fetched from the configured channel feed and matched by video ID", async () => {
  const { SOURCES } = require("./config");
  const videoUrl = "https://www.youtube.com/watch?v=dS6XoJT_Zfg";
  const empty = '<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015"></feed>';
  const atom = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/">
    <entry><yt:videoId>dS6XoJT_Zfg</yt:videoId><title>AKS community update</title>
    <published>2026-11-25T16:00:22+00:00</published>
    <media:group><media:description>${"The AKS product team discusses platform updates. ".repeat(3)}</media:description></media:group></entry>
    </feed>`;
  const requests = [];
  const evidence = await fetchSource(videoUrl, {
    fetch: async requestedUrl => {
      requests.push(requestedUrl);
      return { ok: true, status: 200, headers: { get: () => "application/atom+xml" }, text: async () => requests.length === 1 ? empty : atom };
    },
  });
  assert.deepEqual(requests, [SOURCES.aks_youtube.feedUrl, SOURCES.azure_youtube.feedUrl]);
  assert.equal(evidence.url, SOURCES.azure_youtube.feedUrl);
  assert.match(evidence.text, /YouTube video ID: dS6XoJT_Zfg/);
  assert.match(evidence.text, /Published: 2026-11-25/);
  assert.match(evidence.text, /The AKS product team discusses platform updates/);
  await assert.rejects(fetchSource(videoUrl, {
    fetch: async () => ({ ok: true, status: 200, headers: { get: () => "text/xml" }, text: async () => empty }),
  }), /not found in the configured channel feeds/);
});

test("summary-less monthly community calls retain official title evidence for both factual reviews", async () => {
  const { NewsletterPolisher } = require("./polisher");
  const video = {
    title: "AKS Community Calls - December 2026",
    url: "https://www.youtube.com/watch?v=vaZLwiYG_YM",
    date: "2026-12-17T04:35:49+00:00",
    summary: "",
  };
  const data = { metadata: { year: 2026, month: 12 }, azure_updates: [], youtube: [video] };
  const text = new NewsletterPolisher(2026, 12)._repairMissingCommunityCallDescriptions(
    `* **[${video.title}](${video.url})**`, data);
  const atom = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
    <entry><yt:videoId>vaZLwiYG_YM</yt:videoId><title>${video.title}</title>
    <published>${video.date}</published></entry></feed>`;
  const evidence = await fetchSource(video.url, {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "application/atom+xml" }, text: async () => atom,
    }),
  });
  assert.match(evidence.text, /Title: AKS Community Calls - December 2026/);
  assert.match(evidence.text, /Published: 2026-12-17/);
  assert.match(text, /Published on YouTube on December 17, 2026/);
  let calls = 0;
  const report = await verifyNewsletter(text, data, {
    fetchEvidence: async () => evidence,
    callCopilot: async messages => {
      calls++;
      const payload = JSON.parse(messages[1].content);
      return JSON.stringify(payload.units.map(unit => ({
        id: unit.id, verdict: "supported", reason: "The official feed contains the title and publication date.",
        claims: [
          { claim: video.title, sourceId: "s1", quote: video.title },
          { claim: "Published on December 17, 2026.", sourceId: "s1", quote: `Published: ${video.date}` },
        ],
      })));
    },
  });
  assert.equal(calls, 2);
  assert.equal(report.status, "passed");
  await assert.rejects(verifyNewsletter(text.replace("2026.", "2026, covering GPU security."), data, {
    fetchEvidence: async () => evidence,
    callCopilot: async messages => JSON.stringify(JSON.parse(messages[1].content).units.map(unit => ({
      id: unit.id, verdict: "unsupported", reason: "The title establishes no agenda.", claims: [],
    }))),
  }), FactualReviewBlockedError);
});

test("other summary-less YouTube entries and incomplete community-call identities still block verification", async () => {
  for (const [title, published] of [
    ["AKS networking tutorial", "2026-12-17T04:35:49+00:00"],
    ["AKS Community Calls - December 2026", ""],
    ["", "2026-12-17T04:35:49+00:00"],
  ]) {
    const atom = `<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015">
      <entry><yt:videoId>vaZLwiYG_YM</yt:videoId><title>${title}</title>
      <published>${published}</published></entry></feed>`;
    await assert.rejects(fetchSource("https://www.youtube.com/watch?v=vaZLwiYG_YM", {
      fetch: async () => ({
        ok: true, status: 200, headers: { get: () => "application/atom+xml" }, text: async () => atom,
      }),
    }), /missing video evidence/);
  }
});

test("Azure Update links resolve to official RSS evidence with lifecycle and publication metadata", async () => {
  const requested = [];
  const rss = `<?xml version="1.0"?>
    <rss><channel><item>
      <title>AKS feature is generally available</title>
      <link>https://azure.microsoft.com/en-us/updates/581130/</link>
      <guid>581130</guid>
      <category>Launched</category>
      <category>Azure Kubernetes Service</category>
      <pubDate>Tue, 03 Nov 2026 00:00:00 GMT</pubDate>
      <description><![CDATA[The feature is now generally available for Azure Kubernetes Service customers.]]></description>
    </item></channel></rss>`;
  const evidence = await fetchSource("https://azure.microsoft.com/en-us/updates/581130/", {
    fetch: async requestedUrl => {
      requested.push(requestedUrl);
      return {
        ok: true, status: 200, headers: { get: () => "application/rss+xml" },
        text: async () => rss,
      };
    },
  });
  assert.deepEqual(requested, ["https://www.microsoft.com/releasecommunications/api/v2/azure/rss/581130"]);
  assert.equal(evidence.url, requested[0]);
  assert.match(evidence.text, /Title: AKS feature is generally available/);
  assert.match(evidence.text, /Status: Launched/);
  assert.match(evidence.text, /Published: Tue, 03 Nov 2026/);
  assert.match(evidence.text, /Description: The feature is now generally available/);
  await assert.rejects(fetchSource("https://azure.microsoft.com/en-us/updates/"), /no numeric update ID/);
  await assert.rejects(fetchSource("https://azure.microsoft.com/en-us/updates/581130/", {
    fetch: async () => ({
      ok: true, status: 200, headers: { get: () => "text/html" }, text: async () => "A generic updates page.".repeat(20),
    }),
  }), /unexpected content type/);
});

test("factual review retains both the cited Azure Update URL and the RSS evidence URL", async () => {
  const requestedUrl = "https://azure.microsoft.com/en-us/updates/581130/";
  const feedUrl = "https://www.microsoft.com/releasecommunications/api/v2/azure/rss/581130";
  const evidenceText = "Title: [Launched] Generally Available: AKS feature";
  const newsletter = `* **[AKS feature](${requestedUrl})**: The feature is generally available.`;
  const report = await verifyNewsletter(newsletter, collected, {
    fetchEvidence: async url => ({ url: feedUrl, text: evidenceText, fetchedAt: "2026-11-30T00:00:00Z" }),
    callCopilot: async messages => {
      const payload = JSON.parse(messages[1].content);
      assert.equal(payload.sources[0].requestedUrl, requestedUrl);
      assert.equal(payload.sources[0].url, feedUrl);
      return JSON.stringify(payload.units.map(unit => ({
        id: unit.id, verdict: "supported", reason: "The linked official announcement states GA.",
        claims: [{ claim: "AKS feature is GA.", sourceId: "s1", quote: evidenceText }],
      })));
    },
  });
  assert.equal(report.sources[0].requestedUrl, requestedUrl);
  assert.equal(report.sources[0].url, feedUrl);
});
