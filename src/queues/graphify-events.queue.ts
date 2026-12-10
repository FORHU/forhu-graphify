import { GRAPHIFY_EVENTS_QUEUE_URL } from "../config";
import { deleteMessage, receiveMessages, withVisibilityHeartbeat, ReceivedMessage } from "../lib/sqs";
import IngestSvc from "../services/ingest.service";
import { parseEvent } from "../validation/event.validation";
import logger from "../utils/logger";

/** Free links are cheap, but each job calls the API; a few at once keeps a bulk upload moving without crowding it. */
const CONCURRENCY = 3;
/** Renewed by the heartbeat while a job runs, so a long document is never handed to a second worker. */
const VISIBILITY_TIMEOUT_SECONDS = 120;

export default class GraphifyEventsQueue {
  private static running = false;
  private static active = 0;

  static start(): void {
    if (!GRAPHIFY_EVENTS_QUEUE_URL) throw new Error("GRAPHIFY_EVENTS_QUEUE_URL is not set");
    if (this.running) return;
    this.running = true;
    void this.loop();
    logger.info("Graphify events queue started", { concurrency: CONCURRENCY });
  }

  /** Stops taking new messages; resolves when the jobs in hand have finished. */
  static async stop(): Promise<void> {
    this.running = false;
    while (this.active > 0) await new Promise((resolve) => setTimeout(resolve, 200));
  }

  private static async loop(): Promise<void> {
    while (this.running) {
      const free = CONCURRENCY - this.active;
      if (free <= 0) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
      const messages = await receiveMessages(GRAPHIFY_EVENTS_QUEUE_URL, free, VISIBILITY_TIMEOUT_SECONDS);
      for (const message of messages) {
        this.active++;
        void this.run(message).finally(() => this.active--);
      }
    }
  }

  private static async run(message: ReceivedMessage): Promise<void> {
    const event = parseEvent(message.body);
    if (!event) {
      // Retrying can't fix a malformed message: drop it rather than let it cycle to the DLQ.
      logger.error("Graphify: dropped an unreadable event", { messageId: message.messageId });
      await deleteMessage(GRAPHIFY_EVENTS_QUEUE_URL, message.receiptHandle).catch(() => {});
      return;
    }
    try {
      const outcome = await withVisibilityHeartbeat(GRAPHIFY_EVENTS_QUEUE_URL, message.receiptHandle, VISIBILITY_TIMEOUT_SECONDS, () =>
        IngestSvc.handle(event),
      );
      await deleteMessage(GRAPHIFY_EVENTS_QUEUE_URL, message.receiptHandle);
      logger.info("Graphify: event handled", { type: event.type, eventId: event.eventId, outcome });
    } catch (err) {
      // Not acknowledged: SQS delivers it again after the visibility timeout, and moves it to the
      // dead-letter queue once the queue's maxReceiveCount is reached.
      logger.error("Graphify: event failed, will retry", { type: event.type, eventId: event.eventId, receiveCount: message.receiveCount, err });
    }
  }
}
