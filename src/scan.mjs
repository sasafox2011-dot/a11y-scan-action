import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import AxeBuilder from "@axe-core/playwright";
import { Octokit } from "@octokit/rest";

const here = path.dirname(fileURLToPath(import.meta.url));
const workspace = process.env.GITHUB_WORKSPACE || process.cwd();
const outDir = path.join(workspace, "a11y-output");
fs.mkdirSync(outDir, { recursive: true });

const env = (name, fallback = "") => process.env[`INPUT_${name}`] ?? fallback;
const truthy = (v) => String(v).toLowerCase() === "true";
const splitUrls = (v) => String(v).split(/[,\n\r]+/).map(x => x.trim()).filter(Boolean);
const safeName = (s) => s.replace(/[^a-z0-9]+/gi, "-").replace(/^-|-$/g, "").slice(0, 70) || "page";
const sha = (s) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 12);
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

function readDynamicConfig(file) {
  if (!file) return [];
  const full = path.resolve(workspace, file);
  if (!fs.existsSync(full)) throw new Error(`Dynamic page config not found: ${file}`);
  const parsed = JSON.parse(fs.readFileSync(full, "utf8"));
  if (!Array.isArray(parsed.pages)) throw new Error("Dynamic config must contain a 'pages' array.");
  return parsed.pages;
}

async function applySteps(page, steps = []) {
  for (const step of steps) {
    if (step.click) await page.locator(step.click).first().click();
    else if (step.fill) await page.locator(step.fill).first().fill(String(step.value ?? ""));
    else if (step.press) await page.locator(step.press).first().press(String(step.key ?? "Enter"));
    else if (step.waitFor) await page.locator(step.waitFor).first().waitFor({ state: "visible", timeout: 15000 });
    else throw new Error(`Unknown dynamic step: ${JSON.stringify(step)}`);
  }
}

async function loginIfConfigured(page) {
  const loginUrl = env("LOGIN_URL");
  const username = env("USERNAME");
  const password = env("PASSWORD");
  if (!loginUrl) return;
  if (!username || !password) throw new Error("login-url was provided but username/password secrets are missing.");
  await page.goto(loginUrl, { waitUntil: "domcontentloaded", timeout: 60000 });
  await page.locator(env("USERNAME_SELECTOR", 'input[name="username"], input[type="email"]')).first().fill(username);
  await page.locator(env("PASSWORD_SELECTOR", 'input[name="password"], input[type="password"]')).first().fill(password);
  await page.locator(env("SUBMIT_SELECTOR", 'button[type="submit"], input[type="submit"]')).first().click();
  const success = env("LOGIN_SUCCESS_SELECTOR");
  if (success) await page.locator(success).waitFor({ state: "visible", timeout: 30000 });
  else await page.waitForLoadState("domcontentloaded").catch(() => {});
}

function makeGroups(findings, mode) {
  const groups = new Map();
  for (const f of findings) {
    const key = mode === "page" ? f.pageUrl :
      mode === "element" ? `${f.id}|${f.target.join(",")}|${f.pageUrl}` : f.id;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(f);
  }
  return [...groups.entries()].map(([key, items]) => ({ key, items }));
}

function issueTitle(group, mode) {
  const first = group.items[0];
  if (mode === "page") return `[a11y] Accessibility findings on ${new URL(first.pageUrl).hostname}${new URL(first.pageUrl).pathname}`;
  if (mode === "element") return `[a11y] ${first.help} (${first.id})`;
  return `[a11y] ${first.help} (${first.id})`;
}

function issueBody(group, includeHtml) {
  const first = group.items[0];
  const lines = [
    "<!-- a11y-scan-key:" + group.key + " -->",
    "## Accessibility finding",
    "",
    `**Rule:** \`${first.id}\``,
    `**Impact:** ${first.impact || "unknown"}`,
    `**Help:** ${first.help}`,
    `**Rule URL:** ${first.helpUrl}`,
    "",
    "## Affected pages and elements",
    ""
  ];
  for (const f of group.items.slice(0, 30)) {
    lines.push(`- **Page:** ${f.pageUrl}`);
    lines.push(`  - **Target:** \`${f.target.join(" ") || "(not provided)"}\``);
    lines.push(`  - **Failure:** ${f.failureSummary || "See axe-core report."}`);
    if (includeHtml && f.html) lines.push(`  - **HTML:** \`${f.html.replace(/\s+/g, " ").slice(0, 300)}\``);
  }
  lines.push("", "## Suggested next step", "", "Review the affected component, correct the accessibility problem, and verify it with keyboard and screen-reader testing.", "", "_Created by the Website Accessibility Scan GitHub Action._");
  return lines.join("\n");
}

async function getCopilotBot(octokit, owner, repo) {
  const q = `query($owner:String!,$repo:String!){repository(owner:$owner,name:$repo){suggestedActors(capabilities:[CAN_BE_ASSIGNED],first:100){nodes{... on Bot{id login}}}}}`;
  const result = await octokit.graphql(q, { owner, repo });
  return result.repository?.suggestedActors?.nodes?.find(n => n.login === "copilot-swe-agent") ?? null;
}

async function assignCopilot(issueNumber, targetRepo, token, baseBranch, instructions) {
  const [owner, repo] = targetRepo.split("/");
  if (!owner || !repo) throw new Error("copilot-repository must be owner/name.");
  const octokit = new Octokit({ auth: token });
  const bot = await getCopilotBot(octokit, owner, repo);
  if (!bot) {
    console.warn("Copilot assignment skipped: Copilot cloud agent is not available in the target repository.");
    return;
  }
  const issue = await octokit.rest.issues.get({ owner, repo, issue_number: issueNumber });
  const repoData = await octokit.rest.repos.get({ owner, repo });
  const mutation = `mutation($issue:ID!,$bot:ID!,$repo:ID!,$branch:String!,$instructions:String!){
    addAssigneesToAssignable(input:{
      assignableId:$issue, assigneeIds:[$bot],
      agentAssignment:{targetRepositoryId:$repo,baseRef:$branch,customInstructions:$instructions}
    }){assignable{... on Issue{id}}}
  }`;
  const graphql = octokit.graphql.defaults({ headers: { "GraphQL-Features": "coding_agent_model_selection" } });
  await graphql(mutation, {
    issue: issue.data.node_id,
    bot: bot.id,
    repo: repoData.data.node_id,
    branch: baseBranch,
    instructions
  });
}

async function main() {
  const rawUrls = splitUrls(env("URLS"));
  const configPages = readDynamicConfig(env("CONFIG_FILE"));
  const pages = [
    ...rawUrls.map(url => ({ name: url, url, steps: [] })),
    ...configPages.map(p => ({ ...p, url: p.url || "" }))
  ];
  if (!pages.length) throw new Error("Provide at least one URL in the urls input or config file.");
  for (const p of pages) {
    if (!/^https?:\/\//i.test(p.url)) throw new Error(`Invalid URL: ${p.url}`);
  }

  const browser = await chromium.launch({ headless: true });
  const storageState = env("STORAGE_STATE");
  const context = await browser.newContext(storageState && fs.existsSync(path.resolve(workspace, storageState))
    ? { storageState: path.resolve(workspace, storageState) } : {});
  const findings = [];
  const pageResults = [];
  try {
    const authPage = await context.newPage();
    await loginIfConfigured(authPage);
    await authPage.close();

    for (let i = 0; i < pages.length; i++) {
      const spec = pages[i];
      const page = await context.newPage();
      try {
        await page.goto(spec.url, { waitUntil: "networkidle", timeout: 60000 }).catch(async () => {
          await page.goto(spec.url, { waitUntil: "domcontentloaded", timeout: 60000 });
        });
        await applySteps(page, spec.steps || []);
        if (spec.waitFor) await page.locator(spec.waitFor).first().waitFor({ state: "visible", timeout: 15000 });
        if (spec.waitMs) await sleep(Math.min(Number(spec.waitMs), 10000));
        const axe = await new AxeBuilder({ page }).withTags(["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa", "best-practice"]).analyze();
        const pageUrl = page.url();
        for (const violation of axe.violations) {
          for (const node of violation.nodes) {
            findings.push({
              id: violation.id, impact: violation.impact, help: violation.help, helpUrl: violation.helpUrl,
              pageUrl, target: node.target, failureSummary: node.failureSummary, html: node.html
            });
          }
        }
        let screenshot = "";
        if (truthy(env("SCREENSHOTS", "true"))) {
          screenshot = path.join(outDir, `${String(i + 1).padStart(2, "0")}-${safeName(spec.name || spec.url)}.png`);
          await page.screenshot({ path: screenshot, fullPage: true }).catch(err => console.warn(`Screenshot failed for ${pageUrl}: ${err.message}`));
        }
        pageResults.push({ name: spec.name || spec.url, requestedUrl: spec.url, finalUrl: pageUrl, violations: axe.violations.length, nodes: axe.violations.reduce((n, v) => n + v.nodes.length, 0), screenshot: screenshot || null });
        console.log(`Scanned ${pageUrl}: ${axe.violations.length} rule violations.`);
      } catch (error) {
        pageResults.push({ name: spec.name || spec.url, requestedUrl: spec.url, error: error.message });
        throw new Error(`Page failed to load or scan (${spec.url}): ${error.message}`);
      } finally {
        await page.close();
      }
    }
  } finally {
    await context.close();
    await browser.close();
  }

  const report = {
    generatedAt: new Date().toISOString(),
    scanner: "axe-core via Playwright",
    scannedPages: pageResults,
    summary: { pages: pageResults.length, findingNodes: findings.length, distinctRules: new Set(findings.map(f => f.id)).size },
    findings
  };
  const reportPath = path.join(outDir, "report.json");
  fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));
  fs.writeFileSync(path.join(outDir, "summary.md"), [
    "# Accessibility scan summary", "",
    `- Pages scanned: ${report.summary.pages}`,
    `- Finding instances: ${report.summary.findingNodes}`,
    `- Distinct rules: ${report.summary.distinctRules}`,
    "", ...pageResults.map(p => `- ${p.finalUrl || p.requestedUrl}: ${p.error || `${p.violations} rule violations`}`)
  ].join("\n"));

  const mode = env("GROUP_BY", "rule");
  if (!["rule", "page", "element"].includes(mode)) throw new Error("group-by must be rule, page, or element.");
  const groups = makeGroups(findings, mode);
  const dryRun = truthy(env("DRY_RUN", "true"));
  const token = env("TOKEN");
  const target = env("REPOSITORY", process.env.GITHUB_REPOSITORY);
  if (!dryRun && !token) throw new Error("A token is required when dry-run is false.");
  if (!dryRun && target) {
    const [owner, repo] = target.split("/");
    const octokit = new Octokit({ auth: token });
    const label = "a11y-scan";
    await octokit.rest.issues.createLabel({ owner, repo, name: label, color: "5319e7", description: "Created or maintained by the accessibility scanner" }).catch(e => {
      if (e.status !== 422) throw e;
    });
    const existing = await octokit.paginate(octokit.rest.issues.listForRepo, { owner, repo, state: "all", labels: label, per_page: 100 });
    let created = 0;
    for (const group of groups) {
      const key = sha(`${mode}:${group.key}`);
      const marker = `<!-- a11y-scan-key:${key} -->`;
      const match = existing.find(issue => !issue.pull_request && issue.body?.includes(marker));
      const title = issueTitle(group, mode);
      const body = issueBody({ ...group, key }, truthy(env("INCLUDE_HTML", "false")));
      let issueNumber;
      if (match) {
        if (match.state === "closed" && match.state_reason === "not_planned") continue;
        const updated = await octokit.rest.issues.update({ owner, repo, issue_number: match.number, title, body, state: "open" });
        issueNumber = updated.data.number;
      } else {
        if (created >= Number(env("MAX_ISSUES", "20"))) continue;
        const made = await octokit.rest.issues.create({ owner, repo, title, body, labels: [label] });
        issueNumber = made.data.number;
        created++;
      }
      if (truthy(env("ASSIGN_COPILOT", "false"))) {
        const copilotToken = env("COPILOT_TOKEN");
        if (!copilotToken) {
          console.warn("Copilot assignment requested but copilot-token is empty; issues were still saved.");
        } else {
          try {
            await assignCopilot(issueNumber, env("COPILOT_REPOSITORY", target), copilotToken, env("COPILOT_BASE_BRANCH", "main"), env("COPILOT_INSTRUCTIONS"));
          } catch (e) {
            console.warn(`Copilot assignment failed for issue #${issueNumber}; issue remains available for the team. ${e.message}`);
          }
        }
      }
    }
  } else if (dryRun) {
    console.log(`Dry run: would create/update ${groups.length} grouped issue(s). No GitHub issues changed.`);
  }
  console.log(`Report written to ${reportPath}`);
}

main().catch(error => {
  console.error(error.stack || error.message);
  process.exitCode = 1;
});
