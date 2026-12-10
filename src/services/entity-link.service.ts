import { GRAPHIFY_LLM_MODEL } from "../config";
import EdgeRepo from "../repositories/edge.repository";
import EntityRepo from "../repositories/entity.repository";
import GraphDocumentRepo from "../repositories/graph-document.repository";
import { ENTITY_KINDS, computeEntityLinks } from "./entity-links";

/** Rebuilds a case's entity links from the mentions already stored. No LLM: it runs after every document
 * change (new, archived, restored, deleted), because one document changes every entity's IDF. */
export default class EntityLinkSvc {
  static async relinkCase(caseId: string): Promise<number> {
    // A removed document's spellings leave the entities it shared with others before anything is linked.
    await EntityRepo.pruneSpellings(caseId);
    const [{ entities, mentions }, activeIds] = await Promise.all([EntityRepo.caseMentions(caseId), GraphDocumentRepo.listActiveIds(caseId)]);
    const { links, stats } = computeEntityLinks(entities, mentions, activeIds);
    await EntityRepo.saveStats(caseId, stats);
    await EdgeRepo.replaceForCase(caseId, ENTITY_KINDS, links, GRAPHIFY_LLM_MODEL);
    return links.length;
  }
}
