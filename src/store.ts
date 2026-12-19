import { randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { InventoryEntry } from './inventory.ts';

export const HOUR = 60 * 60 * 1000;
const MINUTE = 60 * 1000;
const DEFAULT_OFFER_MINUTES = 5;

type Settings = {
  roleId: string | null;
  cooldownHours: number;
  offerMinutes: number;
  rerollLimit: number;
  paused: number;
};

type Offer = {
  id: number;
  title: string;
  titleKey: string;
  steamAppId: number | null;
  status: 'active' | 'expired' | 'accepted';
  expiresAt: number;
  rerollLimit: number;
  rerollsUsed: number;
};

type Delivery = { id: number; title: string; key: string; token: string };
export type OfferAction = 'accept' | 'reroll' | 'cancel';

type PreviousRoll = {
  id: number;
  nextRollAt: number;
  status: Offer['status'];
  titleKey: string;
  rerollLimit: number;
  rerollsUsed: number;
  cancelled: number;
};

const selectOffer = `
  SELECT rolls.id, rolls.status, rolls.expires_at AS expiresAt, rolls.reroll_limit AS rerollLimit,
    rolls.rerolls_used AS rerollsUsed, inventory.title, inventory.title_key AS titleKey, inventory.steam_app_id AS steamAppId
  FROM rolls JOIN inventory ON inventory.id = rolls.key_id
`;

export class GiveawayStore {
  private db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    this.db = new DatabaseSync(path, { timeout: 5_000 });
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE IF NOT EXISTS settings (
        guild_id TEXT PRIMARY KEY,
        role_id TEXT,
        cooldown_hours INTEGER NOT NULL DEFAULT 168,
        offer_minutes INTEGER NOT NULL DEFAULT ${DEFAULT_OFFER_MINUTES},
        reroll_limit INTEGER NOT NULL DEFAULT 1,
        paused INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE IF NOT EXISTS inventory (
        id INTEGER PRIMARY KEY,
        guild_id TEXT NOT NULL,
        title TEXT NOT NULL,
        title_key TEXT NOT NULL,
        steam_key TEXT NOT NULL UNIQUE,
        steam_app_id INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS inventory_titles ON inventory(guild_id, title_key);
      CREATE TABLE IF NOT EXISTS rolls (
        id INTEGER PRIMARY KEY,
        guild_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        key_id INTEGER NOT NULL REFERENCES inventory(id),
        next_roll_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        reroll_limit INTEGER NOT NULL,
        rerolls_used INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL CHECK (status IN ('active', 'expired', 'accepted')),
        dm_sent INTEGER NOT NULL DEFAULT 0,
        delivery_token TEXT,
        delivery_until INTEGER
      ) STRICT;
      CREATE INDEX IF NOT EXISTS roll_cooldowns ON rolls(guild_id, user_id, next_roll_at DESC);
      CREATE UNIQUE INDEX IF NOT EXISTS one_active_roll ON rolls(guild_id, user_id) WHERE status = 'active';
      CREATE UNIQUE INDEX IF NOT EXISTS one_owner_per_key ON rolls(key_id) WHERE status IN ('active', 'accepted');
      CREATE TABLE IF NOT EXISTS shown_titles (
        roll_id INTEGER NOT NULL REFERENCES rolls(id),
        title_key TEXT NOT NULL,
        PRIMARY KEY (roll_id, title_key)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS cancelled_rolls (
        roll_id INTEGER PRIMARY KEY REFERENCES rolls(id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS google_doc_inventory (
        key_id INTEGER PRIMARY KEY REFERENCES inventory(id),
        document_id TEXT NOT NULL,
        marked INTEGER NOT NULL DEFAULT 0
      ) STRICT;
    `);
    this.transaction(() => {
      const columns = this.db.prepare('PRAGMA table_info(inventory)').all();
      if (!columns.some(column => column.name === 'steam_app_id')) {
        this.db.exec('ALTER TABLE inventory ADD COLUMN steam_app_id INTEGER');
      }
      if (this.db.prepare('PRAGMA user_version').get()?.user_version === 0) {
        this.db.prepare('UPDATE settings SET offer_minutes = ? WHERE offer_minutes = 15').run(DEFAULT_OFFER_MINUTES);
        this.db.exec('PRAGMA user_version = 1');
      }
    });
  }

  close() {
    this.db.close();
  }

  settings(guildId: string): Settings {
    const row = this.db.prepare(`
      SELECT role_id AS roleId, cooldown_hours AS cooldownHours, offer_minutes AS offerMinutes,
        reroll_limit AS rerollLimit, paused FROM settings WHERE guild_id = ?
    `).get(guildId) as Settings | undefined;
    return row ?? { roleId: null, cooldownHours: 168, offerMinutes: DEFAULT_OFFER_MINUTES, rerollLimit: 1, paused: 0 };
  }

  updateSettings(guildId: string, changes: Partial<Settings>) {
    return this.transaction(() => {
      const updated = { ...this.settings(guildId), ...changes };
      this.db.prepare(`
        INSERT INTO settings VALUES (?, ?, ?, ?, ?, ?)
        ON CONFLICT(guild_id) DO UPDATE SET role_id = excluded.role_id,
          cooldown_hours = excluded.cooldown_hours, offer_minutes = excluded.offer_minutes,
          reroll_limit = excluded.reroll_limit, paused = excluded.paused
      `).run(guildId, updated.roleId, updated.cooldownHours, updated.offerMinutes, updated.rerollLimit, updated.paused);
      return updated;
    });
  }

  importInventory(guildId: string, entries: InventoryEntry[], preview = false, documentId?: string) {
    return this.transaction(() => {
      const find = this.db.prepare('SELECT id, guild_id AS guildId FROM inventory WHERE steam_key = ?');
      const insert = this.db.prepare('INSERT INTO inventory (guild_id, title, title_key, steam_key, steam_app_id) VALUES (?, ?, ?, ?, ?)');
      const link = this.db.prepare(`
        INSERT INTO google_doc_inventory (key_id, document_id) VALUES (?, ?)
        ON CONFLICT(key_id) DO UPDATE SET document_id = excluded.document_id, marked = 0
        WHERE google_doc_inventory.document_id <> excluded.document_id
      `);
      const seen = new Set<string>();
      let added = 0;
      for (const entry of entries) {
        if (seen.has(entry.key)) continue;
        seen.add(entry.key);
        const existing = find.get(entry.key) as { id: number; guildId: string } | undefined;
        if (existing) {
          if (!preview && documentId && existing.guildId === guildId) link.run(existing.id, documentId);
          continue;
        }
        if (!preview) {
          const { lastInsertRowid } = insert.run(guildId, entry.title, entry.titleKey, entry.key, entry.steamAppId ?? null);
          if (documentId) link.run(lastInsertRowid, documentId);
        }
        added++;
      }
      return { added, duplicates: entries.length - added };
    });
  }

  unregisteredEntries(entries: InventoryEntry[]) {
    const exists = this.db.prepare('SELECT 1 FROM inventory WHERE steam_key = ?');
    const seen = new Set<string>();
    return entries.filter(entry => {
      if (seen.has(entry.key)) return false;
      seen.add(entry.key);
      return !exists.get(entry.key);
    });
  }

  pendingGoogleDocClaims(guildId: string, documentId: string) {
    return this.db.prepare(`
      SELECT inventory.id, inventory.steam_key AS key
      FROM google_doc_inventory JOIN inventory ON inventory.id = google_doc_inventory.key_id
      JOIN rolls ON rolls.key_id = inventory.id AND rolls.status = 'accepted'
      WHERE inventory.guild_id = ? AND google_doc_inventory.document_id = ? AND google_doc_inventory.marked = 0
    `).all(guildId, documentId) as { id: number; key: string }[];
  }

  finishGoogleDocClaims(documentId: string, ids: number[]) {
    this.transaction(() => {
      const mark = this.db.prepare('UPDATE google_doc_inventory SET marked = 1 WHERE document_id = ? AND key_id = ?');
      for (const id of ids) mark.run(documentId, id);
    });
  }

  counts(guildId: string, now = Date.now()) {
    return this.transaction(() => {
      this.expire(guildId, now);
      return this.db.prepare(`
        SELECT count(*) FILTER (WHERE rolls.id IS NULL) AS available,
          count(*) FILTER (WHERE rolls.status = 'active') AS reserved,
          count(*) FILTER (WHERE rolls.status = 'accepted') AS claimed,
          count(*) FILTER (WHERE rolls.status = 'accepted' AND rolls.dm_sent = 0) AS pending
        FROM inventory LEFT JOIN rolls ON rolls.key_id = inventory.id AND rolls.status IN ('active', 'accepted')
        WHERE inventory.guild_id = ?
      `).get(guildId) as { available: number; reserved: number; claimed: number; pending: number };
    });
  }

  resetMemberRoll(guildId: string, userId: string, now = Date.now()) {
    this.db.prepare(`
      UPDATE rolls
      SET next_roll_at = min(next_roll_at, ?),
          status = CASE WHEN status = 'active' THEN 'expired' ELSE status END
      WHERE guild_id = ? AND user_id = ? AND (next_roll_at > ? OR status = 'active')
    `).run(now, guildId, userId, now);
  }

  roll(guildId: string, userId: string, now = Date.now()) {
    return this.transaction(() => {
      this.expire(guildId, now);
      const existing = this.db.prepare(`${selectOffer} WHERE rolls.guild_id = ? AND user_id = ? AND status = 'active'`)
        .get(guildId, userId) as Offer | undefined;
      if (existing) return { kind: 'existing', offer: existing } as const;
      const settings = this.settings(guildId);
      if (settings.paused) return { kind: 'paused' } as const;

      const latest = this.db.prepare(`
        SELECT rolls.id, rolls.status, next_roll_at AS nextRollAt, inventory.title_key AS titleKey,
          reroll_limit AS rerollLimit, rerolls_used AS rerollsUsed, cancelled_rolls.roll_id IS NOT NULL AS cancelled
        FROM rolls JOIN inventory ON inventory.id = rolls.key_id
        LEFT JOIN cancelled_rolls ON cancelled_rolls.roll_id = rolls.id
        WHERE rolls.guild_id = ? AND user_id = ? ORDER BY next_roll_at DESC, rolls.id DESC LIMIT 1
      `).get(guildId, userId) as PreviousRoll | undefined;
      const current = latest && latest.nextRollAt > now ? latest : undefined;
      if (current && !current.cancelled) {
        return { kind: 'cooldown', nextRollAt: current.nextRollAt, claimed: current.status === 'accepted' } as const;
      }

      const key = (current && this.randomKey(guildId, current.id, current.titleKey)) ?? this.randomKey(guildId, 0);
      if (!key) return { kind: 'empty' } as const;
      const inserted = this.db.prepare(`
        INSERT INTO rolls (guild_id, user_id, key_id, next_roll_at, expires_at, reroll_limit, rerolls_used, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'active')
      `).run(
        guildId, userId, key.id, current?.nextRollAt ?? now + settings.cooldownHours * HOUR,
        now + settings.offerMinutes * MINUTE, current?.rerollLimit ?? settings.rerollLimit, current?.rerollsUsed ?? 0,
      );
      const id = Number(inserted.lastInsertRowid);
      if (current) {
        this.db.prepare('INSERT INTO shown_titles (roll_id, title_key) SELECT ?, title_key FROM shown_titles WHERE roll_id = ?')
          .run(id, current.id);
      }
      this.recordTitle(id, key.titleKey);
      return { kind: 'offer', offer: this.offerById(id) } as const;
    });
  }

  acceptedClaims(guildId: string, userId: string, search: string) {
    return this.db.prepare(`
      SELECT rolls.id, inventory.title FROM rolls JOIN inventory ON inventory.id = rolls.key_id
      WHERE rolls.guild_id = ? AND rolls.user_id = ? AND rolls.status = 'accepted'
        AND (instr(inventory.title_key, ?) > 0 OR CAST(rolls.id AS TEXT) = ?)
      ORDER BY rolls.id DESC LIMIT 25
    `).all(guildId, userId, search, search) as { id: number; title: string }[];
  }

  restoreClaim(
    guildId: string, userId: string, claimId: number, verifiedDoc?: { documentId: string; key: string },
  ) {
    return this.transaction(() => {
      const claim = this.db.prepare(`
        SELECT inventory.id AS keyId, inventory.title, inventory.steam_key AS key,
          rolls.delivery_token AS deliveryToken, google_doc_inventory.document_id AS documentId
        FROM rolls JOIN inventory ON inventory.id = rolls.key_id
        LEFT JOIN google_doc_inventory ON google_doc_inventory.key_id = inventory.id
        WHERE rolls.guild_id = ? AND rolls.user_id = ? AND rolls.id = ? AND rolls.status = 'accepted'
      `).get(guildId, userId, claimId) as {
        keyId: number; title: string; key: string; deliveryToken: string | null; documentId: string | null;
      } | undefined;
      if (!claim) return { kind: 'missing' } as const;
      if (claim.deliveryToken) return { kind: 'delivering' } as const;
      if (claim.documentId && (verifiedDoc?.documentId !== claim.documentId || verifiedDoc.key !== claim.key)) {
        return { kind: 'needs-doc', documentId: claim.documentId, key: claim.key } as const;
      }

      this.db.prepare("UPDATE rolls SET status = 'expired' WHERE id = ?").run(claimId);
      this.db.prepare('UPDATE google_doc_inventory SET marked = 0 WHERE key_id = ?').run(claim.keyId);
      return { kind: 'restored', title: claim.title } as const;
    });
  }

  act(guildId: string, userId: string, id: number, version: number, action: OfferAction, now = Date.now()) {
    return this.transaction(() => {
      this.expire(guildId, now);
      const offer = this.db.prepare(`${selectOffer} WHERE rolls.id = ? AND rolls.guild_id = ? AND user_id = ?`)
        .get(id, guildId, userId) as Offer | undefined;
      if (!offer || offer.status !== 'active' || offer.rerollsUsed !== version) return { kind: 'stale' } as const;

      if (action === 'accept') {
        this.db.prepare("UPDATE rolls SET status = 'accepted' WHERE id = ?").run(id);
        return { kind: 'accepted', id, title: offer.title } as const;
      }

      if (action === 'cancel') {
        // Closing the offer releases the key. The cancellation record lets the member resume their roll.
        const { nextRollAt } = this.db.prepare("UPDATE rolls SET status = 'expired' WHERE id = ? RETURNING next_roll_at AS nextRollAt")
          .get(id) as Pick<PreviousRoll, 'nextRollAt'>;
        this.db.prepare('INSERT INTO cancelled_rolls (roll_id) VALUES (?)').run(id);
        return { kind: 'cancelled', title: offer.title, rerollsRemaining: offer.rerollLimit - offer.rerollsUsed, nextRollAt } as const;
      }

      if (this.settings(guildId).paused) return { kind: 'paused' } as const;
      if (offer.rerollsUsed >= offer.rerollLimit) return { kind: 'limit' } as const;
      const key = this.randomKey(guildId, id);
      if (!key) return { kind: 'no-alternative' } as const;
      this.db.prepare('UPDATE rolls SET key_id = ?, rerolls_used = rerolls_used + 1 WHERE id = ?').run(key.id, id);
      this.recordTitle(id, key.titleKey);
      return { kind: 'offer', offer: this.offerById(id) } as const;
    });
  }

  claimDelivery(guildId: string, userId: string, rollId: number | null, now = Date.now()) {
    return this.transaction(() => {
      const candidate = this.db.prepare(`
        SELECT rolls.id, inventory.title, inventory.steam_key AS key
        FROM rolls JOIN inventory ON inventory.id = rolls.key_id
        WHERE rolls.guild_id = ? AND user_id = ? AND status = 'accepted' AND dm_sent = 0
          AND (? IS NULL OR rolls.id = ?)
          AND (delivery_until IS NULL OR delivery_until <= ?)
        ORDER BY rolls.id LIMIT 1
      `).get(guildId, userId, rollId, rollId, now) as Omit<Delivery, 'token'> | undefined;
      if (!candidate) return undefined;

      const token = randomUUID();
      this.db.prepare('UPDATE rolls SET delivery_token = ?, delivery_until = ? WHERE id = ?')
        .run(token, now + 2 * MINUTE, candidate.id);
      return { ...candidate, token };
    });
  }

  finishDelivery(delivery: Delivery, sent: boolean) {
    this.db.prepare(`
      UPDATE rolls SET dm_sent = ?, delivery_token = NULL, delivery_until = NULL
      WHERE id = ? AND delivery_token = ?
    `).run(Number(sent), delivery.id, delivery.token);
  }

  private offerById(id: number) {
    return this.db.prepare(`${selectOffer} WHERE rolls.id = ?`).get(id) as Offer;
  }

  private randomKey(guildId: string, rollId: number, preferredTitle: string | null = null) {
    return this.db.prepare(`
      WITH available AS (
        SELECT id, title_key FROM inventory WHERE guild_id = ?
          AND NOT EXISTS (SELECT 1 FROM rolls WHERE rolls.key_id = inventory.id AND status IN ('active', 'accepted'))
          AND (title_key = ? OR NOT EXISTS (
            SELECT 1 FROM shown_titles WHERE roll_id = ? AND shown_titles.title_key = inventory.title_key
          ))
      )
      SELECT id, title_key AS titleKey FROM available
      WHERE title_key = (SELECT title_key FROM available GROUP BY title_key ORDER BY (title_key = ?) DESC, random() LIMIT 1)
      ORDER BY random() LIMIT 1
    `).get(guildId, preferredTitle, rollId, preferredTitle) as { id: number; titleKey: string } | undefined;
  }

  private recordTitle(id: number, titleKey: string) {
    this.db.prepare('INSERT INTO shown_titles (roll_id, title_key) VALUES (?, ?) ON CONFLICT DO NOTHING').run(id, titleKey);
  }

  private expire(guildId: string, now: number) {
    this.db.prepare("UPDATE rolls SET status = 'expired' WHERE guild_id = ? AND status = 'active' AND expires_at <= ?")
      .run(guildId, now);
  }

  private transaction<T>(work: () => T) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = work();
      this.db.exec('COMMIT');
      return result;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}
