/**
 * Reads buffered inline-comment calls from /tmp/inline-comments-buffer.jsonl,
 * classifies each as "real review" vs "test/probe" using Haiku, and posts
 * only the real ones. Calls with confirmed=false are never posted.
 *
 * If the Anthropic API is unavailable (Bedrock/Vertex users without a direct
 * key), falls back to posting everything with confirmed !== false. This
 * preserves backward compatibility — before this change, all unconfirmed
 * calls posted immediately.
 */
import * as core from "@actions/core";
import { existsSync, readFileSync } from "fs";
import { createOctokit } from "../github/api/client";
import { isEntityContext, type GitHubContext } from "../github/context";
import { redactSecrets } from "../github/utils/sanitizer";
import { getActionInput } from "./collect-inputs";

const BUFFER_PATH = "/tmp/inline-comments-buffer.jsonl";
const SUMMARY_PATH = "/tmp/inline-review-summary.md";

type BufferedComment = {
  ts: string;
  path: string;
  line?: number;
  startLine?: number;
  side?: "LEFT" | "RIGHT";
  commit_id?: string;
  body: string;
  confirmed?: boolean;
};

const CLASSIFICATION_PROMPT = `You are classifying PR inline comments as either REAL code review feedback or TEST/PROBE calls.

A TEST/PROBE call is when an automated agent is checking whether a commenting tool works. These typically:
- Start with phrases like "Test comment", "Testing if", "Can I", "Does this work", "Checking if"
- Have generic/placeholder content not specific to any code
- Exist to verify tool functionality, not to provide review feedback

A REAL review comment:
- Discusses specific code, logic, bugs, or style
- Provides actionable feedback for the PR author
- References concrete aspects of the change

For each numbered comment body below, respond with ONLY a JSON array of booleans where true = REAL review comment, false = test/probe. No other text.

Comments:
`;

async function classifyComments(bodies: string[]): Promise<boolean[] | null> {
  // Not from the environment, where it can be a key for another ANTHROPIC_BASE_URL.
  const apiKey = getActionInput("anthropic_api_key");
  if (!apiKey) {
    console.log(
      "anthropic_api_key not set — skipping classification, posting all unconfirmed comments",
    );
    return null;
  }

  const prompt =
    CLASSIFICATION_PROMPT +
    bodies.map((b, i) => `${i + 1}. ${JSON.stringify(b)}`).join("\n");

  try {
    const res = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": apiKey,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: "claude-haiku-4-5",
        max_tokens: 1024,
        messages: [{ role: "user", content: prompt }],
      }),
    });

    if (!res.ok) {
      console.log(
        `Classification API returned ${res.status} — posting all unconfirmed comments`,
      );
      return null;
    }

    const data = (await res.json()) as {
      content: { type: string; text: string }[];
    };
    const text = data.content.find((c) => c.type === "text")?.text ?? "";
    const match = text.match(/\[[\s\S]*\]/);
    if (!match) {
      console.log(
        "Could not parse classification response — posting all unconfirmed comments",
      );
      return null;
    }
    const parsed = JSON.parse(match[0]);
    if (
      !Array.isArray(parsed) ||
      parsed.length !== bodies.length ||
      !parsed.every((v) => typeof v === "boolean")
    ) {
      console.log(
        "Classification response shape mismatch — posting all unconfirmed comments",
      );
      return null;
    }
    return parsed;
  } catch (e) {
    console.log(
      `Classification failed (${e instanceof Error ? e.message : String(e)}) — posting all unconfirmed comments`,
    );
    return null;
  }
}

async function postComment(
  octokit: ReturnType<typeof createOctokit>["rest"],
  owner: string,
  repo: string,
  pull_number: number,
  headSha: string,
  c: BufferedComment,
): Promise<boolean> {
  const params: Parameters<typeof octokit.rest.pulls.createReviewComment>[0] = {
    owner,
    repo,
    pull_number,
    body: redactSecrets(c.body),
    path: c.path,
    side: c.side || "RIGHT",
    commit_id: c.commit_id || headSha,
  };
  if (c.startLine) {
    params.start_line = c.startLine;
    params.start_side = c.side || "RIGHT";
    params.line = c.line;
  } else {
    params.line = c.line;
  }
  try {
    await octokit.rest.pulls.createReviewComment(params);
    return true;
  } catch (e) {
    console.log(
      `  failed ${c.path}:${c.line}: ${e instanceof Error ? e.message : String(e)}`,
    );
    return false;
  }
}

type Octokit = ReturnType<typeof createOctokit>["rest"];

const readSummary = (summaryPath: string): string =>
  existsSync(summaryPath)
    ? redactSecrets(readFileSync(summaryPath, "utf8").trim())
    : "";

/**
 * Submits the comments as one PR review (one notification, grouped in the
 * timeline) with the summary file as its body. Falls back to individual
 * comments when GitHub rejects the batch, e.g. for an invalid path or line.
 */
async function postCommentsAsReview(
  octokit: Octokit,
  owner: string,
  repo: string,
  pull_number: number,
  headSha: string,
  comments: BufferedComment[],
  summary: string,
): Promise<number> {
  const reviewComments = comments.map((c) => ({
    path: c.path,
    body: redactSecrets(c.body),
    side: c.side || "RIGHT",
    line: c.line,
    ...(c.startLine
      ? { start_line: c.startLine, start_side: c.side || "RIGHT" }
      : {}),
  }));

  try {
    await octokit.pulls.createReview({
      owner,
      repo,
      pull_number,
      commit_id: headSha,
      event: "COMMENT",
      body: summary,
      comments: reviewComments,
    });
    console.log(
      `  submitted ${comments.length} comment(s) as a single PR review`,
    );
    return comments.length;
  } catch (e) {
    console.log(
      `  batch review failed (${e instanceof Error ? e.message : String(e)}), falling back to individual comments`,
    );
    let posted = 0;
    for (const c of comments) {
      if (await postComment(octokit, owner, repo, pull_number, headSha, c)) {
        console.log(`  posted ${c.path}:${c.line}`);
        posted++;
      }
    }
    return posted;
  }
}

async function maybePostSummaryOnly(
  context: GitHubContext,
  githubToken: string,
  summaryPath: string,
): Promise<void> {
  const body = readSummary(summaryPath);
  if (!body) return;

  if (!isEntityContext(context) || !context.isPR) {
    core.warning(
      "The event is not for a pull request — cannot post the review summary",
    );
    return;
  }
  const { owner, repo } = context.repository;
  const pull_number = context.entityNumber;
  const octokit = createOctokit(githubToken).rest;

  try {
    const pr = await octokit.pulls.get({ owner, repo, pull_number });
    await octokit.pulls.createReview({
      owner,
      repo,
      pull_number,
      commit_id: pr.data.head.sha,
      event: "COMMENT",
      body,
    });
    console.log("  submitted summary-only PR review (no inline comments)");
  } catch (e) {
    console.log(
      `  failed to submit summary-only review: ${e instanceof Error ? e.message : String(e)}`,
    );
  }
}

export async function postBufferedInlineComments({
  context,
  githubToken,
  bufferPath = BUFFER_PATH,
  summaryPath = SUMMARY_PATH,
}: {
  context: GitHubContext;
  githubToken: string;
  bufferPath?: string;
  summaryPath?: string;
}): Promise<void> {
  const postSummaryOnly = () =>
    maybePostSummaryOnly(context, githubToken, summaryPath);

  let raw: string;
  try {
    raw = readFileSync(bufferPath, "utf8");
  } catch {
    console.log("No buffered inline comments");
    await postSummaryOnly();
    return;
  }

  const comments: BufferedComment[] = raw
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));

  if (comments.length === 0) {
    console.log("No buffered inline comments");
    await postSummaryOnly();
    return;
  }

  console.log(`Found ${comments.length} buffered inline comment(s)`);

  if (!isEntityContext(context) || !context.isPR) {
    core.warning(
      "The event is not for a pull request — cannot post buffered comments",
    );
    return;
  }
  const { owner, repo } = context.repository;

  // Partition: confirmed=false are never posted; the rest are candidates
  const neverPost = comments.filter((c) => c.confirmed === false);
  const candidates = comments.filter((c) => c.confirmed !== false);

  if (neverPost.length > 0) {
    console.log(`  ${neverPost.length} with confirmed=false — not posting`);
  }

  if (candidates.length === 0) {
    await postSummaryOnly();
    return;
  }

  // Classify candidates
  const verdicts = await classifyComments(candidates.map((c) => c.body));
  const toPost =
    verdicts === null
      ? candidates
      : candidates.filter((_, i) => verdicts[i] === true);
  const filtered =
    verdicts === null ? [] : candidates.filter((_, i) => verdicts[i] === false);

  if (filtered.length > 0) {
    core.warning(
      `${filtered.length} buffered comment(s) classified as test/probe — NOT posted:`,
    );
    for (const c of filtered) {
      console.log(
        `  [${c.path}:${c.line}] ${redactSecrets(c.body).slice(0, 120)}`,
      );
    }
  }

  if (toPost.length === 0) {
    console.log("No real comments to post");
    await postSummaryOnly();
    return;
  }

  const octokit = createOctokit(githubToken).rest;
  const pull_number = context.entityNumber;
  const pr = await octokit.pulls.get({ owner, repo, pull_number });
  const headSha = pr.data.head.sha;

  console.log(`Posting ${toPost.length} classified-as-real comment(s)`);
  const posted = await postCommentsAsReview(
    octokit,
    owner,
    repo,
    pull_number,
    headSha,
    toPost,
    readSummary(summaryPath),
  );
  console.log(`Posted ${posted}/${toPost.length}`);
}
