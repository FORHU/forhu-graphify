import { ChangeMessageVisibilityCommand, DeleteMessageCommand, GetQueueAttributesCommand, ReceiveMessageCommand, SQSClient } from "@aws-sdk/client-sqs";
import { AWS_REGION, AWS_SQS_ENDPOINT } from "../config";
import logger from "../utils/logger";

// Same pattern as ilovelawyer-api's lib/sqs.ts. Credentials come from the SDK's own chain
// (env vars locally, the instance role in AWS).
const client = new SQSClient({ region: AWS_REGION, ...(AWS_SQS_ENDPOINT ? { endpoint: AWS_SQS_ENDPOINT } : {}) });

const WAIT_TIME_SECONDS = 20;
const MAX_BATCH_SIZE = 10;
/** A failed receive returns at once; without this pause the poll loop would spin. */
const RECEIVE_ERROR_BACKOFF_MS = 5000;

export interface ReceivedMessage {
  body: string;
  receiptHandle: string;
  messageId: string;
  /** How many times SQS has delivered it, counting this one. After the redrive limit it goes to the DLQ. */
  receiveCount: number;
}

let failing = false;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Long-polls; never throws (a failure yields no messages after a short pause, logged once per outage). */
export async function receiveMessages(queueUrl: string, maxMessages: number, visibilityTimeoutSeconds: number): Promise<ReceivedMessage[]> {
  try {
    const result = await client.send(
      new ReceiveMessageCommand({
        QueueUrl: queueUrl,
        MaxNumberOfMessages: Math.max(1, Math.min(maxMessages, MAX_BATCH_SIZE)),
        WaitTimeSeconds: WAIT_TIME_SECONDS,
        VisibilityTimeout: visibilityTimeoutSeconds,
        MessageSystemAttributeNames: ["ApproximateReceiveCount"],
      }),
    );
    if (failing) logger.info("SQS: receiving again", { queueUrl });
    failing = false;
    return (result.Messages ?? [])
      .filter((m) => m.Body && m.ReceiptHandle)
      .map((m) => ({
        body: m.Body as string,
        receiptHandle: m.ReceiptHandle as string,
        messageId: m.MessageId ?? "",
        receiveCount: Number(m.Attributes?.ApproximateReceiveCount ?? 1),
      }));
  } catch (err) {
    if (!failing) logger.warn("SQS: receive failed", { queueUrl, err });
    failing = true;
    await sleep(RECEIVE_ERROR_BACKOFF_MS);
    return [];
  }
}

export async function deleteMessage(queueUrl: string, receiptHandle: string): Promise<void> {
  await client.send(new DeleteMessageCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle }));
}

/** Runs `job` while renewing the message's visibility, so a long job is never handed to a second worker. */
export async function withVisibilityHeartbeat<T>(queueUrl: string, receiptHandle: string, visibilityTimeoutSeconds: number, job: () => Promise<T>): Promise<T> {
  const interval = setInterval(() => {
    client
      .send(new ChangeMessageVisibilityCommand({ QueueUrl: queueUrl, ReceiptHandle: receiptHandle, VisibilityTimeout: visibilityTimeoutSeconds }))
      .catch(() => {});
  }, Math.max(5_000, (visibilityTimeoutSeconds * 1000) / 3));
  try {
    return await job();
  } finally {
    clearInterval(interval);
  }
}

/** Messages waiting and in flight on a queue (SQS's approximate counts), or null when it can't be read. */
export async function queueDepth(queueUrl: string): Promise<{ waiting: number; inFlight: number } | null> {
  if (!queueUrl) return null;
  try {
    const result = await client.send(
      new GetQueueAttributesCommand({ QueueUrl: queueUrl, AttributeNames: ["ApproximateNumberOfMessages", "ApproximateNumberOfMessagesNotVisible"] }),
    );
    return {
      waiting: Number(result.Attributes?.ApproximateNumberOfMessages ?? 0),
      inFlight: Number(result.Attributes?.ApproximateNumberOfMessagesNotVisible ?? 0),
    };
  } catch (err) {
    logger.warn("Graphify: couldn't read queue depth", { err });
    return null;
  }
}
