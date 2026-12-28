const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NewsletterPolisher } = require("./polisher");
const { verifyAndSaveReport, saveVerifiedPolish } = require("./run");
const { assertVerified, FactualReviewBlockedError, verifyNewsletter } = require("./fact-check");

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
