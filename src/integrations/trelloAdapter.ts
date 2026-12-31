import { Prisma } from "@prisma/client";
import axios from "axios";
import crypto from "node:crypto";
import { z } from "zod";
import { AppError } from "../errors/AppError";
import { describeError } from "../utils/safeError";
import { IssueTrackerAdapter, NormalizedWorkItem, SetupField, SetupValues, TrackerComment } from "./types";

// Other keys (approvers) are the tracker-neutral settings; the route checks those.
const trelloConfigSchema = z.object({
  apiKey: z.string().min(1),
  token: z.string().min(1),
  boardId: z.string().min(1),
  eligibleLabel: z.string().min(1),
  // Names of the lists whose cards are ready for the agent; a labelled card elsewhere (Backlog, Done) is not picked up.
  eligibleLists: z.array(z.string().min(1).max(200)).min(1).max(20),
  repositoryId: z.string().uuid(),
});
type TrelloConfig = z.infer<typeof trelloConfigSchema>;
/**
 * Trello turns a file name that ends like a web address (CHANGELOG.md) into a link to a stranger's site, so file
 * names go out as code. Code and real links are left as they are; no list of file types, since any may be an address.
 */
export const fileNamesAsCode = (text: string) =>
  text.replace(/```[\s\S]*?```|`[^`\n]*`|[^\s`]+/g, (part) =>
    part.startsWith("`") || part.includes("://")
      ? part
      : part.replace(/(?<![\w@./\\-])(?:[\w@./\\-]|(?<=\/)\*{1,2})*\w\.[A-Za-z]\w+(?:[\w@/\\-]*[\w/])?/g, "`$&`"),
  );

export interface TrelloCard {
  id: string;
  name: string;
  desc: string;
  url: string;
  idList: string;
  labels: Array<{ id?: string; name: string }>;
}
/** A card's "commentCard" action, as GET /cards/:id/actions returns it. */
export interface TrelloCommentAction {
  id: string;
  date: string;
  idMemberCreator: string;
  memberCreator?: { username?: string; fullName?: string };
  data: { text?: string };
}

/** Comments oldest first; Trello lists actions newest first. */
export const toComments = (actions: TrelloCommentAction[]): TrackerComment[] =>
  actions
    .map((action) => ({
      id: action.id,
      authorId: action.idMemberCreator,
      authorName: action.memberCreator?.username ?? action.idMemberCreator,
      text: action.data.text ?? "",
      createdAt: new Date(action.date),
    }))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());

const asConfig = (value: Record<string, unknown>): TrelloConfig =>
  value as unknown as TrelloConfig;

/**
 * The ids of the board's lists named in `eligibleLists` (case-insensitive).
 * A name the board does not have is an error, not an empty match: after a
 * list is renamed, nothing would be picked up and nobody would be told.
 */
export const readyListIds = (lists: Array<{ id: string; name: string }>, eligibleLists: string[] | undefined) => {
  if (!eligibleLists?.length)
    throw AppError.badRequest("This Trello connection names no ready lists (eligibleLists); create it again with the lists whose cards the agent may pick up");
  const ids = new Set<string>();
  for (const wanted of eligibleLists) {
    const list = lists.find((candidate) => candidate.name.toLowerCase() === wanted.toLowerCase());
    if (!list) throw AppError.badRequest(`Trello list "${wanted}" is not on the board (lists: ${lists.map((candidate) => candidate.name).join(", ")})`);
    ids.add(list.id);
  }
  return ids;
};

/**
 * Filters cards to the eligible label and the ready lists, and maps them to work items.
 * The revision hash formula is unchanged from the original adapter so
 * existing cards keep their execution idempotency keys.
 */
export const toWorkItems = (
  cards: TrelloCard[],
  config: Pick<TrelloConfig, "boardId" | "eligibleLabel">,
  readyLists: Set<string>,
): NormalizedWorkItem[] =>
  cards
    .filter((card) =>
      readyLists.has(card.idList) &&
      card.labels.some(
        (label) =>
          label.name.toLowerCase() === config.eligibleLabel.toLowerCase(),
      ),
    )
    .map((card) => ({
      externalId: card.id,
      boardId: config.boardId,
      title: card.name,
      description: card.desc,
      labels: card.labels,
      sourceUrl: card.url,
      revisionHash: crypto
        .createHash("sha256")
        .update(
          JSON.stringify({
            name: card.name,
            desc: card.desc,
            // Not whole labels: their `uses` count changes on every card when any
            // card gets or loses the label, which re-ran every labelled card.
            labels: card.labels.map(({ id, name }) => ({ id, name })),
            idList: card.idList,
          }),
        )
        .digest("hex"),
      rawSnapshot: card as unknown as Prisma.InputJsonObject,
    }));

const text = (value: SetupValues[string]) => (typeof value === "string" ? value.trim() : "");

const read = async <T>(path: string, key: string, token: string, fields: string) => {
  try {
    return (await axios.get<T>(`https://api.trello.com/1${path}`, { params: { key, token, fields }, timeout: 15000 })).data;
  } catch (error) {
    console.warn(`Trello setup: ${describeError(error)}`);
    throw AppError.badRequest("Trello did not accept that key and token");
  }
};

const authorize = (key: string) => `https://trello.com/1/authorize?expiration=never&name=Tickwright&scope=read,write&response_type=token&key=${encodeURIComponent(key)}`;

/** The key and token first, then the account's boards, then the chosen board's labels and lists. */
const setupFields = async (values: SetupValues) => {
  const key = text(values.apiKey);
  const token = text(values.token);
  const fields: SetupField[] = [
    { key: "apiKey", label: "Trello API key", kind: "secret", help: "Create a Power-Up, open its Trello Auth tab and generate a new API key.", link: { label: "Open Trello's app page", url: "https://trello.com/apps/admin" } },
    {
      key: "token",
      label: "Trello token",
      kind: "secret",
      // Comments need write; a token that expires would stop the polling without anyone noticing.
      // Connect: Trello posts the token back to the page, which its Trello Auth tab must allow as an origin.
      ...(key
        ? {
            connect: { label: "Connect Trello", url: `${authorize(key)}&callback_method=postMessage&return_url={origin}` },
            // "Invalid return_url" in the popup means this step was missed or the address differs (2026-12-15).
            help: "Once per key, before Connect: on Trello's app page, open the Power-Up this key belongs to, then its Trello Auth tab, add {origin} under Allowed origins exactly as written here (http, no / at the end), and save. Then Connect asks Trello to allow access and fills in the token. Or get a token yourself and paste it here.",
            link: { label: "Get a token to paste", url: authorize(key) },
          }
        : { help: "Enter the key and continue to connect your Trello account." }),
    },
  ];
  if (!key || !token) return { fields, more: true };
  const boards = await read<Array<{ id: string; name: string }>>("/members/me/boards", key, token, "name");
  fields.push({ key: "boardId", label: "Board", kind: "select", reload: true, options: boards.map((board) => ({ value: board.id, label: board.name })) });
  const boardId = text(values.boardId);
  if (!boards.some((board) => board.id === boardId)) return { fields, more: true };
  const board = `/boards/${encodeURIComponent(boardId)}`;
  const [labels, lists, members] = await Promise.all([
    read<Array<{ name: string }>>(`${board}/labels`, key, token, "name"),
    read<Array<{ name: string }>>(`${board}/lists`, key, token, "name"),
    read<Array<{ username: string; fullName: string }>>(`${board}/members`, key, token, "fullName,username"),
  ]);
  const named = (items: Array<{ name: string }>) => items.filter((item) => item.name).map((item) => ({ value: item.name, label: item.name }));
  fields.push(
    { key: "eligibleLabel", label: "Pick up cards with the label", kind: "select", options: named(labels), help: "Only named labels are listed." },
    { key: "eligibleLists", label: "In these lists", kind: "many", options: named(lists) },
  );
  return { fields, more: false, people: members.map((member) => ({ value: member.username, label: member.fullName })) };
};

export const trelloAdapter: IssueTrackerAdapter = {
  type: "TRELLO",
  externalSystem: "TRELLO",
  configSchema: trelloConfigSchema,
  setup: {
    name: "Trello",
    fields: setupFields,
    secrets: ["apiKey", "token"],
    config: (values, repository) => ({
      apiKey: text(values.apiKey),
      token: text(values.token),
      boardId: text(values.boardId),
      eligibleLabel: text(values.eligibleLabel),
      eligibleLists: values.eligibleLists ?? [],
      repositoryId: repository.id,
    }),
    // shortcut: compares full board ids, which the page always stores; normalise if a connection made by API holds a short link.
    source: (config) => `${String(config.boardId)} ${String(config.eligibleLabel).toLowerCase()}`,
    describe: async (config) => {
      const { apiKey, token, boardId, eligibleLabel, eligibleLists } = asConfig(config);
      // The id still says which board when Trello cannot be asked for its name.
      const board = await read<{ name: string }>(`/boards/${encodeURIComponent(boardId)}`, apiKey, token, "name").then((found) => found.name, () => boardId);
      return [
        { label: "Board", value: board },
        { label: "Label", value: eligibleLabel },
        { label: "Lists", value: (eligibleLists ?? []).join(", ") },
      ];
    },
  },

  async fetchEligibleItems(rawConfig) {
    const config = asConfig(rawConfig);
    const lists = await axios.get<Array<{ id: string; name: string }>>(
      `https://api.trello.com/1/boards/${encodeURIComponent(config.boardId)}/lists`,
      { params: { key: config.apiKey, token: config.token, fields: "name" }, timeout: 15000 },
    );
    const ready = readyListIds(lists.data, config.eligibleLists);
    const response = await axios.get<TrelloCard[]>(
      `https://api.trello.com/1/boards/${encodeURIComponent(config.boardId)}/cards`,
      {
        params: {
          key: config.apiKey,
          token: config.token,
          fields: "name,desc,url,idList,labels",
        },
        timeout: 15000,
      },
    );
    return {
      repositoryId: config.repositoryId,
      items: toWorkItems(response.data, config, ready),
    };
  },

  async comment(rawConfig, cardId, text) {
    const config = asConfig(rawConfig);
    await axios.post(
      `https://api.trello.com/1/cards/${encodeURIComponent(cardId)}/actions/comments`,
      null,
      {
        params: { key: config.apiKey, token: config.token, text: fileNamesAsCode(text) },
        timeout: 15000,
      },
    );
  },

  async fetchComments(rawConfig, cardId, since) {
    const config = asConfig(rawConfig);
    const response = await axios.get<TrelloCommentAction[]>(
      `https://api.trello.com/1/cards/${encodeURIComponent(cardId)}/actions`,
      {
        params: {
          key: config.apiKey,
          token: config.token,
          filter: "commentCard",
          since: since.toISOString(),
          limit: 50,
          memberCreator_fields: "username,fullName",
        },
        timeout: 15000,
      },
    );
    return toComments(response.data);
  },
};
