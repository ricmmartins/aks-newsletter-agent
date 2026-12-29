const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NewsletterPolisher } = require("./polisher");
const { verifyAndSaveReport, saveVerifiedPolish, prepareDocumentationSummaries } = require("./run");
const { assertVerified, FactualReviewBlockedError, verifyNewsletter } = require("./fact-check");
const { documentationPage } = require("./learn-docs");
const { NewsletterGenerator } = require("./generator");
const { unitsFromMarkdown } = require("./fact-check");

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "newsletter-runner-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  fs.mkdirSync(path.join(root, "collected"));
  const polisher = new NewsletterPolisher(2026, 10, {
    collectedPath: path.join(root, "collected", "2026-10.json"),
    draftPath: path.join(root, "draft.md"),
  });
  const content = fs.readFileSync(path.join(__dirname, "newsletters", "2026", "2026-10.md"), "utf8");
  fs.writeFileSync(polisher.draftPath, content);
  fs.writeFileSync(polisher.collectedPath, JSON.stringify({ metadata: { year: 2026, month: 10 }, azure_updates: [] }));
  return { root, polisher, content, reportPath: path.join(root, "collected", "2026-10.verification.json") };
}

test("generate-without-polish still reviews and retains all target-month documentation summaries", async () => {
  const pages = Array.from({ length: 23 }, (_, index) => documentationPage(
    `https://learn.microsoft.com/en-us/azure/aks/page-${index}`,
    `<html><head><meta name="updated_at" content="2026-12-20">
      <meta name="ms.date" content="2026-12-07">
      <meta name="description" content="Metadata description ${index}."></head>
      <body><main><div class="content"><h1>AKS page ${index}</h1>
      <p>Use AKS configuration guidance ${index} to operate supported node pools and workloads safely.</p></div></main></body></html>`
  ));
  const data = { metadata: { year: 2026, month: 12 }, aks_docs_commits: [], azure_updates: [] };
  await prepareDocumentationSummaries(data, pages, { year: 2026, month: 12 }, {
    callCopilot: async messages => {
      const input = JSON.parse(messages[1].content);
      return JSON.stringify(input.map(item => ({
        id: item.id,
        category: "technical",
        summary: `AKS guidance ${item.id} describes supported node-pool configuration and operational constraints.`,
        quotes: ["Use AKS configuration guidance"],
      })));
    },
  });
  assert.equal(data.aks_docs_commits.length, 23);
  assert.equal(data.aks_docs_commits.filter(item => item.contentReview?.category === "technical").length, 23);
  assert.equal(data.metadata.documentationListingMode, "editorial-date-content");
  const generator = new NewsletterGenerator(2026, 12);
  generator.data = data;
  const articles = unitsFromMarkdown(generator.generateDocumentationUpdates()).filter(unit => unit.text.startsWith("* **["));
  assert.equal(articles.length, 23);
  assert.ok(articles.every(unit => !unit.text.includes("\n")));
});

test("a failed recheck revokes previous approval and preserves the existing edition", async t => {
  const { root, polisher, content, reportPath } = fixture(t);
  assert.doesNotThrow(() => assertVerified(content, "2026-10", root));
  fs.writeFileSync(reportPath, JSON.stringify({ status: "passed" }));
  await assert.rejects(verifyAndSaveReport(polisher, content, async () => {
    assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "pending");
    throw new Error("Second review rejected a claim.");
  }), /rejected/);
  assert.throws(() => assertVerified(content, "2026-10", root), /Publication blocked/);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
});

test("verify-only saves a successful report without changing text and rejects mismatched metadata", async t => {
  const { polisher, content, reportPath } = fixture(t);
  const report = { status: "passed", reviews: [[], []] };
  await verifyAndSaveReport(polisher, content, async (text, data) => {
    assert.equal(text, content);
    assert.equal(data.metadata.month, 10);
    return report;
  });
  assert.deepEqual(JSON.parse(fs.readFileSync(reportPath, "utf8")), report);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
  fs.writeFileSync(polisher.collectedPath, JSON.stringify({ metadata: { year: 2026, month: 11 } }));
  await assert.rejects(verifyAndSaveReport(polisher, content, async () => {
    assert.fail("Should not call the model for another edition's metadata.");
  }), /does not match/);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "pending");
});

test("failed verification preserves the unapproved polished candidate without changing the draft", async t => {
  const { root, polisher, content, reportPath } = fixture(t);
  const candidatePath = path.join(root, "collected", "2026-10.candidate.md");
  const polished = `${content}\nPolished candidate.`;
  await assert.rejects(saveVerifiedPolish(polisher, polished, async () => {
    throw new Error("Evidence timed out");
  }), /timed out/);
  assert.equal(fs.readFileSync(candidatePath, "utf8"), polished);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "pending");
  assert.throws(() => assertVerified(polished, "2026-10", root), /Publication blocked/);
});

test("successful verification saves the polished draft and removes its candidate", async t => {
  const { root, polisher, content } = fixture(t);
  const candidatePath = path.join(root, "collected", "2026-10.candidate.md");
  const polished = `${content}\nPolished candidate.`;
  await saveVerifiedPolish(polisher, polished, async () => ({ status: "passed" }));
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), polished);
  assert.equal(fs.existsSync(candidatePath), false);
});

test("rejected descriptions are repaired and both factual reviews are rerun before saving", async t => {
  const { root, polisher, content } = fixture(t);
  const unitText = content.split("\n").find(line => /^\* \*\*\[.+\]\(https?:\/\/.+\)\*\*: /.test(line)).trim();
  assert.ok(unitText);
  const prefix = unitText.match(/^(\* \*\*\[[^\]]+\]\([^)]+\)\*\*):/)[1];
  const repaired = `${prefix}: The article describes the supported update.`;
  t.mock.method(polisher, "_callModel", async messages => {
    assert.match(messages[1].content, /incorrect lifecycle claim/);
    return repaired;
  });
  let calls = 0;
  await saveVerifiedPolish(polisher, content, async text => {
    calls++;
    if (calls === 1) throw new FactualReviewBlockedError([{
      unit: { id: "u1", text: unitText },
      reason: "incorrect lifecycle claim",
      sources: [{ id: "s1", text: "The article describes the supported update." }],
    }]);
    assert.ok(text.includes(repaired));
    return { status: "passed", reviews: [[], []] };
  });
  assert.equal(calls, 2);
  assert.ok(fs.readFileSync(polisher.draftPath, "utf8").includes(repaired));
  assert.equal(fs.existsSync(path.join(root, "collected", "2026-10.candidate.md")), false);
});

test("a malformed networking repair retries with plain prose and preserves the original tracked link", async t => {
  const { polisher, content } = fixture(t);
  const prefix = "* **[NAP networking](https://learn.microsoft.com/en-us/azure/aks/node-auto-provisioning-networking?utm_campaign=2026-12)**: ";
  const item = prefix + "Node public IPs are unsupported.";
  const description = "The node public IP restriction applies to dual-stack clusters.";
  const answers = ["Use `spec.vnetSubnetID`.", "* **[Changed](https://example.com)**: Unsupported.", description];
  t.mock.method(polisher, "_callModel", async () => answers.shift());
  let calls = 0;
  await saveVerifiedPolish(polisher, `${content}\n\n${item}`, async text => {
    if (!calls++) throw new FactualReviewBlockedError([{
      unit: { id: "u35", text: item }, reason: "Missing dual-stack scope", sources: [{ id: "s1", text: description }],
    }]);
    assert.ok(text.endsWith(prefix + description));
    return { status: "passed", reviews: [[], []] };
  });
  assert.equal(calls, 2);
  assert.equal(answers.length, 0);
});

test("rejected closing prose is repaired without changing links and rechecked", async t => {
  const { polisher, content } = fixture(t);
  const candidate = `${content}\n\n## Closing Thoughts\n\nThe edition covers unsupported topics.\n`;
  const unitText = "The edition covers unsupported topics.";
  t.mock.method(polisher, "_callModel", async messages => {
    assert.match(messages[1].content, /unsupported topics/);
    return "The edition covers supported topics.";
  });
  let calls = 0;
  await saveVerifiedPolish(polisher, candidate, async text => {
    if (++calls === 1) throw new FactualReviewBlockedError([{
      unit: { id: "u48", text: unitText }, reason: "unsupported topics", sources: [],
    }]);
    assert.ok(text.includes("The edition covers supported topics."));
    return { status: "passed", reviews: [[], []] };
  });
  assert.equal(calls, 2);
});

test("repairs a rejected video bullet with an indented publication date and rechecks the full candidate", async t => {
  const { root, polisher, content } = fixture(t);
  const bullet = "* **[AKS Community Calls - December 2026](https://www.youtube.com/watch?v=vaZLwiYG_YM)**";
  const unitText = `${bullet}: The December 2026 session in the AKS community-call series.\n  Published on YouTube: December 17, 2026.`;
  const candidate = `${content}\n\n## Watch & Learn\n\n${unitText}\n`;
  t.mock.method(polisher, "_callModel", async messages => {
    const request = JSON.parse(messages[1].content);
    assert.equal(request.item, unitText);
    assert.match(request.review, /series/);
    return `${bullet}: Published on YouTube on December 17, 2026.`;
  });
  let calls = 0;
  await saveVerifiedPolish(polisher, candidate, async text => {
    calls++;
    if (calls === 1) throw new FactualReviewBlockedError([{
      unit: { id: "u25", text: unitText }, reason: "The source does not establish a series.",
      sources: [{ id: "s1", text: "Title: AKS Community Calls - December 2026 Published: 2026-12-17T04:35:49+00:00" }],
    }]);
    assert.ok(text.includes(`${bullet}: Published on YouTube on December 17, 2026.\n  Published on YouTube: December 17, 2026.`));
    assert.doesNotMatch(text, /community-call series/);
    return { status: "passed", reviews: [[], []] };
  });
  assert.equal(calls, 2);
  assert.match(fs.readFileSync(polisher.draftPath, "utf8"), /Published on YouTube on December 17, 2026/);
  assert.equal(fs.existsSync(path.join(root, "collected", "2026-10.candidate.md")), false);
});

test("video repair rejects extra or ambiguous continuation text", async t => {
  const { polisher, content } = fixture(t);
  const bullet = "* **[Video](https://www.youtube.com/watch?v=vaZLwiYG_YM)**: Unsupported.";
  t.mock.method(polisher, "_callModel", async () => assert.fail("Ambiguous units must not be repaired"));
  for (const suffix of [
    "\n  Published on YouTube: December 17, 2026. [Extra](https://example.com/claim).",
    "\n  Published on YouTube: December 17, 2026.\n  Extra claim.",
    "\n  * **[Other](https://example.com/other)**: Unsupported.",
  ]) {
    const unitText = bullet + suffix;
    await assert.rejects(saveVerifiedPolish(polisher, `${content}\n\n${unitText}\n`, async () => {
      throw new FactualReviewBlockedError([{
        unit: { id: "u25", text: unitText }, reason: "unsupported", sources: [],
      }]);
    }), /Cannot safely repair/);
  }
});

test("video repair reruns both actual factual review passes before saving", async t => {
  const { polisher } = fixture(t);
  const url = "https://www.youtube.com/watch?v=vaZLwiYG_YM";
  const entry = `* **[AKS Community Calls - December 2026](${url})**`;
  const candidate = Array.from({ length: 5 }, (_, i) =>
    `${entry}: ${i === 0 ? "An unsupported series claim." : "Published on YouTube on December 17, 2026."}${i === 0 ? "\n  Published on YouTube: December 17, 2026." : ""}`
  ).join("\n\n");
  const quote = "Published: 2026-12-17T04:35:49+00:00";
  t.mock.method(polisher, "_callModel", async () =>
    `${entry}: Published on YouTube on December 17, 2026.`);
  let reviewCalls = 0;
  const verify = (text, data) => verifyNewsletter(text, data, {
    fetchEvidence: async () => ({ url, text: quote, fetchedAt: "2026-12-28T00:00:00Z" }),
    callCopilot: async messages => {
      reviewCalls++;
      return JSON.stringify(JSON.parse(messages[1].content).units.map(unit =>
        unit.text.includes("unsupported series")
          ? { id: unit.id, verdict: "unsupported", reason: "Source does not establish a series.", claims: [] }
          : { id: unit.id, verdict: "supported", reason: "Publication date is in the feed.",
            claims: [{ claim: "Published on December 17, 2026.", sourceId: "s1", quote }] }
      ));
    },
  });
  await saveVerifiedPolish(polisher, candidate, verify);
  assert.equal(reviewCalls, 3);
  assert.doesNotMatch(fs.readFileSync(polisher.draftPath, "utf8"), /unsupported series/);
});

test("repairs all ten rejected units, including the observed video continuation, before both reviews", async t => {
  const { polisher } = fixture(t);
  const url = "https://www.youtube.com/watch?v=vaZLwiYG_YM";
  const video = `* **[AKS Community Calls - December 2026](${url})**: Published on YouTube on December 17, 2026.\n  Published on YouTube: December 17, 2026. The recording may cover an earlier session.`;
  const units = Array.from({ length: 9 }, (_, i) =>
    `* **[Video ${i}](${url})**: Unsupported claim ${i}.`);
  units.push(video);
  const candidate = units.join("\n\n");
  const failures = units.map((text, i) => ({
    unit: { id: `u${i + 1}`, text }, reason: `Unsupported claim ${i}.`,
    sources: [{ id: "s1", url, text: "Published: 2026-12-17T04:35:49+00:00" }],
  }));
  const seen = [];
  t.mock.method(polisher, "_callModel", async messages => {
    const request = JSON.parse(messages[1].content);
    seen.push(request.item);
    return `${request.item.split("\n")[0].split(": ")[0]}: Published on YouTube on December 17, 2026.`;
  });
  let attempts = 0;
  let reviewCalls = 0;
  const quote = "Published: 2026-12-17T04:35:49+00:00";
  await saveVerifiedPolish(polisher, candidate, async (text, data) => {
    if (++attempts === 1) throw new FactualReviewBlockedError(failures);
    assert.doesNotMatch(text, /Unsupported claim|recording may cover/);
    assert.ok(text.includes("  Published on YouTube: December 17, 2026."));
    return verifyNewsletter(text, data, {
      fetchEvidence: async () => ({ url, text: quote, fetchedAt: "2026-12-28T00:00:00Z" }),
      callCopilot: async messages => {
        reviewCalls++;
        return JSON.stringify(JSON.parse(messages[1].content).units.map(unit => ({
          id: unit.id, verdict: "supported", reason: "Publication date is in the feed.",
          claims: [{ claim: "Published on December 17, 2026.", sourceId: "s1", quote }],
        })));
      },
    });
  });
  assert.equal(attempts, 2);
  assert.equal(reviewCalls, 4);
  assert.deepEqual(seen, units);
  assert.doesNotMatch(fs.readFileSync(polisher.draftPath, "utf8"), /recording may cover/);
});

test("repairs and verifies a source conflict as a source-document fact, without deciding runtime behavior", async t => {
  const { polisher } = fixture(t);
  const url = "https://learn.microsoft.com/en-us/azure/aks/localdns-custom";
  const title = "* **[Configure LocalDNS in Azure Kubernetes Service (AKS)](https://learn.microsoft.com/en-us/azure/aks/localdns-custom)**";
  const reportPath = path.join(path.dirname(polisher.collectedPath), "2026-10.verification.json");
  const original = `${title}: LocalDNS always enables in Preferred mode when compatibility checks pass.`;
  const otherItems = Array.from({ length: 4 }, (_, index) =>
    `* **[Other LocalDNS item ${index}](https://learn.microsoft.com/en-us/azure/aks/localdns-custom)**: The article includes LocalDNS guidance.`);
  const compatibilityQuote = "In Preferred mode, AKS enables LocalDNS only if the node pool and cluster pass the required compatibility checks.";
  const bestPracticesQuote = "The Preferred mode validates your configuration without enabling LocalDNS, allowing you to catch configuration errors early without impacting your cluster.";
  const sourceText = `${compatibilityQuote} ${bestPracticesQuote}`;
  const candidate = Array.from({ length: 5 }, (_, index) =>
    index === 0 ? original : otherItems[index - 1]
  ).join("\n\n");
  t.mock.method(polisher, "_callModel", async messages => {
    assert.match(messages[0].content, /If the source contains contradictory guidance/);
    assert.match(messages[1].content, /Preferred mode/);
    assert.match(messages[1].content, /pass the required compatibility checks/);
    assert.match(messages[1].content, /without enabling LocalDNS/);
    return `${title}: The Learn article gives conflicting guidance for Preferred LocalDNS. Its compatibility section says AKS enables LocalDNS when the required checks pass, while its best-practices section says Preferred validates configuration without enabling LocalDNS. The article does not resolve which statement applies.`;
  });
  let attempts = 0;
  let reviewCalls = 0;
  await saveVerifiedPolish(polisher, candidate, async (text, data) => {
    attempts++;
    if (attempts <= 2) throw new FactualReviewBlockedError([{
      unit: { id: "u11", text: attempts === 1 ? original : text.split("\n\n")[0] },
      reason: attempts === 1
        ? "The source describes incompatible behavior. Report the source conflict without asserting the actual behavior."
        : "The repaired text must explicitly state that the article does not resolve which statement applies.",
      sources: [{ id: "s1", url, requestedUrl: url, text: sourceText }],
    }]);
    const fixed = text.split("\n\n").find(item => item.includes("localdns-custom"));
    assert.match(fixed, /gives conflicting guidance/);
    assert.match(fixed, /does not resolve which statement applies/);
    assert.doesNotMatch(fixed, /always enables|the actual behavior is/i);
    return verifyNewsletter(text, data, {
      fetchEvidence: async requestedUrl => ({
        url: requestedUrl, text: sourceText, fetchedAt: "2026-12-28T00:00:00Z",
      }),
      callCopilot: async messages => {
        reviewCalls++;
        const input = JSON.parse(messages[1].content);
        if (input.units.some(unit => unit.text.includes("localdns-custom"))) {
          assert.match(messages[0].content, /source itself is inconsistent/i);
          return JSON.stringify(input.units.map(unit => ({
            id: unit.id, verdict: "supported",
            reason: "The newsletter reports the conflicting source statements, not a definitive runtime behavior.",
            claims: [
              { claim: "The compatibility section says LocalDNS enables when checks pass.", sourceId: "s1", quote: compatibilityQuote },
              { claim: "The best-practices section says Preferred validates without enabling.", sourceId: "s1", quote: bestPracticesQuote },
            ],
          })));
        }
        return JSON.stringify(input.units.map(unit => ({
          id: unit.id, verdict: "supported", reason: "Source supports the item.",
          claims: [{ claim: "The source describes LocalDNS.", sourceId: "s1", quote: compatibilityQuote }],
        })));
      },
    });
  });
  assert.equal(attempts, 3);
  assert.equal(reviewCalls, 2);
  assert.match(fs.readFileSync(polisher.draftPath, "utf8"), /gives conflicting guidance/);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.status, "passed");
  assert.equal(report.repairAttempts.length, 2);
  assert.match(report.repairAttempts[0].failures[0].reason, /incompatible behavior/);
  assert.match(report.repairAttempts[1].failures[0].reason, /does not resolve/);
});

test("reports every rejection and retains safe partial repairs when a batch contains an unrepairable unit", async t => {
  const { root, polisher, content, reportPath } = fixture(t);
  const one = "* **[One](https://example.com/one)**: Unsupported one.";
  const two = "* **[Two](https://example.com/two)**: Unsupported two.";
  const heading = "## Unsupported 2026 announcement";
  const candidate = `${content}\n\n${one}\n\n${heading}\n\n${two}\n`;
  const failures = [one, heading, two].map((text, i) => ({
    unit: { id: `u${i + 1}`, text }, reason: `Reason ${i + 1}`,
    sources: [{ id: "s1", url: "https://example.com/source", text: "Source evidence." }],
  }));
  const repaired = [];
  t.mock.method(polisher, "_callModel", async messages => {
    const item = JSON.parse(messages[1].content).item;
    repaired.push(item);
    return `${item.split(": ")[0]}: Supported text.`;
  });
  await assert.rejects(saveVerifiedPolish(polisher, candidate, async () => {
    throw new FactualReviewBlockedError(failures);
  }), /u2: Reason 2/);
  assert.deepEqual(repaired, [one, two]);
  const report = JSON.parse(fs.readFileSync(reportPath, "utf8"));
  assert.equal(report.status, "blocked");
  assert.deepEqual(report.failures.map(failure => failure.reason), ["Reason 1", "Reason 2", "Reason 3"]);
  assert.equal(report.failures[0].sources[0].url, "https://example.com/source");
  assert.equal(report.failures[0].sources[0].excerpt, "Source evidence.");
  const partial = fs.readFileSync(path.join(root, "collected", "2026-10.candidate.md"), "utf8");
  assert.ok(partial.includes("* **[One](https://example.com/one)**: Supported text."));
  assert.ok(partial.includes("* **[Two](https://example.com/two)**: Supported text."));
  assert.ok(partial.includes(heading));
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
});

test("unsafe repairs and non-factual errors never bypass the blocking gate", async t => {
  const { root, polisher, content, reportPath } = fixture(t);
  const unitText = content.split("\n").find(line => /^\* \*\*\[.+\]\(https?:\/\/.+\)\*\*: /.test(line)).trim();
  t.mock.method(polisher, "_callModel", async () => "* **[Replacement](https://example.com/)**: Unsupported.");
  await assert.rejects(saveVerifiedPolish(polisher, content, async () => {
    throw new FactualReviewBlockedError([{ unit: { id: "u1", text: unitText }, reason: "unsupported", sources: [] }]);
  }), /unsafe factual repair/);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "blocked");
  assert.equal(fs.readFileSync(path.join(root, "collected", "2026-10.candidate.md"), "utf8"), content);
});

test("summary repairs cannot inject new Markdown content", async t => {
  const { polisher, content } = fixture(t);
  const candidate = `${content}\n\n## Closing Thoughts\n\nUnsupported summary.\n`;
  t.mock.method(polisher, "_callModel", async () => "Supported summary.\n\n## Injected heading");
  await assert.rejects(saveVerifiedPolish(polisher, candidate, async () => {
    throw new FactualReviewBlockedError([{
      unit: { id: "u48", text: "Unsupported summary." }, reason: "unsupported", sources: [],
    }]);
  }), /unsafe factual repair/);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
});
