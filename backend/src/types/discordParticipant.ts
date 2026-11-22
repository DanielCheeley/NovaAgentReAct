export type DiscordParticipant = {
  id: string;
  username: string;
  kind: "person" | "bot";
};

export type DiscordAttribution = {
  author: DiscordParticipant;
  replyTo?: DiscordParticipant;
};
