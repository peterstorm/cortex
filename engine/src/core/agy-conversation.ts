/**
 * An Antigravity CLI (`agy`) conversation, as cortex refers to one.
 *
 * Its id becomes a file name in the queue, an argument of `agy` and a
 * directory cortex deletes, and it always comes from outside: a hook's input,
 * a queue file, the output of `agy`. So it has a type of its own that only
 * `parseConversationId` makes.
 *
 * Pure: no I/O.
 */

export type ConversationId = string & { readonly __brand: 'ConversationId' };

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** agy's ids are UUIDs; null for anything else, so no id can be a path or a flag. */
export const parseConversationId = (raw: unknown): ConversationId | null =>
  typeof raw === 'string' && UUID.test(raw) ? (raw as ConversationId) : null;

export type AgyConversationRef = Readonly<{
  id: ConversationId;
  transcriptPath: string;
  /** Where the agent works; not the hook's own directory, which is the plugin's. */
  cwd: string;
}>;
