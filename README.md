# Website Accessibility Scan GitHub Action

A reusable GitHub Action that visits websites with Playwright, runs axe-core accessibility checks, saves a JSON report and screenshots, and creates or updates GitHub Issues.

It can scan normal pages and dynamic states (for example, an opened menu). It can optionally sign in to a simple login form or reuse a Playwright storage-state file.

## What it does

- Runs Chromium with Playwright.
- Runs axe-core checks tagged for WCAG 2.0 A/AA, WCAG 2.1 A/AA, WCAG 2.2 AA, and axe best-practice rules.
- Supports a list of URLs and extra dynamic-page scenarios.
- Saves `a11y-output/report.json`, `a11y-output/summary.md`, and optional full-page screenshots.
- Creates or updates issues with the `a11y-scan` label.
- Supports dry-run mode.
- Optionally assigns issues to GitHub Copilot when Copilot cloud agent is enabled and a user-to-server token is provided.

> Automated checks find only some accessibility barriers. Always add keyboard and screen-reader testing, and manually review the results.

## Install in an existing repository

Copy these items into your repository:

```text
.github/
  a11y-pages.json
  actions/
    a11y-scan/
      action.yml
      package.json
      src/
        scan.mjs
  workflows/
    accessibility.yml
```

Commit and push them to your default branch. GitHub Actions must be enabled for the repository.

## Configure the URLs

Edit `.github/workflows/accessibility.yml` and replace the example URL:

```yaml
urls: ${{ inputs.urls || 'https://your-website.example' }}
```

For multiple URLs, enter them in the manual workflow form separated by commas or new lines.

## Run it

1. Open the repository on GitHub.
2. Select **Actions**.
3. Select **Accessibility scan**.
4. Select **Run workflow**.
5. Keep **dry-run** enabled for the first run.
6. Open the run summary and download the `accessibility-report` artifact.
7. Review `report.json` and the screenshots.
8. Run again with dry-run turned off to create/update GitHub Issues.

Scheduled runs are configured for Mondays at 06:17 UTC. Scheduled runs use the default URL and create/update issues.

## Inputs

| Input | Meaning | Default |
|---|---|---|
| `urls` | Comma- or newline-separated URLs | Required |
| `repository` | Repository for issues (`owner/name`) | Current repository |
| `token` | Token with Issues write permission | Required |
| `dry-run` | Preview without changing issues | `true` |
| `group-by` | `rule`, `page`, or `element` | `rule` |
| `screenshots` | Save full-page screenshots | `true` |
| `config-file` | Dynamic page JSON file | Empty |
| `login-url` | Simple login form URL | Empty |
| `username`, `password` | Login credentials; use secrets | Empty |
| `storage-state` | Path to Playwright storage-state JSON | Empty |
| `include-html` | Include short HTML snippets in issues | `false` |
| `max-issues` | Maximum new issues per run | `20` |
| `assign-copilot` | Assign findings to Copilot | `false` |
| `copilot-token` | User-to-server token for Copilot | Empty |
| `copilot-repository` | Repository where Copilot should work | Issue repository |
| `copilot-base-branch` | Copilot base branch | `main` |

## Dynamic pages

Edit `.github/a11y-pages.json`. Each item describes a page state to scan. Example:

```json
{
  "pages": [
    {
      "name": "Navigation menu open",
      "url": "https://your-website.example",
      "waitFor": "main",
      "steps": [
        { "click": "#menu-button" },
        { "waitFor": "#menu" }
      ]
    },
    {
      "name": "Search results",
      "url": "https://your-website.example/search",
      "steps": [
        { "fill": "#search", "value": "accessibility" },
        { "press": "#search", "key": "Enter" },
        { "waitFor": "#results" }
      ]
    }
  ]
}
```

Supported steps: `click`, `fill` (with `value`), `press` (with `key`), and `waitFor`. You can also use a page-level `waitFor` selector or `waitMs` (up to 10 seconds). The config file is committed to the repository; never put passwords or tokens in it.

## Protected pages

### Simple username/password form

Uncomment the login inputs in the workflow and save credentials as repository secrets:

- `A11Y_USERNAME`
- `A11Y_PASSWORD`

The scanner uses generic selectors by default. If your login form uses different selectors, set `username-selector`, `password-selector`, and `submit-selector`. Set `login-success-selector` to a selector visible after successful login.

This is intended for a basic form login. SSO, MFA, CAPTCHA, and complex identity-provider flows may require a separately generated Playwright `storageState`.

### Playwright storage state

Create a storage-state JSON using a trusted local Playwright login process. Store the JSON securely as a GitHub secret and materialize it to a file in the workflow before running the action. Do not commit the state file. It contains active session credentials and expires.

## GitHub token permissions

For issues in the same repository, the workflow needs:

```yaml
permissions:
  contents: read
  issues: write
```

The default `GITHUB_TOKEN` is enough for same-repository issue creation if Actions is allowed to create issues.

For a different target repository, provide a fine-grained PAT with Issues read/write access to that target repository, and pass it as `token`. Do not print tokens in logs.

## Copilot

Copilot assignment is optional. The action still creates or updates issues if Copilot is unavailable or assignment fails.

To enable it:

1. Enable Copilot cloud agent for the target code repository.
2. Use a paid Copilot plan that includes cloud agent access.
3. Create a fine-grained PAT with metadata read and Actions, Contents, Issues, and Pull requests read/write permissions on the target repository.
4. Save it as the repository secret `A11Y_PAT`.
5. Uncomment the Copilot inputs in the workflow.

Copilot assignment uses GitHub's preview API and can change. When assigned successfully, Copilot works on the issue and can open a pull request. Review all changes before merging.

## Repeat-run behavior

- Findings are grouped by `rule`, `page`, or `element`.
- A stable marker and `a11y-scan` label are used to find prior issues.
- Matching open issues are updated.
- Matching issues closed as completed are reopened if the finding returns.
- Issues closed as `not planned` stay closed.
- The action does not automatically close issues when a finding disappears.
- If any page fails to load, the job fails rather than treating that page as clean.

## Privacy

Issue bodies omit HTML snippets by default. Page URLs, selectors, screenshots, and `report.json` can still contain private information. Repository collaborators with artifact access may be able to view them. Use test accounts and fake data for protected pages.

## Local development

From `.github/actions/a11y-scan`:

```bash
npm install
npm test
```

The GitHub-hosted workflow installs the dependencies automatically. On self-hosted runners, install Chromium and its system dependencies as required by Playwright.
