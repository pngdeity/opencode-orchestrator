import { Database } from "bun:sqlite";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  buildSessionScorecard,
  formatComparisonTable,
  formatScorecardMarkdown,
  type ScorecardMessageRow,
  type ScorecardPartRow,
  type ScorecardSessionRow,
  type ScorecardSubagentRow,
  type SessionScorecard,
} from "../core/scorecard.ts";

type CliOptions = {
  dbPath: string;
  json: boolean;
  compare: boolean;
  plannerRef?: string;
  executorRef?: string;
  sessionIDs: string[];
};

function defaultDbPath(): string {
  const xdg = process.env.XDG_DATA_HOME?.trim();
  const base = xdg && xdg.length > 0 ? xdg : join(homedir(), ".local", "share");
  return join(base, "opencode", "opencode.db");
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = {
    dbPath: defaultDbPath(),
    json: false,
    compare: false,
    sessionIDs: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!arg) continue;
    if (arg === "--json") {
      opts.json = true;
    } else if (arg === "--compare") {
      opts.compare = true;
    } else if (arg === "--db" && argv[i + 1]) {
      opts.dbPath = argv[++i] ?? opts.dbPath;
    } else if (arg === "--planner" && argv[i + 1]) {
      opts.plannerRef = argv[++i] ?? "";
    } else if (arg === "--executor" && argv[i + 1]) {
      opts.executorRef = argv[++i] ?? "";
    } else if (!arg.startsWith("-")) {
      opts.sessionIDs.push(arg);
    }
  }
  return opts;
}

function parseJson(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

function loadScorecard(
  db: Database,
  sessionID: string,
  plannerRef?: string,
  executorRef?: string,
): SessionScorecard {
  const row = db
    .query(
      "SELECT id, parent_id, title, agent, model, cost, time_created, time_updated, time_idle FROM session_v2 WHERE id = ?",
    )
    .get(sessionID) as {
    id: string;
    parent_id: string | null;
    title: string | null;
    agent: string | null;
    model: string | null;
    cost: number | null;
    time_created: number;
    time_updated: number;
    time_idle: number | null;
  } | null;

  if (!row) {
    throw new Error(`Session not found: ${sessionID}`);
  }

  const session: ScorecardSessionRow = {
    id: row.id,
    parentID: row.parent_id,
    cost: row.cost ?? 0,
    timeCreated: row.time_created,
    timeUpdated: row.time_updated,
  };
  if (row.title !== null) session.title = row.title;
  if (row.agent !== null) session.agent = row.agent;
  if (row.model !== null) session.model = row.model;
  if (row.time_idle !== null) session.timeIdle = row.time_idle;

  const rawMsgs = db
    .query(
      "SELECT id, seq, type, time_created, time_updated, data FROM session_message WHERE session_id = ? ORDER BY seq ASC",
    )
    .all(sessionID) as Array<{
    id: string;
    seq: number;
    type: string;
    time_created: number;
    time_updated: number;
    data: string;
  }>;

  const messages: ScorecardMessageRow[] = rawMsgs.map((m) => ({
    id: m.id,
    seq: m.seq,
    type: m.type,
    timeCreated: m.time_created,
    timeUpdated: m.time_updated,
    data: parseJson(m.data),
  }));

  const rawParts = db
    .query(
      "SELECT message_id, ordinal, type, time_created, time_updated, data FROM session_part WHERE session_id = ? ORDER BY time_created ASC, ordinal ASC",
    )
    .all(sessionID) as Array<{
    message_id: string;
    ordinal: number;
    type: string;
    time_created: number;
    time_updated: number;
    data: string;
  }>;

  const parts: ScorecardPartRow[] = rawParts.map((p) => ({
    messageID: p.message_id,
    ordinal: p.ordinal,
    type: p.type,
    timeCreated: p.time_created,
    timeUpdated: p.time_updated,
    data: parseJson(p.data),
  }));

  const rawSubs = db
    .query(
      `WITH RECURSIVE tree(id, parent_id, agent, cost) AS (
         SELECT id, parent_id, agent, cost FROM session_v2 WHERE parent_id = ?
         UNION ALL
         SELECT s.id, s.parent_id, s.agent, s.cost FROM session_v2 s JOIN tree t ON s.parent_id = t.id
       )
       SELECT id, parent_id, agent, cost FROM tree`,
    )
    .all(sessionID) as Array<{
    id: string;
    parent_id: string;
    agent: string | null;
    cost: number | null;
  }>;

  const subagents: ScorecardSubagentRow[] = rawSubs.map((s) => {
    const sub: ScorecardSubagentRow = {
      id: s.id,
      parentID: s.parent_id,
      cost: s.cost ?? 0,
    };
    if (s.agent !== null) sub.agent = s.agent;
    return sub;
  });

  return buildSessionScorecard({
    session,
    messages,
    parts,
    subagents,
    ...(plannerRef !== undefined && plannerRef.length > 0 ? { plannerRef } : {}),
    ...(executorRef !== undefined && executorRef.length > 0 ? { executorRef } : {}),
  });
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.sessionIDs.length === 0) {
    console.error(
      "Usage: bun run scorecard [--db <path>] [--json] [--compare] [--planner <ref>] [--executor <ref>] <sessionID>...",
    );
    process.exit(1);
  }

  const db = new Database(opts.dbPath, { readonly: true });
  try {
    const cards = opts.sessionIDs.map((id) =>
      loadScorecard(db, id, opts.plannerRef, opts.executorRef),
    );
    if (opts.json) {
      console.log(JSON.stringify(cards.length === 1 && !opts.compare ? cards[0] : cards, null, 2));
      return;
    }
    if (opts.compare || cards.length > 1) {
      console.log(formatComparisonTable(cards));
      return;
    }
    const first = cards[0];
    if (first) console.log(formatScorecardMarkdown(first));
  } finally {
    db.close();
  }
}

main();
