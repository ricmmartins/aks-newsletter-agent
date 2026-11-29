const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { NewsletterPolisher } = require("./polisher");
const { verifyAndSaveReport, saveVerifiedPolish } = require("./run");
const { assertVerified, FactualReviewBlockedError } = require("./fact-check");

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

test("unsafe repairs and non-factual errors never bypass the blocking gate", async t => {
  const { root, polisher, content, reportPath } = fixture(t);
  const unitText = content.split("\n").find(line => /^\* \*\*\[.+\]\(https?:\/\/.+\)\*\*: /.test(line)).trim();
  t.mock.method(polisher, "_callModel", async () => "* **[Replacement](https://example.com/)**: Unsupported.");
  await assert.rejects(saveVerifiedPolish(polisher, content, async () => {
    throw new FactualReviewBlockedError([{ unit: { id: "u1", text: unitText }, reason: "unsupported", sources: [] }]);
  }), /Unsafe factual repair/);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, "utf8")).status, "pending");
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
  }), /Unsafe factual repair/);
  assert.equal(fs.readFileSync(polisher.draftPath, "utf8"), content);
});
