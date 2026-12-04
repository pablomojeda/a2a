// a2a relay storage: principals (tokens) and messages, in SQLite.
// Owners (the operator's machines and apps) have no limits; guests (people outside) have scopes, daily limits,
// a cap on pending questions and a number of answers an owner reviews before they go out.
import { Database } from "bun:sqlite";
import { createHash, randomBytes } from "node:crypto";

export type Kind = "owner" | "guest";
export interface Principal {
  name: string;
  kind: Kind;
  scopes: string[]; // guests: the only scopes they may ask about; owners: ignored
  target: string; // guests: the machine that answers them
  daily_limit: number | null;
  max_pending: number | null;
  max_chars: number | null; // guests: longest question or context; null = same as owners
  review_left: number; // guests: answers that wait for an owner's OK before going out
  can_answer: boolean; // a machine whose courier claims messages addressed to it
  expires: string | null;
  revoked: string | null;
  note: string | null;
}
export interface Message {
  id: string;
  sender: string;
  sender_kind: Kind;
  target: string;
  kind: string;
  scope: string;
  question: string | null;
  context: string | null;
  asker_dir: string | null;
  status: Status;
  answer: string | null;
  account: string | null;
  answered_by: string | null;
  created: string;
  claimed_at: string | null;
  answered_at: string | null;
  reviewed_by: string | null;
  reviewed_at: string | null;
  review_note: string | null;
  rating: number | null; // 1-5, from the asker: whether the answer helped
  rating_note: string | null;
  rated_at: string | null;
}
/** What an owner sees in the audit: metadata only, never the question or the answer. */
export type AuditRow = Omit<Message, "question" | "context" | "answer" | "asker_dir"> & { purged: string | null; q_chars: number | null };
type PrincipalRow = Omit<Principal, "scopes" | "can_answer"> & { scopes: string; can_answer: number; token_hash: string; created: string };
export type Status = "pending" | "claimed" | "review" | "ok" | "held" | "refused" | "error";
export const FINAL: Status[] = ["ok", "held", "refused", "error"];

const now = () => new Date().toISOString().replace(/\.\d+Z$/, "Z");
export const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
export const newToken = () => "a2a_" + randomBytes(32).toString("base64url");
export const newId = () =>
  now().replace(/[-:]/g, "").replace(/T(\d{6})Z$/, "T$1Z") + "-" + randomBytes(3).toString("hex");

export class Store {
  db: Database;
  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.run("PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    this.db.run(`
      CREATE TABLE IF NOT EXISTS principals (
        name TEXT PRIMARY KEY,
        kind TEXT NOT NULL CHECK (kind IN ('owner','guest')),
        token_hash TEXT NOT NULL UNIQUE,
        scopes TEXT NOT NULL DEFAULT '[]',
        target TEXT NOT NULL DEFAULT 'mac',
        daily_limit INTEGER,
        max_pending INTEGER,
        max_chars INTEGER,
        review_left INTEGER NOT NULL DEFAULT 0,
        can_answer INTEGER NOT NULL DEFAULT 0,
        created TEXT NOT NULL,
        expires TEXT,
        revoked TEXT,
        note TEXT
      );
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        sender TEXT NOT NULL REFERENCES principals(name),
        sender_kind TEXT NOT NULL,
        target TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'question',
        scope TEXT NOT NULL,
        question TEXT,
        context TEXT,
        asker_dir TEXT,
        status TEXT NOT NULL,
        answer TEXT,
        account TEXT,
        answered_by TEXT,
        ip TEXT,
        created TEXT NOT NULL,
        claimed_at TEXT,
        answered_at TEXT,
        reviewed_by TEXT,
        purged TEXT
      );
      CREATE INDEX IF NOT EXISTS messages_target_status ON messages (target, status, created);
      CREATE INDEX IF NOT EXISTS messages_sender ON messages (sender, created);
    `);
    // Columns added after the first version: an existing database gets them here.
    const have = new Set(this.db.query<{ name: string }, []>(`PRAGMA table_info(messages)`).all().map((c) => c.name));
    for (const [col, type] of [["reviewed_at", "TEXT"], ["review_note", "TEXT"], ["rating", "INTEGER"], ["rating_note", "TEXT"], ["rated_at", "TEXT"]] as const)
      if (!have.has(col)) this.db.run(`ALTER TABLE messages ADD COLUMN ${col} ${type}`);
  }

  // ---- principals ----
  addPrincipal(p: Partial<Principal> & { name: string; kind: Kind }): string {
    const token = newToken();
    this.db
      .query(
        `INSERT INTO principals (name, kind, token_hash, scopes, target, daily_limit, max_pending, max_chars, review_left, can_answer, created, expires, note)
         VALUES ($name, $kind, $hash, $scopes, $target, $daily, $pending, $chars, $review, $answer, $created, $expires, $note)`,
      )
      .run({
        name: p.name,
        kind: p.kind,
        hash: hashToken(token),
        scopes: JSON.stringify(p.scopes ?? []),
        target: p.target ?? "mac",
        daily: p.daily_limit ?? null,
        pending: p.max_pending ?? null,
        chars: p.max_chars ?? null,
        review: p.review_left ?? 0,
        answer: p.can_answer ? 1 : 0,
        created: now(),
        expires: p.expires ?? null,
        note: p.note ?? null,
      });
    return token;
  }
  rotate(name: string): string | null {
    const token = newToken();
    const r = this.db.query(`UPDATE principals SET token_hash = $h, revoked = NULL WHERE name = $n`).run({ h: hashToken(token), n: name });
    return r.changes ? token : null;
  }
  revoke(name: string): boolean {
    return this.db.query(`UPDATE principals SET revoked = $t WHERE name = $n AND revoked IS NULL`).run({ t: now(), n: name }).changes > 0;
  }
  update(name: string, fields: Partial<Principal>): boolean {
    const cols: Record<string, string | number | null> = {};
    if (fields.scopes) cols.scopes = JSON.stringify(fields.scopes);
    for (const k of ["target", "daily_limit", "max_pending", "max_chars", "review_left", "expires", "note"] as const)
      if (k in fields) cols[k] = fields[k] ?? null;
    if ("can_answer" in fields) cols.can_answer = fields.can_answer ? 1 : 0;
    const keys = Object.keys(cols);
    if (!keys.length) return false;
    const sql = `UPDATE principals SET ${keys.map((k) => `${k} = $${k}`).join(", ")} WHERE name = $name`;
    return this.db.query(sql).run({ ...cols, name }).changes > 0;
  }
  private row(r: PrincipalRow): Principal {
    const { token_hash: _h, created: _c, ...rest } = r;
    return { ...rest, scopes: JSON.parse(r.scopes) as string[], can_answer: r.can_answer === 1 };
  }
  principal(name: string): Principal | null {
    const r = this.db.query<PrincipalRow, { n: string }>(`SELECT * FROM principals WHERE name = $n`).get({ n: name });
    return r ? this.row(r) : null;
  }
  principals(): Principal[] {
    return this.db.query<PrincipalRow, []>(`SELECT * FROM principals ORDER BY kind, name`).all().map((r) => this.row(r));
  }
  /** The active principal for a bearer token, or null (unknown, revoked or expired). */
  authenticate(token: string): Principal | null {
    if (!token.startsWith("a2a_")) return null;
    const r = this.db.query<PrincipalRow, { h: string }>(`SELECT * FROM principals WHERE token_hash = $h`).get({ h: hashToken(token) });
    if (!r) return null;
    const p = this.row(r);
    if (p.revoked) return null;
    if (p.expires && p.expires < now()) return null;
    return p;
  }

  // ---- messages ----
  create(m: { sender: Principal; target: string; scope: string; question: string; context?: string | null; asker_dir?: string | null; kind?: string; ip?: string | null }): Message {
    const id = newId();
    this.db
      .query(
        `INSERT INTO messages (id, sender, sender_kind, target, kind, scope, question, context, asker_dir, status, ip, created)
         VALUES ($id, $sender, $sk, $target, $kind, $scope, $q, $ctx, $dir, 'pending', $ip, $created)`,
      )
      .run({
        id, sender: m.sender.name, sk: m.sender.kind, target: m.target, kind: m.kind ?? "question", scope: m.scope,
        q: m.question, ctx: m.context ?? null, dir: m.asker_dir ?? null, ip: m.ip ?? null, created: now(),
      });
    return this.get(id)!;
  }
  get(id: string): Message | null {
    return this.db.query<Message, { id: string }>(`SELECT * FROM messages WHERE id = $id`).get({ id }) ?? null;
  }
  list(sender: string, limit = 30): Message[] {
    return this.db.query<Message, { s: string; l: number }>(`SELECT * FROM messages WHERE sender = $s ORDER BY created DESC LIMIT $l`).all({ s: sender, l: limit });
  }
  /** Questions sent today (UTC) by this principal, whatever their state. */
  countToday(sender: string): number {
    const day = now().slice(0, 10);
    return this.db.query<{ n: number }, { s: string; d: string }>(`SELECT count(*) AS n FROM messages WHERE sender = $s AND created >= $d`).get({ s: sender, d: day })?.n ?? 0;
  }
  countOpen(sender: string): number {
    return this.db.query<{ n: number }, { s: string }>(`SELECT count(*) AS n FROM messages WHERE sender = $s AND status IN ('pending','claimed','review')`).get({ s: sender })?.n ?? 0;
  }
  /** Marks questions claimed longer than staleMin ago as interrupted; returns how many. */
  expireStale(target: string, staleMin: number): number {
    const cut = new Date(Date.now() - staleMin * 60_000).toISOString();
    return this.db
      .query(`UPDATE messages SET status = 'error', answer = 'La respuesta se interrumpió en la máquina que contesta. Volvé a preguntar.', answered_at = $t
              WHERE target = $target AND status = 'claimed' AND claimed_at < $cut`)
      .run({ t: now(), target, cut }).changes;
  }
  /** Atomically takes the oldest pending message for this target. */
  claim(target: string): Message | null {
    return this.db.transaction(() => {
      const m = this.db.query<{ id: string }, { t: string }>(`SELECT id FROM messages WHERE target = $t AND status = 'pending' ORDER BY created LIMIT 1`).get({ t: target });
      if (!m) return null;
      this.db.query(`UPDATE messages SET status = 'claimed', claimed_at = $now WHERE id = $id`).run({ now: now(), id: m.id });
      return this.get(m.id);
    })();
  }
  /** Stores the courier's answer. A guest's ok answer waits for review while the guest has reviews left. */
  answer(id: string, by: string, status: Status, answer: string, account: string | null): Message | null {
    return this.db.transaction(() => {
      const m = this.get(id);
      if (!m || m.status !== "claimed" || m.target !== by) return null;
      let st = status;
      if (st === "ok" && m.sender_kind === "guest") {
        const p = this.principal(m.sender);
        if (p && p.review_left > 0) st = "review";
      }
      this.db.query(`UPDATE messages SET status = $st, answer = $a, account = $acc, answered_by = $by, answered_at = $t WHERE id = $id`)
        .run({ st, a: answer, acc: account, by, t: now(), id });
      return this.get(id);
    })();
  }
  reviews(): Message[] {
    return this.db.query<Message, []>(`SELECT * FROM messages WHERE status = 'review' ORDER BY answered_at`).all();
  }
  review(id: string, by: string, approve: boolean, note?: string): Message | null {
    return this.db.transaction(() => {
      const m = this.get(id);
      if (!m || m.status !== "review") return null;
      if (approve) {
        this.db.query(`UPDATE messages SET status = 'ok', reviewed_by = $by, reviewed_at = $t, review_note = $note WHERE id = $id`)
          .run({ by, t: now(), note: note ?? null, id });
        this.db.query(`UPDATE principals SET review_left = max(review_left - 1, 0) WHERE name = $n`).run({ n: m.sender });
      } else {
        const txt = "La respuesta no se aprobó." + (note ? ` Nota: ${note}` : "");
        this.db.query(`UPDATE messages SET status = 'refused', answer = $a, reviewed_by = $by, reviewed_at = $t, review_note = $note WHERE id = $id`)
          .run({ a: txt, by, t: now(), note: note ?? null, id });
      }
      return this.get(id);
    })();
  }
  /** The asker's verdict on a finished answer (1 = did not help, 5 = solved it); a new one replaces the last. */
  rate(id: string, sender: string, rating: number, note: string | null): Message | "not-found" | "not-final" {
    const m = this.get(id);
    if (!m || m.sender !== sender) return "not-found";
    if (!FINAL.includes(m.status)) return "not-final";
    this.db.query(`UPDATE messages SET rating = $r, rating_note = $n, rated_at = $t WHERE id = $id`).run({ r: rating, n: note, t: now(), id });
    return this.get(id)!;
  }
  /** Every message created since `since` (ISO), newest first, without its text. */
  audit(since: string): AuditRow[] {
    return this.db
      .query<AuditRow, { s: string }>(
        `SELECT id, sender, sender_kind, target, kind, scope, status, account, answered_by, created, claimed_at, answered_at,
                reviewed_by, reviewed_at, review_note, rating, rating_note, rated_at, purged, length(question) AS q_chars
         FROM messages WHERE created >= $s ORDER BY created DESC`)
      .all({ s: since });
  }
  /** Drops the text of finished messages: guests after guestDays, owners after ownerDays. Metadata stays. */
  purge(guestDays = 7, ownerDays = 14): number {
    const cut = (d: number) => new Date(Date.now() - d * 86_400_000).toISOString();
    return this.db
      .query(`UPDATE messages SET question = NULL, context = NULL, answer = NULL, purged = $t
              WHERE purged IS NULL AND status IN ('ok','held','refused','error')
                AND ((sender_kind = 'guest' AND answered_at < $g) OR (sender_kind = 'owner' AND answered_at < $o))`)
      .run({ t: now(), g: cut(guestDays), o: cut(ownerDays) }).changes;
  }
}
