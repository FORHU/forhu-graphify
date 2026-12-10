import prisma from "../lib/prisma";

export default class ProcessedEventRepo {
  static async seen(eventId: string): Promise<boolean> {
    return (await prisma.processedEvent.count({ where: { eventId } })) > 0;
  }

  /** Idempotent: a second record of the same event is ignored. */
  static async record(eventId: string, type: string): Promise<void> {
    await prisma.processedEvent.upsert({ where: { eventId }, create: { eventId, type }, update: {} });
  }
}
