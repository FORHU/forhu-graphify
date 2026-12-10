import { EntityType } from "@prisma/client";
import { CARD_ENTITY_LIMIT } from "../constants/thresholds.constants";
import prisma from "../lib/prisma";
import { ExtractedMention } from "../services/entity-extract.service";
import { CaseEntity, CaseMention } from "../services/entity-links";
import { Decision, KnownEntity, NewKey } from "../services/entity-resolve.service";

/** Follows a key's decision to the entity it ends in: an existing id, or the key that becomes a new entity. */
export function finalTarget(id: string, decisions: Map<string, Decision>, depth = 0): { existing: string } | { create: string } {
  const d = decisions.get(id);
  if (!d || d.kind !== "match" || depth > 20) return { create: id };
  return "existing" in d.target ? { existing: d.target.existing } : finalTarget(d.target.pending, decisions, depth + 1);
}

/** The name, key and aliases an entity should have given the spellings its mentions still use, or null when
 * nothing changes. Mentions saved before keys were stored ("legacy") leave the key and aliases as they are. */
export function keptSpellings(
  entity: { normalizedKey: string; canonicalName: string; aliases: string[] },
  remaining: { texts: Set<string>; keys: Set<string>; legacy: boolean },
): { canonicalName: string; normalizedKey: string; aliases: string[] } | null {
  // The fullest spelling names the entity, as when spellings are merged; the current one wins a tie.
  const texts = [...remaining.texts].sort((a, b) => b.length - a.length || (a === entity.canonicalName ? -1 : b === entity.canonicalName ? 1 : a.localeCompare(b)));
  const canonicalName = texts[0] ?? entity.canonicalName;
  let normalizedKey = entity.normalizedKey;
  let aliases = entity.aliases;
  if (!remaining.legacy && remaining.keys.size) {
    normalizedKey = remaining.keys.has(entity.normalizedKey) ? entity.normalizedKey : [...remaining.keys].sort()[0];
    aliases = [...remaining.keys].filter((k) => k !== normalizedKey).sort();
  }
  const same = canonicalName === entity.canonicalName && normalizedKey === entity.normalizedKey && aliases.length === entity.aliases.length && aliases.every((a) => entity.aliases.includes(a));
  return same ? null : { canonicalName, normalizedKey, aliases };
}

export default class EntityRepo {
  static listForCase(caseId: string): Promise<KnownEntity[]> {
    return prisma.entity.findMany({
      where: { caseId },
      select: { id: true, type: true, normalizedKey: true, canonicalName: true, aliases: true },
    });
  }

  /** Replaces one document's mentions: creates the new entities, adds merged spellings to existing ones as
   * aliases (and the fuller spelling as the canonical name), then writes the mentions. One transaction. */
  static async saveDocumentMentions(caseId: string, documentId: string, mentions: ExtractedMention[], keys: NewKey[], decisions: Map<string, Decision>): Promise<void> {
    const keyById = new Map(keys.map((k) => [`${k.type}|${k.key}`, k]));
    await prisma.$transaction(async (tx) => {
      await tx.mention.deleteMany({ where: { documentId } });
      const entityOf = new Map<string, string>();
      for (const [id, key] of keyById) {
        const target = finalTarget(id, decisions);
        if ("create" in target) {
          const root = keyById.get(target.create)!;
          const entity = await tx.entity.upsert({
            where: { caseId_type_normalizedKey: { caseId, type: root.type, normalizedKey: root.key } },
            create: { caseId, type: root.type, normalizedKey: root.key, canonicalName: root.text },
            update: {},
            select: { id: true, canonicalName: true, aliases: true },
          });
          entityOf.set(id, entity.id);
          if (target.create !== id) await EntityRepo.mergeSpelling(tx, entity, key);
        } else {
          entityOf.set(id, target.existing);
          const entity = await tx.entity.findUnique({ where: { id: target.existing }, select: { id: true, canonicalName: true, aliases: true, normalizedKey: true } });
          if (entity && entity.normalizedKey !== key.key) await EntityRepo.mergeSpelling(tx, entity, key);
        }
      }
      await tx.mention.createMany({
        data: mentions.map((m) => ({
          caseId, documentId, entityId: entityOf.get(`${m.type}|${m.key}`)!, chunkIndex: m.chunkIndex,
          page: m.page, text: m.text, key: m.key, quote: m.quote, role: m.role,
        })),
      });
    }, { timeout: 60_000 });
  }

  private static async mergeSpelling(
    tx: Parameters<Parameters<typeof prisma.$transaction>[0]>[0],
    entity: { id: string; canonicalName: string; aliases: string[] },
    key: NewKey,
  ): Promise<void> {
    const aliases = entity.aliases.includes(key.key) ? entity.aliases : [...entity.aliases, key.key];
    const canonicalName = key.text.length > entity.canonicalName.length ? key.text : entity.canonicalName;
    await tx.entity.update({ where: { id: entity.id }, data: { aliases, canonicalName } });
  }

  /** Per active document, the entities it names, rarest in the case first, for its details card. */
  static async topEntitiesByDocument(caseId: string): Promise<Map<string, { id: string; type: EntityType; name: string }[]>> {
    const rows = await prisma.mention.findMany({
      where: { caseId, document: { status: "ACTIVE" } },
      distinct: ["documentId", "entityId"],
      select: { documentId: true, entity: { select: { id: true, type: true, canonicalName: true, idf: true } } },
    });
    const byDoc = new Map<string, { id: string; type: EntityType; name: string; idf: number }[]>();
    for (const r of rows) byDoc.set(r.documentId, [...(byDoc.get(r.documentId) ?? []), { id: r.entity.id, type: r.entity.type, name: r.entity.canonicalName, idf: r.entity.idf }]);
    return new Map(
      [...byDoc].map(([doc, list]) => [doc, list.sort((a, b) => b.idf - a.idf || a.name.localeCompare(b.name)).slice(0, CARD_ENTITY_LIMIT).map(({ id, type, name }) => ({ id, type, name }))]),
    );
  }

  static async deleteDocumentMentions(documentId: string): Promise<void> {
    await prisma.mention.deleteMany({ where: { documentId } });
  }

  static async caseMentions(caseId: string): Promise<{ entities: CaseEntity[]; mentions: CaseMention[] }> {
    const [entities, mentions] = await Promise.all([
      prisma.entity.findMany({ where: { caseId }, select: { id: true, type: true, canonicalName: true } }),
      prisma.mention.findMany({
        where: { caseId },
        select: { entityId: true, documentId: true, role: true, page: true, quote: true },
        orderBy: [{ documentId: "asc" }, { chunkIndex: "asc" }],
      }),
    ]);
    return { entities, mentions };
  }

  /**
   * After mentions were removed (a document deleted or read again, or its owner's AI consent withdrawn), each
   * entity keeps only the spellings its remaining mentions use: its name, aliases and key are worked out again
   * from them, so nothing read from a removed document survives in the entity. Entities with no mention left
   * are removed by saveStats. Returns how many entities changed.
   */
  static async pruneSpellings(caseId: string): Promise<number> {
    const [entities, rows] = await Promise.all([
      prisma.entity.findMany({ where: { caseId }, select: { id: true, normalizedKey: true, canonicalName: true, aliases: true } }),
      prisma.mention.findMany({ where: { caseId }, distinct: ["entityId", "text", "key"], select: { entityId: true, text: true, key: true } }),
    ]);
    const spellings = new Map<string, { texts: Set<string>; keys: Set<string>; legacy: boolean }>();
    for (const r of rows) {
      const s = spellings.get(r.entityId) ?? { texts: new Set<string>(), keys: new Set<string>(), legacy: false };
      s.texts.add(r.text);
      if (r.key) s.keys.add(r.key);
      else s.legacy = true;
      spellings.set(r.entityId, s);
    }
    let changed = 0;
    for (const entity of entities) {
      const s = spellings.get(entity.id);
      if (!s) continue;
      const next = keptSpellings(entity, s);
      if (!next) continue;
      try {
        await prisma.entity.update({ where: { id: entity.id }, data: next });
        changed++;
      } catch (err) {
        // Another entity of the case already has that key (two spellings resolved apart): keep the key, drop the rest.
        if ((err as { code?: string }).code !== "P2002") throw err;
        await prisma.entity.update({ where: { id: entity.id }, data: { canonicalName: next.canonicalName, aliases: next.aliases.filter((a) => a !== entity.normalizedKey) } });
        changed++;
      }
    }
    return changed;
  }

  /** Writes changed IDF and document counts, and removes entities no document mentions any more. */
  static async saveStats(caseId: string, stats: Map<string, { documentCount: number; idf: number }>): Promise<void> {
    const current = await prisma.entity.findMany({ where: { caseId }, select: { id: true, documentCount: true, idf: true, _count: { select: { mentions: true } } } });
    const orphans = current.filter((e) => e._count.mentions === 0).map((e) => e.id);
    const changed = current.filter((e) => {
      const s = stats.get(e.id);
      return s && e._count.mentions > 0 && (s.documentCount !== e.documentCount || s.idf !== e.idf);
    });
    await prisma.$transaction([
      ...(orphans.length ? [prisma.entity.deleteMany({ where: { id: { in: orphans } } })] : []),
      ...changed.map((e) => prisma.entity.update({ where: { id: e.id }, data: stats.get(e.id)! })),
    ]);
  }
}
