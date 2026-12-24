import { bridgeContract as native } from "./native";

export const bridgeContract = {
  protocolVersion: native.protocolVersion,
  methods: [
    ...native.methods.filter(m=>!m.name.startsWith("terminal.")&&!m.name.startsWith("chats.")&&m.name!=="accounts.activate"),
    { name: "web.catalog", mutation: false, model: false },
    { name: "web.history", mutation: false, model: false },
    { name: "web.items", mutation: false, model: false },
    { name: "web.item", mutation: false, model: false },
    { name: "web.models", mutation: false, model: false },
    { name: "web.activity", mutation: false, model: false },
    { name: "web.thread", mutation: false, model: false },
    { name: "web.usage", mutation: false, model: false },
    { name: "web.usageReset", mutation: true, model: false },
    { name: "web.create", mutation: true, model: false },
    { name: "web.send", mutation: true, model: true },
    { name: "web.sendStatus", mutation: false, model: false },
    { name: "web.interrupt", mutation: true, model: false },
    { name: "web.exit", mutation: true, model: false },
    { name: "web.resume", mutation: true, model: true },
    { name: "web.queueUpdate", mutation: true, model: false },
    { name: "web.queueCancel", mutation: true, model: false },
    { name: "web.queuePause", mutation: true, model: false },
    { name: "web.queueResume", mutation: true, model: true },
    { name: "web.pin", mutation: true, model: false },
    { name: "web.move", mutation: true, model: false },
    { name: "web.archive", mutation: true, model: false },
    { name: "web.delete", mutation: true, model: false },
    { name: "web.projectCreate", mutation: true, model: false },
    { name: "web.pending", mutation: false, model: false },
    { name: "web.respond", mutation: true, model: false },
    { name: "web.guiQuitPreview", mutation: false, model: false },
    { name: "web.guiQuit", mutation: true, model: false },
    { name: "web.codexmQuitPreview", mutation: false, model: false },
    { name: "web.codexmQuit", mutation: true, model: false },
    { name: "web.guiRelayStatus", mutation: false, model: false },
    { name: "web.completions", mutation: false, model: false },
    { name: "web.historyVersion", mutation: false, model: false },
    { name: "web.historySources", mutation: false, model: false },
    { name: "web.historyPage", mutation: false, model: false },
    { name: "web.dispatchQueued", mutation: false, model: false },
    { name: "web.catalogIndex", mutation: false, model: false },
    { name: "web.accountExclusions", mutation: false, model: false },
    { name: "web.legacyThreads", mutation: false, model: false },
    { name: "web.directories", mutation: false, model: false },
    { name: "web.skills", mutation: false, model: false },
    { name: "web.artifacts", mutation: false, model: false },
    { name: "web.artifactRegister", mutation: true, model: false },
    { name: "web.artifact", mutation: false, model: false },
    { name: "web.goalChange", mutation: true, model: true },
    { name: "web.rename", mutation: true, model: false },
    { name: "web.fork", mutation: true, model: false },
    { name: "web.review", mutation: true, model: true },
    { name: "web.compact", mutation: true, model: true },
  ],
};

export type MemberAuthor = { id: string; name: string };
export type MemberAppearance = { colors: Record<string, string>; legacy: Record<string, MemberAuthor> };
export const defaultMemberColor = "#f3a45f";
export const emptyMemberAppearance: MemberAppearance = { colors: {}, legacy: {} };

type MessageTimes = { startedAtMs?: number | null; completedAtMs?: number | null };
export type ChatItem = MessageTimes & { id: string; type: string; text?: string; phase?: string; artifactIds?: string[];
  memberAuthor?: MemberAuthor; authorKnown?: boolean;
  content?: Array<{ type: string; text?: string; path?: string; url?: string; artifactId?: string; [key: string]: unknown }>; [key: string]: unknown };
export type InputPosition = { itemId: string; at: number };
export type ChatTurn = { id: string; status: string; items: ChatItem[]; itemsView?: string; startedAt?: number; completedAt?: number;
  error?: { message: string } | null; artifacts?: ChatArtifact[]; fileRefs?: Record<string, string>;
  inputAfter?: Record<string, InputPosition> };
export type ChatThread = { id: string; name?: string; preview?: string; cwd: string; projectId?: string; status: { type: string }; updatedAt: number; recencyAt?: number; pinned?: boolean; archived?: boolean; externalOwner?: boolean; model?: string; reasoningEffort?: string; account?:string };
export type Project = { id: string; name: string; roots: Array<{ path: string }>; nativeId?:string };
export type CatalogSection = "chats" | "pinned" | "archived";
export type Catalog = { previousCursor?: string | null; pinnedCount?: number; threads: ChatThread[]; projects: Project[]; otherProjects?:Project[]; pinned: ChatThread[]; nextCursor?: string | null; accounts: Array<{ name: string; default?: boolean }>; defaultAccount?: string; guiQuitAvailable?: boolean; defaultCwd: string; total?:number };
export type PendingRequest = {
  request_id: string;
  method: string;
  account: string;
  params: Record<string, unknown>;
  decisions?: string[];
};
export type ChatHistoryPage = {
  turns: ChatTurn[];
  nextCursor?: string | null;
  sync?: HistorySync;
};
export type HistoryTurn = { id: string; digest: string };
export type HistoryBasis = { revision?: string; relayDigest?: string; turns: HistoryTurn[] };
export type HistorySync = { revision?: string; relayDigest?: string; order?: HistoryTurn[]; unchanged?: true };
export type QueuedInput = {
  id: string;
  input: Array<{ type: string; text?: string; text_elements?: unknown[] }>;
  account?: string;
  owned?: boolean;
  gui?: boolean;
  state?: "pending" | "sending" | "running" | "blocked" | "held" | "paused";
  detail?: string;
  continuation?: boolean;
  blocksFollowing?: boolean;
  skills?: ChatSkill[];
  uploads?: import("./uploads").ChatUpload[] | null;
  goal?: boolean;
  plan?: boolean;
};
export type RelayedInput = { id: string; text: string; observedTurnId?: string; afterItemId?: string; sentAt: number; acceptedAt: number };
export type ChatHistory = ChatHistoryPage & {
  thread: ChatThread;
  queue: QueuedInput[];
  queuePause?: string;
  queueOnlyPaused?: boolean;
  stoppedTurn?: { id?: string; token: string } | null;
  pending: PendingRequest[];
  relayedInputs?: RelayedInput[] | null;
  delivery?: { state: "ready" | "waiting" | "idle" | "unavailable" | "relay"; turnId?: string; gui?: boolean } | null;
  loginDraining?: boolean;
  loginGeneration?: number;
  webOnly?: boolean;
  guiHandoffAvailable?: boolean;
  executionAccount?: string;
  goal?: ThreadGoal | null;
};
export type ChatHistoryUpdate = Omit<ChatHistory, "turns"> & { turns?: ChatTurn[] };
export type ChatSkill = { id: string; name: string; description?: string; scope?: string };
export type ChatCommand = "status" | "rename" | "review" | "compact" | "exit";
export type ContextUsage = { tokens: number; window?: number };
export type ChatArtifact = {
  id: string;
  name: string;
  source: "visualization" | "workspace" | "generated" | "account-generated" | "attachment" | "upload";
  path: string;
  mime: string;
  size: number;
  version: string;
};

export function artifactURL(thread: string, id: string) {
  return "/artifacts/" + encodeURIComponent(thread) + "/" + encodeURIComponent(id);
}

export function artifactPreview(mime: string): "image" | "video" | undefined {
  if (["image/png", "image/jpeg", "image/gif", "image/webp"].includes(mime)) return "image";
  if (mime === "video/mp4" || mime === "video/webm") return "video";
}
export type ThreadGoal = {
  objective: string;
  status: "active" | "paused" | "blocked" | "usageLimited" | "budgetLimited" | "complete";
  tokenBudget?: number | null;
  tokensUsed: number;
  timeUsedSeconds: number;
  createdAt?: number;
};
export type ResetCredit = {
  id: string; resetType: string; status: string; expiresAt?: number; title?: string; description?: string;
};
export type ResetCreditOutcome = "reset" | "nothingToReset" | "noCredit" | "alreadyRedeemed";
export type AccountLimits = {
  fiveHour: number | null;
  week: number | null;
  fiveHourResetsAt?: number;
  weekResetsAt?: number;
  resetCredits?: { availableCount: number; credits: ResetCredit[] | null };
  revision?: string;
  loading: boolean;
};

export function chatIdFromPath(path: string): string {
  const match = /^\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/?$/i.exec(path);
  return match?.[1].toLowerCase() ?? "";
}

export function chatPath(id: string) {
  return id ? `/chat/${encodeURIComponent(id)}` : "/";
}

export type ChatActivity = {
  state: "running" | "responding" | "waiting" | "idle" | "unknown";
  source: "web" | "external";
  turnId?: string;
};
export type LiveTurn = {
  id: string;
  status: string;
  items: Array<MessageTimes & { id: string; type?: string; phase?: string; text: string; streaming: boolean;
    memberAuthor?: MemberAuthor; authorKnown?: boolean }>;
};
export type ChatActivitySnapshot = {
  writersKnown: boolean; threads: Record<string, ChatActivity>; turn?: LiveTurn; accountTurn?: boolean;
  pending?: PendingRequest[]; prediction?: { sourceTurnId: string; text: string };
  contextUsage?: ContextUsage;
};

export function workingActivity(activity?: ChatActivity) {
  return activity?.state === "running" || activity?.state === "responding";
}

export function mergeLiveTurn(turns: ChatTurn[], live?: LiveTurn): ChatTurn[] {
  const current = live?.items?.filter(item => item.text);
  if (!live || !current?.length) return turns;
  const index = turns.findIndex(turn => turn.id === live.id);
  const saved = turns[index];
  const finished = saved?.status === "completed" || saved?.status === "failed" || saved?.status === "interrupted";
  const items = new Map((saved?.items ?? []).map(item => [item.id, item]));
  for (const item of current) {
    if (finished && (item.phase !== "commentary" || items.has(item.id))) continue;
    if (!items.has(item.id) && saved?.items.some(other =>
      other.type === "agentMessage" && other.phase === item.phase && other.text === item.text
    )) continue;
    const previous = items.get(item.id);
    const merged: ChatItem = { ...item, type: item.type ?? "agentMessage", streaming: !finished && item.streaming };
    if (merged.startedAtMs == null && previous?.startedAtMs != null) merged.startedAtMs = previous.startedAtMs;
    if (merged.completedAtMs == null && previous?.completedAtMs != null) merged.completedAtMs = previous.completedAtMs;
    items.set(item.id, merged);
  }
  if (finished && items.size === saved.items.length) return turns;
  const updated: ChatTurn = { ...saved, id: live.id, status: finished ? saved.status : live.status, items: [...items.values()] };
  return index < 0 ? [...turns, updated] : turns.map((turn, i) => i === index ? updated : turn);
}

// A reply can start streaming before a steer, then reach native history
// after it. Use the observed reply only when it is still in this turn.
export function orderTurnItems(items: ChatItem[], inputAfter: Record<string, InputPosition>) {
  if (!Object.keys(inputAfter).length) return items;
  const positions = new Map(items.map((item, index) => [item.id, index]));
  const moved = new Set<string>();
  const following = new Map<string, ChatItem[]>();
  for (const [index, item] of items.entries()) {
    if (item.type !== "userMessage") continue;
    const reply = inputAfter[item.id]?.itemId;
    const position = reply === undefined ? undefined : positions.get(reply);
    if (position === undefined || position <= index || items[position].type === "userMessage") continue;
    const group = following.get(items[position].id) ?? [];
    group.push(item);
    following.set(items[position].id, group);
    moved.add(item.id);
  }
  if (!moved.size) return items;
  for (const group of following.values()) group.sort((a, b) => inputAfter[a.id].at - inputAfter[b.id].at);
  return items.flatMap(item => moved.has(item.id) ? [] : [item, ...(following.get(item.id) ?? [])]);
}

export function attributedTurnItems(items: ChatItem[], legacy: Record<string, MemberAuthor>) {
  let author: MemberAuthor | undefined;
  return items.map(item => {
    if (item.type === "userMessage") author = item.memberAuthor ?? (Object.hasOwn(legacy, item.id) ? legacy[item.id] : undefined);
    return { item, author: item.authorKnown ? item.memberAuthor : author };
  });
}

export type ChatModel = {
  model: string;
  displayName: string;
  isDefault: boolean;
  defaultEffort: string;
  efforts: string[];
  fast?: boolean;
};

export function modelsForPicker(models: ChatModel[]) {
  const index = models.findIndex(model => model.model === "gpt-6.3-astra");
  if (index <= 0) return models;
  return [models[index], ...models.slice(0, index), ...models.slice(index + 1)];
}

export type TurnSelection = { model: string; effort: string; fast: boolean };
export const inheritTurnSelection: TurnSelection = { model: "", effort: "", fast: false };

export function resolveTurnSelection(chat: ChatThread, models: ChatModel[], selection: TurnSelection) {
  const accountModel = models.find(model => model.isDefault) ?? models[0];
  const chatModel = chat.model ? models.find(model => model.model === chat.model) : accountModel;
  const preferredModel = selection.model ? models.find(model => model.model === selection.model) : chatModel;
  const selectedModel = preferredModel ?? accountModel;
  const efforts = selectedModel?.efforts ?? [];
  const inheritedEffort = chat.reasoningEffort || chatModel?.defaultEffort || selectedModel?.defaultEffort;
  const preferredEffort = selection.effort || inheritedEffort;
  const compatibleEffort = !preferredEffort || efforts.includes(preferredEffort);
  const defaultEffort = selectedModel && efforts.includes(selectedModel.defaultEffort) ? selectedModel.defaultEffort : undefined;
  const effort = selectedModel && !compatibleEffort ? defaultEffort : preferredEffort;
  const fast = selection.fast && selectedModel?.fast === true;
  return { chatModel, selectedModel, efforts, inheritedEffort, effort, fast,
    inheritedModel: chatModel ?? accountModel,
    compatibleInheritedEffort: inheritedEffort && efforts.includes(inheritedEffort) ? inheritedEffort : defaultEffort,
    modelFallback: !!selectedModel && !preferredModel,
    effortFallback: !!selectedModel && !compatibleEffort,
    fastFallback: !!selectedModel && selection.fast && !fast };
}

export function effortLabel(effort: string): string {
  return effort === "xhigh" ? "Extra High" : effort.charAt(0).toUpperCase() + effort.slice(1);
}

type QueueModifier = "Meta" | "Control";

export function queueModifierForPlatform(platform: string): QueueModifier {
  return /^(Mac|iPhone|iPad|iPod)/i.test(platform) ? "Meta" : "Control";
}

export function composerAction(e: { key: string; shiftKey: boolean; isComposing?: boolean; keyCode?: number; ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean }, modifier: QueueModifier): "immediate" | "queue" | null {
  if (e.key !== "Enter" || e.isComposing || e.keyCode === 229 || e.altKey || e.shiftKey) return null;
  if (modifier === "Meta" ? e.ctrlKey : e.metaKey) return null;
  return e.metaKey || e.ctrlKey ? "queue" : "immediate";
}

export function mergeTurns(existing: ChatTurn[],incoming: ChatTurn[],older = false): ChatTurn[] {
  const result = new Map<string,ChatTurn>();
  for (const turn of older ? incoming : existing) result.set(turn.id,turn);
  for (const turn of older ? existing : incoming) result.set(turn.id,turn);
  return [...result.values()];
}

export function chatTitle(chat?: ChatThread | null) { return chat?.name || chat?.preview?.split("\n")[0]?.slice(0,90) || "새 채팅"; }
