import { z } from "zod";

export const AI_QUESTION_MAX = 4000;
export const AI_DAILY = 30; // questions a person may ask in a day

export const aiAskBody = z.strictObject({
  chatId: z.uuid().nullable(), // null: a new chat
  question: z.string().trim().min(1, "Type a question.").max(AI_QUESTION_MAX, `Use up to ${AI_QUESTION_MAX} characters.`),
});

export const aiChatsResponse = z.object({
  ready: z.boolean(), // false: no key is set, so nothing can be asked
  left: z.int(), // questions left today
  chats: z.array(z.object({ id: z.uuid(), title: z.string(), updatedAt: z.string() })),
});
export const aiChatResponse = z.object({
  id: z.uuid(),
  title: z.string(),
  messages: z.array(z.object({ role: z.enum(["user", "assistant"]), text: z.string() })),
});

/** The answer to a question comes as lines of JSON, one of these each, as it is written. */
export type AiEvent =
  | { type: "chat"; id: string; title: string } // first
  | { type: "look"; text: string } // what it is looking up
  | { type: "text"; text: string } // the next piece of the answer
  | { type: "error"; message: string } // last, when it failed; what came before stays
  | { type: "done" }; // last
