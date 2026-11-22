import { existsSync } from "node:fs";
import Database from "better-sqlite3";
import { db, databasePath } from "../../database/database";
import { episodeContext } from "./episodeStore";
import { preferenceContext } from "./learnPreference";
import { memoryContext } from "./longTermMemoryStore";
import { isMemoryRecall } from "./memoryIntent";
import type { DiscordParticipant } from "../../types/discordParticipant";

type MemorySource = "Web app" | "Discord";
let localSource: MemorySource = "Web app";
let peerPath: string | undefined;
let peer: Database.Database | undefined;

export function configureMemorySources(source: MemorySource, path?: string) {
  peer?.close();
  peer = undefined;
  localSource = source;
  peerPath = path !== databasePath ? path : undefined;
}

function peerDatabase() {
  if (peer || !peerPath || !existsSync(peerPath)) return peer;
  const candidate = new Database(peerPath, { readonly: true, fileMustExist: true });
  // The other process may be opening a new database at the same time.
  const columns = candidate.pragma("table_info(memories)") as { name: string }[];
  if (!columns.some(({ name }) => name === "updated_at")) {
    candidate.close();
    return undefined;
  }
  peer = candidate;
  return peer;
}

export function sharedMemoryContext(query: string, discordSpeaker?: DiscordParticipant) {
  const overview = /\b(?:what (?:do|did|can) you (?:remember|recall|learn)|what (?:saved )?memories do you have|(?:show|list)(?: me)? (?:your |the )?(?:saved )?memories)\s*(?:(?:from|on|in) (discord|(?:the )?web(?: app)?))?\s*[.!?]*\s*$/i.exec(query);
  const sourceName = overview?.[1]?.toLowerCase();
  const personalRecall = discordSpeaker && isMemoryRecall(query) && /\babout me\b/i.test(query);
  const requestedSource = personalRecall || sourceName === "discord"
    ? "Discord"
    : sourceName ? "Web app" : undefined;
  const sources = [{ source: localSource, database: db }];
  const other = peerDatabase();
  if (other) {
    sources.push({
      source: localSource === "Web app" ? "Discord" : "Web app",
      database: other
    });
  }
  const sections: string[] = [];
  let hasRecall = false;
  for (const { source, database } of sources) {
    if (requestedSource && requestedSource !== source) continue;
    const recalled = [
      personalRecall ? undefined : preferenceContext(query, database, Boolean(overview)),
      episodeContext(query, database, Boolean(overview), discordSpeaker)
    ]
      .filter(Boolean);
    if (recalled.length) hasRecall = true;
    const context = [personalRecall ? undefined : memoryContext(database), ...recalled].filter(Boolean);
    if (context.length) sections.push(`Memory source: ${source}\n${context.join("\n")}`);
  }
  return {
    memory: sections.length
      ? [
          "These are memories from your connected apps. State where each recalled detail came from. Attribute memories to their original speakers. A Discord participant marked currentSpeaker is the same account even if its username changed. A reply target was referenced, and may not have spoken to Nova. A fact about a web user does not describe the current Discord speaker.",
          ...sections
        ].join("\n\n")
      : "",
    hasRecall
  };
}
