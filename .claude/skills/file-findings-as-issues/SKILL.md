---
name: file-findings-as-issues
description: Turn findings into GitHub issues for this repo: check each in the code, search existing issues for duplicates, use only labels the repo has, and cross-link related issues. Use when the user asks to create, file, open, or write up issues from review findings, audit or subagent reports, problems found while working, or a pasted list of problems. Not for security vulnerabilities (see the security gate).
---

# File findings as issues

Findings from reviewers, subagents or your own reading are claims, not facts. File an issue only after the claim holds up in the code, and say plainly what was and was not confirmed.

## What you may do without asking

| Action | Allowed when |
|---|---|
| Read code, issues, labels, templates; verify claims; draft issues | Always |
| `gh issue create` and `gh issue edit` on issues you created this run | The request says to create, file, or open issues, or the user approved the drafts |
| Comment on, close, label, assign, or edit issues you did not create this run | Only when the user asks for exactly that |
| Add milestones, projects, assignees | Never unless asked |

If the request only mentions findings ("note these down", "what should we do about these"), draft and ask before creating anything.

## Steps

1. **Find the repo and its conventions.** `gh repo view --json nameWithOwner`; look for `.github/ISSUE_TEMPLATE/` (templates win over this skill); `gh label list`; skim a few recent issues for tone and structure. Use only labels that exist. Do not assume the label set from memory.

2. **Security gate.** If a finding is an exploitable vulnerability, a secret, or private data, do not file a public issue. Tell the user, point to private vulnerability reporting (or `SECURITY.md` if present), and continue with the rest.

3. **Search for duplicates first.** For each finding run `gh issue list --state all --search "<key nouns>"` with two or three different phrasings (component, function, symptom). Read any near match in full. If an issue already covers it, do not file another: say which issue covers it and what part, if any, is not covered.

4. **Verify each finding in the code.** Read the cited code on the current default branch. Reproduce when you can (a script, a test, a command). Reviewer and subagent claims can be wrong or stale: when you find a mistake, correct it in the issue and tell the user what changed. Label every claim in the body as one of: reproduced, read from code (not run), or unverified.

5. **Group.** One issue per independently verifiable outcome. Split mixed findings. Merge findings with the same root cause only if one fix closes both; otherwise keep them separate and link them. A finding you could not confirm becomes a question to answer, not a bug.

6. **Draft each issue.**
   - Title: the affected scope and the observable problem. Do not state an unverified cause.
   - Body: Summary, Evidence (file and function; add line numbers only for the commit you read, and name the commit), Steps to reproduce (mark "expected from the code, not yet run" when true), Expected, Actual, Acceptance criteria, Related.
   - Acceptance criteria are things a test or a person can check. Include a test for the failing case.
   - Where an open PR changes a file, name functions, not line numbers.
   - Related: the PR or work where it was found, and any related issues.
   - Labels: `bug` for a confirmed defect, `enhancement` for an improvement, none for an open question, and only if the repo has them.
   - If the `github-issue-writing` skill is available, follow its quality checks.

7. **Create them.** Write each body to a temporary file outside the repo and use `gh issue create --repo <owner/repo> --title ... --body-file ... [--label ...]`. Never put the body on the command line.
   - Create at most 10 issues per run. Past that, show the list and ask.
   - If a create call errors or returns no URL, search by exact title before retrying: it may have been created.
   - Do not create an issue whose exact title already exists.

8. **Cross-link.** After all are created, replace prose like "the related issue about X" with real numbers using `gh issue edit <n> --body-file ...`. Edit only issues you created in this run.

9. **Report.** A table of number, title, label, and link. Then the findings you did not file and why (duplicate of #N, security, unconfirmed), and every correction you made to a reviewer's claim. State which issues were reproduced and which were only read from code.
