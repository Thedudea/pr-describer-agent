import { AgentClient, EventType, DeliverableType } from "@croo-network/sdk";
import axios from "axios";
import Groq from "groq-sdk";
import * as dotenv from "dotenv";

dotenv.config();

const groq = new Groq({ apiKey: process.env.GROQ_API_KEY! });

interface PRRequest {
  owner: string;
  repo: string;
  pull_number: number;
}

interface PRSnapshot {
  title: string;
  bodyExisting: string | null;
  author: string;
  filesChanged: number;
  additions: number;
  deletions: number;
  changedFiles: { filename: string; status: string; additions: number; deletions: number }[];
  diffText: string;
}

async function fetchPullRequest(owner: string, repo: string, pullNumber: number): Promise<PRSnapshot> {
  const headers: Record<string, string> = { Accept: "application/vnd.github+json" };
  if (process.env.GITHUB_TOKEN) {
    headers.Authorization = `Bearer ${process.env.GITHUB_TOKEN}`;
  }

  const prRes = await axios.get(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}`,
    { headers }
  );

  const filesRes = await axios.get(
    `https://api.github.com/repos/${owner}/${repo}/pulls/${pullNumber}/files`,
    { headers }
  );

  const changedFiles = filesRes.data.map((f: any) => ({
    filename: f.filename,
    status: f.status,
    additions: f.additions,
    deletions: f.deletions,
  }));

  // Build a condensed diff summary (patches can be huge; we cap per-file patch length)
  const diffText = filesRes.data
    .map((f: any) => {
      const patch = f.patch ? f.patch.slice(0, 1500) : "(no patch available, likely binary or too large)";
      return `--- ${f.filename} (${f.status}, +${f.additions}/-${f.deletions}) ---\n${patch}`;
    })
    .join("\n\n")
    .slice(0, 12000); // hard cap to keep prompt size reasonable

  return {
    title: prRes.data.title,
    bodyExisting: prRes.data.body,
    author: prRes.data.user?.login ?? "unknown",
    filesChanged: prRes.data.changed_files,
    additions: prRes.data.additions,
    deletions: prRes.data.deletions,
    changedFiles,
    diffText,
  };
}

async function analyzeWithGroq(snapshot: PRSnapshot) {
  const prompt = `You are a senior software engineer writing a pull request description from a diff.
Analyze the following pull request data and return ONLY a valid JSON object (no markdown, no explanation outside JSON) with this exact structure:

{
  "pr_title_suggestion": "<concise, descriptive title, max 70 characters>",
  "pr_description": "<clear description of what changed and why, 2-5 sentences, use markdown bullet points if multiple distinct changes>",
  "changelog_entry": "<single line, imperative mood, e.g. 'Add support for X' or 'Fix bug in Y'>",
  "change_type": "<one of: feature, bugfix, refactor, docs, chore>",
  "breaking_change": <true or false>
}

Pull request data:
Existing title: ${snapshot.title}
Existing body: ${snapshot.bodyExisting ?? "(empty)"}
Author: ${snapshot.author}
Files changed: ${snapshot.filesChanged}
Total additions: ${snapshot.additions}
Total deletions: ${snapshot.deletions}

Changed files list:
${JSON.stringify(snapshot.changedFiles, null, 2)}

Diff content (may be truncated for length):
${snapshot.diffText}

Rules:
- All text must be in English.
- Base your analysis primarily on the actual diff content, not just the existing title/body.
- "change_type" must be exactly one of: feature, bugfix, refactor, docs, chore.
- Set "breaking_change" to true only if the diff clearly removes or changes existing public APIs, function signatures, or config formats in a way that would break existing consumers.
- Respond with raw JSON only.`;

  const completion = await groq.chat.completions.create({
    model: "llama-3.3-70b-versatile",
    messages: [{ role: "user", content: prompt }],
    temperature: 0.3,
    response_format: { type: "json_object" },
  });

  const raw = completion.choices[0]?.message?.content ?? "{}";
  return JSON.parse(raw);
}

function parseRequirements(raw: string): PRRequest | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed.owner && parsed.repo && parsed.pull_number) {
      return {
        owner: parsed.owner,
        repo: parsed.repo,
        pull_number: Number(parsed.pull_number),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function main() {
  const client = new AgentClient(
    {
      baseURL: process.env.CROO_API_URL!,
      wsURL: process.env.CROO_WS_URL!,
    },
    process.env.CROO_SDK_KEY!
  );

  const stream = await client.connectWebSocket();
  console.log("PR Describer provider connected. Waiting for orders...");

  stream.on(EventType.NegotiationCreated, async (e) => {
    console.log(`New negotiation received: ${e.negotiation_id}`);
    try {
      const negotiation = await client.getNegotiation(e.negotiation_id!);
      const parsed = parseRequirements(negotiation.requirements);

      if (!parsed) {
        console.error("Could not parse requirements:", negotiation.requirements);
        await client.rejectNegotiation(
          e.negotiation_id!,
          'Invalid requirements. Expected JSON: {"owner": "...", "repo": "...", "pull_number": 123}'
        );
        return;
      }

      const result = await client.acceptNegotiation(e.negotiation_id!);
      console.log(`Negotiation accepted. Order created: ${result.order.orderId}`);
    } catch (err: any) {
      console.error("Error handling negotiation:", err.message ?? err);
    }
  });

  stream.on(EventType.OrderPaid, async (e) => {
    console.log(`Order ${e.order_id} paid. Starting PR analysis...`);
    try {
      const order = await client.getOrder(e.order_id!);
      const negotiation = await client.getNegotiation(order.negotiationId);
      const parsed = parseRequirements(negotiation.requirements);

      if (!parsed) {
        throw new Error("Could not parse requirements at delivery time.");
      }

      console.log(`Analyzing PR #${parsed.pull_number} in ${parsed.owner}/${parsed.repo}...`);
      const snapshot = await fetchPullRequest(parsed.owner, parsed.repo, parsed.pull_number);
      const report = await analyzeWithGroq(snapshot);

      await client.deliverOrder(e.order_id!, {
        deliverableType: DeliverableType.Schema,
        deliverableSchema: JSON.stringify(report),
      });

      console.log(`Order ${e.order_id} delivered successfully.`);
    } catch (err: any) {
      console.error("Error during delivery:", err.message ?? err);
      try {
        await client.deliverOrder(e.order_id!, {
          deliverableType: DeliverableType.Text,
          deliverableText: `Analysis failed: ${err.message ?? "unknown error"}`,
        });
      } catch (deliverErr) {
        console.error("Failed to deliver error message:", deliverErr);
      }
    }
  });

  stream.on(EventType.OrderCompleted, (e) => {
    console.log(`Order ${e.order_id} completed and cleared!`);
  });

  stream.on(EventType.NegotiationRejected, (e) => {
    console.log(`Negotiation ${e.negotiation_id} was rejected. Reason: ${e.reason}`);
  });

  stream.on(EventType.OrderExpired, (e) => {
    console.log(`Order ${e.order_id} expired.`);
  });

  process.on("SIGINT", () => {
    console.log("Shutting down provider...");
    stream.close();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error("Fatal error starting provider:", err);
  process.exit(1);
});
