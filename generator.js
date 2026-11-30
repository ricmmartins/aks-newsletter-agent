/**
 * AKS Newsletter Agent – Newsletter Generator
 * Assembles collected content into a Markdown newsletter following the canonical structure.
 */

const fs = require("fs");
const path = require("path");
const { SECTION_HEADERS, SOURCES, AKS_COMMUNITY_PATTERNS } = require("./config");
const { documentationSelection } = require("./learn-docs");

class NewsletterGenerator {
  constructor(year, month, collectedDir = "collected", outputDir = "newsletters") {
    this.year = year;
    this.month = month;
    this.monthName = new Date(year, month - 1).toLocaleString("en-US", { month: "long" });
    this.collectedDir = collectedDir;
    this.outputDir = outputDir;
    this.data = null;
    this.campaign = `${year}-${String(month).padStart(2, "0")}`;
  }

  /**
   * Append UTM tracking parameters to a URL for newsletter analytics.
   */
  _addUtm(url) {
    if (!url) return url;
    // Skip GitHub URLs (releases, commits, roadmap) and YouTube — UTM not useful there
    if (/github\.com|youtube\.com|youtu\.be/i.test(url)) return url;
    const tracked = new URL(url);
    tracked.searchParams.set("utm_source", "aksnewsletter");
    tracked.searchParams.set("utm_medium", "website");
    tracked.searchParams.set("utm_campaign", this.campaign);
    return tracked.toString();
  }

  loadCollectedData() {
    const inputFile = path.join(this.collectedDir, `${this.year}-${String(this.month).padStart(2, "0")}.json`);
    if (!fs.existsSync(inputFile)) {
      throw new Error(`No collected data found at ${inputFile}. Run collector first.`);
    }
    this.data = JSON.parse(fs.readFileSync(inputFile, "utf8"));
    return this.data;
  }

  _formatEntry(item) {
    const title = item.title || "Untitled";
    const url = item.url || "";
    let summary = item.summary || "";
    // Clean up newlines in summaries (e.g., multi-line blog excerpts)
    summary = summary.replace(/\s*\n\s*/g, " ").trim();
    // Remove HTML remnants from TechCommunity scraping
    summary = summary.replace(/<[^>]+>/g, "").trim();
    // Remove &nbsp; HTML entities
    summary = summary.replace(/&nbsp;/g, " ").trim();
    // Drop truncated short-link fragments from clipped video descriptions.
    summary = summary.replace(/\s*https?:\/\/aka\.\s*$/i, "").trim();

    // YouTube descriptions are occasionally truncated at the source. Keep the
    // Watch & Learn entry useful instead of publishing the broken fragment.
    if (
      /aks desktop/i.test(title) &&
      (!summary || summary.length < 20)
    ) {
      summary =
        "This walkthrough shows how AKS desktop simplifies deploying, managing, and scaling Kubernetes applications.";
    }

    // Detect metadata-like descriptions BEFORE other filters strip them
    let isMetadata = item.summaryIsMetadata || false;
    if (summary && /^learn (how to|about|the)\s/i.test(summary)) {
      isMetadata = true;
    }
    if (summary && /^in this (article|tutorial|guide)/i.test(summary)) {
      isMetadata = true;
    }

    // Remove summaries that are near-identical to the title
    if (summary) {
      const lowerSummary = summary.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
      const lowerTitle = title.toLowerCase().replace(/[^a-z0-9 ]/g, "").trim();
      if (lowerTitle.includes(lowerSummary) || lowerSummary.includes(lowerTitle)) {
        summary = "";
      }
      // Remove generic non-descriptions (one-liners that say nothing useful)
      if (/^(is now (generally )?available|is now in (public )?preview|is now (available|supported|enabled))\.?$/i.test(summary)) {
        summary = "";
      }
      // Catch slightly longer but still generic descriptions
      if (/^is now (available|supported|enabled|set to)/i.test(summary) && summary.length < 80) {
        summary = "";
      }
    }

    const isTruncated = /(?:\.{3}|…)\s*$/.test(summary) ||
      (summary.length >= 180 && !/[.!?]["')\]]?\s*$/.test(summary));

    // Mark items that need the polisher to write/rewrite descriptions
    if (isMetadata || isTruncated) {
      summary = summary ? `[NEEDS DESCRIPTION] ${summary}` : "[NEEDS DESCRIPTION]";
    } else if (!summary && url && !item.suppressGeneratedDescription) {
      // No summary at all — flag it explicitly for the polisher
      summary = "[NEEDS DESCRIPTION]";
    }

    let line = url ? `* **[${title}](${url})**` : `* **${title}**`;
    if (summary) line += `: ${summary}`;
    return line;
  }

  generateTitle() {
    return `# AKS Newsletter – ${this.monthName} ${this.year}\n`;
  }

  generateIntro() {
    const updates = this.data.azure_updates || [];
    const gaItems = updates.filter((u) => {
      const lower = (u.title || "").toLowerCase();
      return lower.includes("generally available") || lower.split(/\s+/).includes("ga");
    });
    const previewItems = updates.filter((u) =>
      (u.title || "").toLowerCase().includes("preview")
    );

    const lines = [];
    lines.push(
      `Welcome to the ${this.monthName} ${this.year} edition of the AKS Newsletter.`
    );
    lines.push("");

    // Summarize the key highlights
    if (gaItems.length || previewItems.length) {
      lines.push("Highlights from the Azure Updates announcements in this edition include:");
      lines.push("");

      // List top GA and preview items without implying a complete monthly count.
      for (const item of gaItems.slice(0, 3)) {
        lines.push(`- **${item.title}**`);
      }

      for (const item of previewItems.slice(0, 3)) {
        lines.push(`- **${item.title}**`);
      }
      lines.push("");
    }

    lines.push("Let's dive in.");
    lines.push("");
    return lines.join("\n");
  }

  generateDocumentationUpdates() {
    const lines = [`## ${SECTION_HEADERS.documentation_updates}\n`];
    const docs = this.data.aks_docs_commits || [];
    if (this.data.metadata?.documentationUpdatesStatus === "partial") {
      lines.push("The collector reports partial documentation coverage; some indexed Learn pages could not be checked.\n");
    }

    if (!docs.length) {
      if (this.data.metadata?.documentationUpdatesStatus === "unavailable") {
        lines.push("The collector reports that AKS documentation change tracking is unavailable for this edition.\n");
      } else {
        lines.push("No documentation updates are listed in this section.\n");
      }
    } else {
      const learn = docs.filter(item => item.source === "Microsoft Learn");
      const groups = documentationSelection(learn);
      if (learn.length) {
        lines.push("Highlights below describe reviewed differences in documentation, not feature launches. Comparisons may span more than this month.\n");
        lines.push(`Editorial or unchanged pages excluded from highlights: ${groups.editorial.length + groups.unchanged.length}.\n`);
        lines.push("### Reviewed technical changes\n");
        if (!groups.technical.length) lines.push("No technical changes have sufficient reviewed historical evidence for this section.\n");
        for (const item of groups.technical) {
          lines.push(this._formatEntry({ ...item, summary: item.changeReview.summary, summaryIsMetadata: false }));
          const comparison = item.contentComparison;
          lines.push(`Compared with the [baseline documentation](${comparison.baselineEvidenceUrl}) observed on ${comparison.baselineObservedAt.slice(0, 10)}. This interval does not establish when the product changed.\n`);
        }
        lines.push(`<details>\n<summary>Updated pages not yet classified (${groups.unclassified.length})</summary>\n`);
        lines.push("These pages have update metadata in the edition month, but insufficient reviewed history to distinguish technical changes from editorial edits.\n");
        for (const item of groups.unclassified) {
          const date = new Date(item.date);
          if (!Number.isFinite(date.getTime())) throw new Error(`Invalid Learn update date: ${item.url}`);
          const label = date.toLocaleDateString("en-US", {
            year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
          });
          lines.push(this._formatEntry({
            ...item, summary: `Learn page metadata (updated_at): ${label}.`,
            summaryIsMetadata: false,
          }));
          lines.push("");
        }
        lines.push("</details>\n");
      }
      docs.filter(item => item.source !== "Microsoft Learn").forEach((item) => {
        lines.push(this._formatEntry(item));
        lines.push(""); // blank line between entries for readability
      });
    }
    return lines.join("\n");
  }

  generatePreviewAnnouncements() {
    const lines = [`## ${SECTION_HEADERS.preview_announcements}\n`];
    const updates = (this.data.azure_updates || []).filter((u) =>
      (u.title || "").toLowerCase().includes("preview")
    );

    if (!updates.length) {
      lines.push("No announcements are listed in this section.\n");
    } else {
      updates.forEach((item) => {
        lines.push(this._formatEntry(item));
        lines.push("");
      });
    }
    return lines.join("\n");
  }

  generateGAAnnouncements() {
    const lines = [`## ${SECTION_HEADERS.ga_announcements}\n`];
    const updates = (this.data.azure_updates || []).filter((u) => {
      const lower = (u.title || "").toLowerCase();
      return lower.includes("generally available") || lower.split(/\s+/).includes("ga");
    });

    if (!updates.length) {
      lines.push("No announcements are listed in this section.\n");
    } else {
      updates.forEach((item) => {
        lines.push(this._formatEntry(item));
        lines.push("");
      });
    }
    return lines.join("\n");
  }

  generateBehavioralChanges() {
    const lines = [`## ${SECTION_HEADERS.behavioral_changes}\n`];

    // Use structured behavioral changes if available
    const behavioral = this.data.behavioral_changes || [];
    const announcements = this.data.announcements || [];
    const allChanges = [...behavioral, ...announcements];

    if (allChanges.length) {
      if (allChanges.some(item => item.operationalNotice || item.documentationNotice)) {
        lines.push("Operational notices below may describe future changes or repeat earlier announcements; use their stated effective dates.\n");
      }
      allChanges.forEach((item) => {
        lines.push(this._formatEntry(item));
        lines.push("");
      });
    } else {
      // Fallback: link to release notes
      const releases = this.data.aks_releases || [];
      let found = false;
      for (const release of releases) {
        const body = (release.body || "").toLowerCase();
        if (["breaking change", "behavioral change", "deprecat", "removed", "announcement"].some((kw) => body.includes(kw))) {
          lines.push(this._formatEntry(release));
          lines.push("");
          found = true;
        }
      }
      if (!found) {
        lines.push("No behavioral changes are listed in this section.\n");
      }
    }
    return lines.join("\n");
  }

  generateCommunityBlogs() {
    const lines = [`## ${SECTION_HEADERS.community_blogs}\n`];
    const blogs = [...(this.data.aks_blog || []), ...(this.data.techcommunity || []), ...(this.data.techcommunity_search || [])];

    // AKS blog posts are always relevant; for TechCommunity posts,
    // re-check the title for AKS relevance to filter out tangential matches
    if (!blogs.length) {
      lines.push("No community blog posts are listed in this section.\n");
    } else {
      const seen = new Set();
      blogs.forEach((item) => {
        const techCommunityId = item.url && /techcommunity\.microsoft\.com/i.test(item.url)
          ? new URL(item.url).pathname.match(/\/(\d+)\/?$/)?.[1]
          : null;
        const dedupeKey = techCommunityId ? `techcommunity:${techCommunityId}` : item.url;
        if (item.url && !seen.has(dedupeKey)) {
          seen.add(dedupeKey);
          const title = (item.title || "").toLowerCase();
          const url = (item.url || "").toLowerCase();
          // AKS blog posts pass through; TechCommunity posts need title/URL match
          const isAKSBlog = (item.source || "").includes("AKS");
          const matchesTitle = AKS_COMMUNITY_PATTERNS.some((pattern) =>
            pattern.test(title) || pattern.test(url)
          );
          if (isAKSBlog || matchesTitle) {
            lines.push(this._formatEntry(item));
            lines.push(""); // blank line between entries
          }
        }
      });
    }
    return lines.join("\n");
  }

  generateReleasesRoadmap() {
    const lines = [`## ${SECTION_HEADERS.releases_roadmap}\n`];
    lines.push(`* **[AKS GitHub Releases](${this.data.releases_url || SOURCES.aks_releases.url})**`);
    lines.push(`* **[AKS Public Roadmap](${this.data.roadmap_url || SOURCES.aks_roadmap.url})**`);
    lines.push("");

    const releases = this.data.aks_releases || [];
    if (releases.length) {
      lines.push("### Release Highlights\n");
      for (const r of releases) {
        // Extract key info from release body for a richer summary
        const body = r.body || "";
        const summary = this._extractReleaseSummary(body);
        lines.push(this._formatEntry({ ...r, summary }));
        lines.push("");
      }
    }
    return lines.join("\n");
  }

  _extractReleaseSummary(body) {
    const parts = [];
    // Extract Kubernetes versions
    const k8sMatch = body.match(/new Kubernetes patch versions[^:]*:\s*`([^`]+)`(?:,\s*`([^`]+)`)*(?:,\s*`([^`]+)`)?/i);
    if (k8sMatch) {
      const versions = [k8sMatch[1], k8sMatch[2], k8sMatch[3]].filter(Boolean).join(", ");
      parts.push(`Kubernetes patch versions ${versions}`);
    }
    // Count component updates
    const componentSection = body.split(/###\s*Component\s*Updates?/i)[1];
    if (componentSection) {
      const componentCount = (componentSection.split(/###\s/)[0].match(/\n\s*\*/g) || []).length;
      if (componentCount > 0) parts.push(`${componentCount} component updates`);
    }
    // Check for CVE mentions
    const cveCount = (body.match(/CVE-\d{4}-\d+/g) || []).length;
    if (cveCount > 0) parts.push(`${cveCount} CVE remediations`);
    return parts.length ? `This release includes ${parts.join(", ")}.` : "";
  }

  generateWatchLearn() {
    const lines = [`## ${SECTION_HEADERS.watch_learn}\n`];
    const videos = this.data.youtube || [];

    if (!videos.length) {
      lines.push("No videos are listed in this section.\n");
    } else {
      videos.forEach((item) => {
        lines.push(this._formatEntry(item));
        if (item.date) {
          if (!Number.isFinite(Date.parse(item.date))) throw new Error(`Invalid video publication date: ${item.url}`);
          const published = new Date(item.date).toLocaleDateString("en-US", {
            year: "numeric", month: "long", day: "numeric", timeZone: "UTC",
          });
          lines.push(`\nPublished on YouTube: ${published}. The recording may cover an earlier session.`);
        }
        lines.push(""); // blank line between entries
      });
    }
    return lines.join("\n");
  }

  generateClosing() {
    const lines = [`## ${SECTION_HEADERS.closing_thoughts}\n`];

    // Extract themes from all collected content so the closing follows the
    // actual edition rather than repeating a fixed editorial paragraph.
    const updates = this.data.azure_updates || [];
    const contentItems = [
      ...updates,
      ...(this.data.behavioral_changes || []),
      ...(this.data.aks_docs_commits || []),
      ...(this.data.aks_blog || []),
      ...(this.data.techcommunity_search || []),
      ...(this.data.youtube || []),
    ];
    const allContent = contentItems
      .map((item) => `${item.title || ""} ${item.summary || ""}`)
      .join(" ")
      .toLowerCase();
    const themes = [];
    const themeKeywords = [
      { keywords: ["network", "cni", "egress", "ingress", "dns", "routing", "gateway"], label: "Networking capabilities" },
      { keywords: ["monitor", "observab", "metrics", "logs", "telemetry", "otel", "prometheus"], label: "Observability and monitoring" },
      { keywords: ["security", "identity", "auth", "rbac", "encryption", "mtls"], label: "Security and identity" },
      { keywords: ["gpu", "ai", "ml", "kaito", "inference", "llm"], label: "AI and GPU workloads" },
      { keywords: ["scale", "autoscal", "provision", "karpenter", "node pool"], label: "Scaling and node management" },
      { keywords: ["storage", "disk", "volume", "container storage"], label: "Storage" },
      { keywords: ["fleet", "multi-cluster", "cross-cluster"], label: "Multi-cluster and fleet management" },
    ];
    for (const theme of themeKeywords) {
      if (theme.keywords.some((kw) => allContent.includes(kw))) {
        themes.push(theme.label);
      }
    }

    if (themes.length) {
      lines.push(
        `This edition brings together AKS announcements and community resources.`
      );
      lines.push("");
      lines.push(`The strongest threads in this edition were ${this._joinList(themes)}.`);
      lines.push("");
      const sectionNames = [
        ["behavioral_changes", "behavioral changes"],
        ["aks_docs_commits", "documentation improvements"],
        ["aks_blog", "community perspectives"],
        ["youtube", "hands-on videos"],
      ];
      const coveredSections = sectionNames
        .filter(([key]) => this.data[key]?.length)
        .map(([, label]) => label);
      if (coveredSections.length) {
        lines.push(`The supporting coverage spans ${this._joinList(coveredSections)}, giving platform teams both the product changes and the context to act on them.`);
      }
    } else {
      lines.push(
        `${this.monthName} ${this.year} brought new AKS updates across the areas covered in this edition.`
      );
      lines.push("");
      lines.push("The release notes, documentation, and community material provide the practical context for evaluating what matters to each cluster and workload.");
    }

    lines.push("");
    lines.push(`Use this edition as a starting point for reviewing the changes most relevant to your AKS environments before the next monthly update.`);
    lines.push("");
    return lines.join("\n");
  }

  _joinList(items) {
    if (items.length <= 1) return items[0] || "";
    if (items.length === 2) return `${items[0]} and ${items[1]}`;
    return `${items.slice(0, -1).join(", ")}, and ${items[items.length - 1]}`;
  }

  generate() {
    if (!this.data) this.loadCollectedData();

    const sections = [
      this.generateTitle(),
      this.generateIntro(),
      "---\n",
      this.generateGAAnnouncements(),
      "---\n",
      this.generatePreviewAnnouncements(),
      "---\n",
      this.generateBehavioralChanges(),
      "---\n",
      this.generateDocumentationUpdates(),
      "---\n",
      this.generateCommunityBlogs(),
      "---\n",
      this.generateReleasesRoadmap(),
      "---\n",
      this.generateWatchLearn(),
      "---\n",
      this.generateClosing(),
    ];

    const content = sections.join("\n");

    // Append a polisher hint with counts (stripped during polish)
    const needsDescCount = (content.match(/\[NEEDS DESCRIPTION\]/g) || []).length;
    if (needsDescCount > 0) {
      const hint = `\n<!-- POLISHER NOTE: ${needsDescCount} items are marked [NEEDS DESCRIPTION]. Every one of these MUST be replaced with 1-3 sentences of opinionated, engineering-focused description. Do NOT leave any [NEEDS DESCRIPTION] markers in the final output. -->\n`;
      return content + hint;
    }

    return content;
  }

  save(content) {
    const yearDir = path.join(this.outputDir, String(this.year));
    fs.mkdirSync(yearDir, { recursive: true });
    const outputFile = path.join(yearDir, `${this.year}-${String(this.month).padStart(2, "0")}.md`);
    fs.writeFileSync(outputFile, content, "utf8");
    console.log(`📄 Newsletter saved to: ${outputFile}`);
    return outputFile;
  }
}

module.exports = { NewsletterGenerator };
