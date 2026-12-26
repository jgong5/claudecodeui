import fsp from 'node:fs/promises';
import path from 'node:path';

import type { IProviderSessions } from '@/shared/interfaces.js';
import type {
  AnyRecord,
  CompactionInfo,
  FetchHistoryOptions,
  FetchHistoryResult,
  NormalizedMessage,
  SessionCronSummary,
  SubagentActivity,
  SubagentInfo,
  TaskUsage,
  WorkflowAgentActivity,
  WorkflowAgentInfo,
  WorkflowAgentProgress,
  WorkflowInfo,
} from '@/shared/types.js';
import { parseFilesInputTag } from '@/shared/image-attachments.js';
import { prepareTranscriptMessages, truncateNestedOutput } from '@/shared/message-unification.js';
import {
  createNormalizedMessage,
  generateMessageId,
  isClaudeNonTurnMessageRow,
  isPlaceholderProviderModel,
  readFileLines,
  readJsonlRowsFromEnd,
  readObjectRecord,
  sliceTailPage,
  stripAnsiSequences,
  truncateSubagentActivity,
} from '@/shared/utils.js';
import { sessionsDb } from '@/modules/database/index.js';
import { getClaudeSDKSessionStartTime } from '@/modules/providers/list/claude/claude-runtime.provider.js';
import { listExternalClaudeCliSessions } from '@/modules/providers/services/claude-cli-liveness.service.js';
import {
  getReportedClaudeContextWindow,
  summarizeClaudeTokenUsage,
} from '@/modules/providers/services/provider-token-usage.service.js';

const PROVIDER = 'claude';

/** Tokens the way the CLI writes them: 725k rather than 724,871. */
const formatTokenCount = (tokens: number): string => {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1)}M`;
  }
  return tokens >= 1_000 ? `${Math.round(tokens / 1_000)}k` : `${tokens}`;
};

/** A duration the way the CLI writes one: `2m 22s`. */
const formatDuration = (milliseconds: number): string => {
  const seconds = Math.round(milliseconds / 1_000);
  return seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
};

/**
 * Upper bound on how much of a subagent's timeline is sent to the client. A
 * long-running agent can record hundreds of tool calls, and the transcript only
 * ever shows them behind a collapsed header, so shipping the whole history on
 * every load costs far more than it shows. The newest steps are the ones
 * kept: a running agent's timeline is polled for what it is doing now, and
 * the card says how many earlier ones were left out.
 */
const MAX_TRANSMITTED_SUBAGENT_ACTIVITIES = 200;

type ClaudeToolResult = {
  content: unknown;
  isError: boolean;
  subagent?: SubagentInfo;
  workflow?: WorkflowInfo;
  backgroundStatus?: NormalizedMessage['backgroundStatus'];
  toolUseResult?: unknown;
};

type ClaudeHistoryResult =
  | AnyRecord[]
  | {
    messages?: AnyRecord[];
    total?: number;
    hasMore?: boolean;
  };

type ClaudeHistoryMessagesResult =
  | AnyRecord[]
  | {
    messages: AnyRecord[];
    total: number;
    hasMore: boolean;
    offset?: number;
    limit?: number | null;
  };

type ClaudeSubagentTranscript = {
  activity: SubagentActivity[];
  model?: string;
  /** When the agent's first row was written: the moment it was spawned. */
  startedAt?: string;
};

/**
 * Flattens one subagent transcript into the shared activity timeline.
 *
 * Assistant prose and reasoning are kept alongside the tool calls so the
 * transcript can replay what the agent actually did rather than listing tool
 * names with no narrative.
 */
async function readClaudeSubagentTranscript(filePath: string): Promise<ClaudeSubagentTranscript> {
  const activity: SubagentActivity[] = [];
  const transcript: ClaudeSubagentTranscript = { activity };
  const toolsById = new Map<string, SubagentActivity>();

  try {
    for await (const line of readFileLines(filePath)) {
      if (!line.trim()) {
        continue;
      }

      try {
        const entry = JSON.parse(line) as AnyRecord;
        if (isClaudeNonTurnMessageRow(entry)) {
          continue;
        }
        const timestamp = typeof entry.timestamp === 'string' ? entry.timestamp : undefined;
        if (timestamp && !transcript.startedAt) {
          transcript.startedAt = timestamp;
        }

        if (entry.message?.role === 'assistant' && Array.isArray(entry.message?.content)) {
          if (typeof entry.message.model === 'string') {
            transcript.model = entry.message.model;
          }

          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type === 'tool_use') {
              const tool: SubagentActivity = {
                kind: 'tool',
                toolId: String(part.id ?? ''),
                toolName: String(part.name ?? 'Tool'),
                toolInput: part.input,
                timestamp,
              };
              activity.push(tool);
              if (tool.toolId) {
                toolsById.set(tool.toolId, tool);
              }
              continue;
            }
            if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
              activity.push({ kind: 'text', content: part.text, timestamp });
              continue;
            }
            if (part.type === 'thinking' && typeof part.thinking === 'string' && part.thinking.trim()) {
              activity.push({ kind: 'thinking', content: part.thinking, timestamp });
            }
          }
        }

        if (entry.message?.role === 'user' && Array.isArray(entry.message?.content)) {
          for (const part of entry.message.content as AnyRecord[]) {
            if (part.type !== 'tool_result') {
              continue;
            }

            const tool = toolsById.get(String(part.tool_use_id ?? ''));
            if (!tool) {
              continue;
            }

            tool.toolResult = {
              content: typeof part.content === 'string'
                ? part.content
                : Array.isArray(part.content)
                  ? part.content
                    .map((contentPart: AnyRecord) => contentPart?.text || '')
                    .join('\n')
                  : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
            };
          }
        }
      } catch {
        // Skip malformed lines that can happen during concurrent writes.
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.warn(`Error parsing agent file ${filePath}:`, message);
  }

  return transcript;
}

type ClaudeSubagentMeta = {
  agentType?: string;
  description?: string;
};

/** Reads the sidecar `.meta.json` Claude writes next to a subagent transcript. */
async function readClaudeSubagentMeta(metaPath: string): Promise<ClaudeSubagentMeta> {
  try {
    const parsed = JSON.parse(await fsp.readFile(metaPath, 'utf8')) as AnyRecord;
    return {
      agentType: typeof parsed.agentType === 'string' ? parsed.agentType : undefined,
      description: typeof parsed.description === 'string' ? parsed.description : undefined,
    };
  } catch {
    return {};
  }
}

/**
 * Resolves where a subagent's transcript lives.
 *
 * Current Claude versions write it to
 * `<projectDir>/<providerSessionId>/subagents/agent-<agentId>.jsonl`; older
 * ones dropped it next to the parent transcript. Both are checked, newest
 * layout first, because a project directory usually holds sessions from
 * several CLI versions.
 */
async function findClaudeSubagentTranscript(
  projectDirectory: string,
  providerSessionId: string,
  agentId: string,
): Promise<{ transcriptPath: string; metaPath: string } | null> {
  const candidates = [
    path.join(projectDirectory, providerSessionId, 'subagents', `agent-${agentId}.jsonl`),
    path.join(projectDirectory, `agent-${agentId}.jsonl`),
  ];

  for (const transcriptPath of candidates) {
    try {
      await fsp.access(transcriptPath);
      return { transcriptPath, metaPath: transcriptPath.replace(/\.jsonl$/, '.meta.json') };
    } catch {
      // Try the next layout.
    }
  }

  return null;
}

/** Reads one agent's timeline and description from its files beside the transcript that launched it; empty when it left none. */
async function readClaudeSubagent(
  agentId: string,
  transcripts: Array<{ transcriptPath: string; providerSessionId: string }>,
): Promise<{ subagentTools?: SubagentActivity[]; info: Partial<SubagentInfo> }> {
  for (const { transcriptPath, providerSessionId } of transcripts) {
    const located = await findClaudeSubagentTranscript(path.dirname(transcriptPath), providerSessionId, agentId);
    if (!located) {
      continue;
    }

    const [transcript, meta] = await Promise.all([
      readClaudeSubagentTranscript(located.transcriptPath),
      readClaudeSubagentMeta(located.metaPath),
    ]);
    return {
      subagentTools: transcript.activity.length > 0
        ? transcript.activity.slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES).map(truncateSubagentActivity)
        : undefined,
      info: {
        name: meta.agentType,
        type: meta.agentType,
        description: meta.description,
        model: transcript.model,
        activityCount: transcript.activity.length,
      },
    };
  }

  return { info: {} };
}

/**
 * Reads which agents a workflow run spawned and how far each got.
 *
 * The run appends one record per event to `<transcriptDir>/journal.jsonl`:
 * `started` names the agent (and the label and phase the script gave it, when
 * it gave any), `result` and `failed` settle it. The journal is what the
 * workflow itself resumes from, so it is the only record of an agent that is
 * still running — its transcript file is written, but nothing in it says the
 * agent is not done. A missing directory or journal means the run left no
 * record here (a fork copies only the parent's transcript), which reads as no
 * agents rather than an error.
 */
async function readWorkflowJournal(transcriptDir: string): Promise<WorkflowAgentInfo[]> {
  const agentsById = new Map<string, WorkflowAgentInfo>();

  let journal: string;
  try {
    journal = await fsp.readFile(path.join(transcriptDir, 'journal.jsonl'), 'utf8');
  } catch {
    return [];
  }

  for (const line of journal.split('\n')) {
    if (!line.trim()) {
      continue;
    }

    let entry: AnyRecord;
    try {
      entry = JSON.parse(line) as AnyRecord;
    } catch {
      // The workflow appends while this reads, so the last line can be partial.
      continue;
    }

    const agentId = typeof entry.agentId === 'string' ? entry.agentId : '';
    if (!agentId) {
      continue;
    }

    if (entry.type === 'started') {
      agentsById.set(agentId, {
        id: agentId,
        label: typeof entry.label === 'string' ? entry.label : undefined,
        phase: typeof entry.phase === 'string' ? entry.phase : undefined,
        status: 'running',
      });
      continue;
    }

    const agent = agentsById.get(agentId);
    if (!agent) {
      continue;
    }
    if (entry.type === 'result') {
      agent.status = 'completed';
    } else if (entry.type === 'failed') {
      agent.status = 'failed';
    }
  }

  return [...agentsById.values()];
}

/**
 * Which kind of background work a tool-result row launched, read off the
 * structured `toolUseResult` the CLI stores beside it.
 *
 * All four answer the same way — a launch acknowledgement now, a
 * `<task-notification>` later — but each is recognised by its own key: an
 * `Agent` by the `agentId` of the transcript it writes, a `Workflow` by the
 * `async_launched` status it shares with an agent launch (it has no agent of
 * its own), a backgrounded `Bash` by the `backgroundTaskId` the shell
 * reports, and a `Monitor` by the `taskId` and `timeoutMs` it acknowledges
 * with. A synchronous `Agent` also carries `agentId` and is included here
 * because its card is built the same way; only `isAsync` says it launched.
 */
type ClaudeBackgroundLaunch = 'agent' | 'workflow' | 'bash' | 'monitor';

function readBackgroundLaunch(toolUseResult: unknown): ClaudeBackgroundLaunch | null {
  const result = readObjectRecord(toolUseResult);
  if (!result) {
    return null;
  }
  if (result.agentId) {
    return 'agent';
  }
  if (result.status === 'async_launched') {
    return 'workflow';
  }
  if (typeof result.backgroundTaskId === 'string' && result.backgroundTaskId) {
    return 'bash';
  }
  if (typeof result.taskId === 'string' && result.taskId && typeof result.timeoutMs === 'number') {
    return 'monitor';
  }
  return null;
}

type ClaudeTaskNotification = {
  /**
   * `uuid`s of every transcript row that notified for this call, so all of
   * them can be dropped once the latest one is folded. A task that resumes or
   * is first reported as stopped and later as completed notifies more than
   * once, and every earlier row is superseded bookkeeping. Queue-operation
   * records carry no `uuid` and never render on their own, so they add
   * nothing here.
   */
  sourceUuids: string[];
  toolUseId: string;
  status: string;
  summary: string;
  result: string;
};

function readTaggedValue(content: string, tagName: string): string {
  const match = new RegExp(`<${tagName}>([\\s\\S]*?)<\\/${tagName}>`).exec(content);
  return match ? match[1].trim() : '';
}

/**
 * Reads every `<task-notification>` payload one transcript row carries.
 *
 * Claude writes the same completion report in two shapes, and which one you get
 * depends only on when the agent happened to finish:
 *
 * - as an ordinary user-role turn, when the queued notification is delivered
 *   between turns (the harness also logs a contentless `dequeue` for it);
 * - as a top-level `queue-operation` record whose `content` holds the payload,
 *   when the harness consumes it inline while the parent turn is still running
 *   (`remove`), or when the session ends before it is ever delivered
 *   (`enqueue`).
 *
 * The operation names the queue's bookkeeping, not whether the agent finished,
 * so every queue-operation payload counts. Reading only the user-role shape
 * loses the majority of them: across the 919 transcripts this was measured on,
 * 31 of 56 background agent launches report *only* through a queue-operation
 * record, and their result and status were invisible to every consumer.
 */
function readTaskNotificationTexts(message: AnyRecord): string[] {
  if (message.type === 'queue-operation') {
    return typeof message.content === 'string' ? [message.content] : [];
  }

  if (message.message?.role !== 'user') {
    return [];
  }

  const content = message.message.content;
  if (typeof content === 'string') {
    return [content];
  }

  return Array.isArray(content)
    ? content.filter((part: AnyRecord) => part?.type === 'text').map((part: AnyRecord) => String(part.text ?? ''))
    : [];
}

/**
 * Collects every `<task-notification>` keyed by the tool call that spawned the
 * agent it reports on.
 *
 * Only notifications that name a tool-use id are collected: without one there
 * is no card to fold them into, and they must keep rendering on their own.
 */
function collectTaskNotifications(messages: AnyRecord[]): Map<string, ClaudeTaskNotification> {
  const notifications = new Map<string, ClaudeTaskNotification>();

  for (const message of messages) {
    for (const text of readTaskNotificationTexts(message)) {
      if (!text.trimStart().startsWith('<task-notification>')) {
        continue;
      }

      const toolUseId = readTaggedValue(text, 'tool-use-id');
      if (!toolUseId) {
        continue;
      }

      // A resumed agent notifies more than once; the last word wins, and the
      // rows that carried the earlier words go with it.
      const sourceUuids = notifications.get(toolUseId)?.sourceUuids ?? [];
      if (typeof message.uuid === 'string' && message.uuid) {
        sourceUuids.push(message.uuid);
      }
      notifications.set(toolUseId, {
        sourceUuids,
        toolUseId,
        status: readTaggedValue(text, 'status') || 'completed',
        summary: readTaggedValue(text, 'summary'),
        result: readTaggedValue(text, 'result'),
      });
    }
  }

  return notifications;
}

/** Reads the `tool_use_id` off the tool-result row that launched background work. */
function readLaunchToolUseId(message: AnyRecord): string | null {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return null;
  }

  for (const part of content) {
    if (part?.type === 'tool_result' && typeof part.tool_use_id === 'string') {
      return part.tool_use_id;
    }
  }

  return null;
}

/** Swaps a launch acknowledgement for the work's actual answer, on this row alone: its content may be shared with a copy. */
function replaceLaunchToolResultContent(message: AnyRecord, replacement: string): void {
  const content = message.message?.content;
  if (!Array.isArray(content)) {
    return;
  }

  message.message = {
    ...message.message,
    content: content.map((part) => (part?.type === 'tool_result' ? { ...part, content: replacement } : part)),
  };
}

/** True for a row the history of this provider session is built from. */
function isTranscriptRowOf(row: AnyRecord | null, providerSessionId: string): boolean {
  return row?.sessionId === providerSessionId && !isClaudeNonTurnMessageRow(row);
}

/**
 * Reads a Claude transcript's rows as a graph keyed by `uuid`.
 *
 * The file is append-only and every row names its predecessor in `parentUuid`,
 * so a conversation is a path through it rather than the whole file. Editing a
 * sent message makes a second path appear alongside the first.
 */
async function readTranscriptRows(
  jsonlPath: string,
  providerSessionId: string,
  // The parent chain runs through non-turn rows too: a walk along it reads them
  // all, or it stops short at the first one.
  { keepNonTurnRows = false }: { keepNonTurnRows?: boolean } = {},
): Promise<AnyRecord[]> {
  const rows: AnyRecord[] = [];
  for await (const line of readFileLines(jsonlPath)) {
    if (!line.trim()) {
      continue;
    }
    try {
      const entry = JSON.parse(line) as AnyRecord;
      if (keepNonTurnRows ? entry.sessionId === providerSessionId : isTranscriptRowOf(entry, providerSessionId)) {
        rows.push(entry);
      }
    } catch {
      // A row can be half-written while the CLI is streaming into the file.
    }
  }

  return rows;
}

/** True for a row the user typed, as opposed to a tool result or an injected note. */
function isUserPromptRow(row: AnyRecord): boolean {
  if (row.type !== 'user' || row.isMeta === true || row.isCompactSummary === true) {
    return false;
  }

  const content = row.message?.content;
  if (Array.isArray(content)) {
    return content.some((part: AnyRecord) => part?.type === 'text' || part?.type === 'image');
  }

  return typeof content === 'string' && content.length > 0;
}

/**
 * Returns the uuids on the chain the next `claude --resume` replays, from the
 * leaf it continues from back to the root.
 *
 * Mirrors the transcript loader of the Claude CLI, which the Agent SDK's
 * `resume` spawns as well. Every CLI process stamps a `last-prompt` row naming
 * the leaf it was on when it exits, so with two writers on one session it is
 * that stamp — not the newest row — that decides which branch is replayed. The
 * newest conversation row only takes over when it descends from the stamped
 * leaf (the stamping process kept going), or when the file carries no stamp.
 * A compact boundary clears the stamp, and `progress` rows are skipped over
 * when linking a row to its parent, as the CLI does.
 */
function resolveResumePath(rows: AnyRecord[]): Set<string> {
  const conversation = new Map<string, AnyRecord>();
  const progressParents = new Map<string, string | null>();
  const parentOf = (row: AnyRecord): string | undefined => {
    const parentUuid = typeof row.parentUuid === 'string' ? row.parentUuid : undefined;
    if (parentUuid && progressParents.has(parentUuid)) {
      return progressParents.get(parentUuid) ?? undefined;
    }
    return parentUuid;
  };

  let newestRow: string | undefined;
  let stampedLeaf: string | undefined;
  let stampIsExplicit = false;

  for (const row of rows) {
    if (row.type === 'progress' && typeof row.uuid === 'string') {
      progressParents.set(row.uuid, parentOf(row) ?? null);
      continue;
    }
    if (typeof row.uuid === 'string'
      && (row.type === 'user' || row.type === 'assistant' || row.type === 'attachment' || row.type === 'system')) {
      conversation.set(row.uuid, row);
      if (row.isSidechain !== true) {
        newestRow = row.uuid;
        stampIsExplicit = false;
      }
      if (row.type === 'system' && row.subtype === 'compact_boundary') {
        stampedLeaf = undefined;
        stampIsExplicit = false;
      }
    } else if (row.type === 'last-prompt' && typeof row.leafUuid === 'string' && row.leafUuid) {
      stampIsExplicit = row.explicit === true || (stampIsExplicit && row.leafUuid === stampedLeaf);
      stampedLeaf = row.leafUuid;
    }
  }

  const chainFrom = (leaf: string | undefined): string[] => {
    const chain: string[] = [];
    const seen = new Set<string>();
    let cursor = leaf;
    while (cursor && conversation.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor);
      chain.push(cursor);
      cursor = parentOf(conversation.get(cursor) as AnyRecord);
    }
    return chain;
  };

  let leaf = stampedLeaf && conversation.has(stampedLeaf) ? stampedLeaf : undefined;
  if (leaf && !stampIsExplicit && newestRow && newestRow !== leaf && chainFrom(newestRow).includes(leaf)) {
    leaf = newestRow;
  }

  return new Set(chainFrom(leaf ?? newestRow));
}

/**
 * Maps each row's uuid to the file position of the newest row in its subtree.
 *
 * The transcript is append-only and a child is always written after its
 * parent, so one backward pass hands every row's position to its parent and
 * each uuid ends up holding the position of the last line its branch grew.
 * Rows after a compact boundary do not link back across it, so this only
 * orders branches within one compaction segment.
 */
function indexNewestRowPerBranch(rows: AnyRecord[]): Map<string, number> {
  const newestByUuid = new Map<string, number>();

  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (typeof row.uuid !== 'string') {
      continue;
    }
    const newest = newestByUuid.get(row.uuid) ?? index;
    newestByUuid.set(row.uuid, newest);
    if (typeof row.parentUuid === 'string' && (newestByUuid.get(row.parentUuid) ?? -1) < newest) {
      newestByUuid.set(row.parentUuid, newest);
    }
  }

  return newestByUuid;
}

function indexRowsByUuid(rows: AnyRecord[]): Map<string, AnyRecord> {
  const byUuid = new Map<string, AnyRecord>();
  for (const row of rows) {
    if (typeof row.uuid === 'string') {
      byUuid.set(row.uuid, row);
    }
  }
  return byUuid;
}

/**
 * Drops the rows belonging to prompts the next resume will not replay.
 *
 * When a message is edited, Claude resumes the conversation partway and appends
 * the replacement, so two prompts end up answering one turn and the file holds
 * both the abandoned attempt and the live one. A flat read would show them
 * stacked, which reads as the app having sent the message twice. The same shape
 * appears without an edit when a session is driven from Chat and from the
 * native `claude` CLI at once: both writers branch off the row each of them saw
 * last.
 *
 * Which sibling survives is decided by the branch the runtime will actually
 * resume: the sibling on the chain `resolveResumePath` returns. Going by the
 * newest prompt, or by the newest row, would show a branch the model was never
 * sent whenever the two writers exit in a different order than they wrote. A
 * fork that is not on that chain at all (one made before a compaction) keeps
 * the branch that was appended to last.
 *
 * Prompts are grouped by the turn they answer, not by their direct parent: a
 * turn ends assistant, `attachment`, `system`, and the next prompt parents on
 * the last of these, while an edit resumes at the assistant row and parents
 * there. The walk stops at a non-meta user row so that a `/command` and its
 * `<local-command-stdout>` do not read as a fork.
 *
 * Only sibling *prompts* are treated as a fork. Branch points made by parallel
 * tool calls are extremely common — one assistant turn writes several chained
 * rows and each tool result parents onto its own — and pruning those would
 * delete tool output from every transcript in the app.
 */
function dropSupersededPromptBranches(rows: AnyRecord[]): AnyRecord[] {
  const byUuid = indexRowsByUuid(rows);
  const turnAnchorOf = (prompt: AnyRecord): string => {
    let anchor: string = prompt.parentUuid;
    const seen = new Set<string>();
    while (!seen.has(anchor)) {
      seen.add(anchor);
      const parent = byUuid.get(anchor);
      if (!parent || typeof parent.parentUuid !== 'string' || parent.type === 'assistant'
        || (parent.type === 'user' && parent.isMeta !== true)) {
        break;
      }
      anchor = parent.parentUuid;
    }
    return anchor;
  };

  const promptSiblings = new Map<string, AnyRecord[]>();
  for (const row of rows) {
    if (typeof row.parentUuid !== 'string' || !isUserPromptRow(row)) {
      continue;
    }
    const anchor = turnAnchorOf(row);
    const siblings = promptSiblings.get(anchor);
    if (siblings) {
      siblings.push(row);
    } else {
      promptSiblings.set(anchor, [row]);
    }
  }

  const forks = [...promptSiblings.values()].filter((siblings) => siblings.length > 1);
  if (forks.length === 0) {
    return rows;
  }

  const resumePath = resolveResumePath(rows);
  let newestByUuid: Map<string, number> | undefined;
  const newestRowOf = (row: AnyRecord): number => {
    newestByUuid ??= indexNewestRowPerBranch(rows);
    return typeof row.uuid === 'string' ? newestByUuid.get(row.uuid) ?? -1 : -1;
  };

  const supersededRoots = new Set<string>();
  for (const siblings of forks) {
    let live = siblings.find((row) => typeof row.uuid === 'string' && resumePath.has(row.uuid));
    if (!live) {
      live = siblings[0];
      for (const row of siblings) {
        if (newestRowOf(row) > newestRowOf(live)) {
          live = row;
        }
      }
    }
    for (const row of siblings) {
      if (row !== live && typeof row.uuid === 'string') {
        supersededRoots.add(row.uuid);
      }
    }
  }

  if (supersededRoots.size === 0) {
    return rows;
  }

  const abandoned = new Set(supersededRoots);
  // Rows are appended in order, so one forward pass propagates each superseded
  // root to its whole subtree.
  for (const row of rows) {
    if (typeof row.parentUuid === 'string' && abandoned.has(row.parentUuid) && typeof row.uuid === 'string') {
      abandoned.add(row.uuid);
    }
  }

  return rows.filter((row) => typeof row.uuid !== 'string' || !abandoned.has(row.uuid));
}

/** When the CLI run behind a session started (epoch ms), or null when none is up. */
type LiveRunStartTimeProbe = (sessionId: string) => number | null;

/**
 * Turns transcript rows into the ones the history is made of, oldest first:
 * abandoned branches dropped, and each background launch given the outcome its
 * later notification reports.
 */
async function foldTranscriptRows(
  rows: AnyRecord[],
  sessionId: string,
  providerSessionId: string,
  getLiveRunStartTime: LiveRunStartTimeProbe,
): Promise<AnyRecord[]> {
  const messages = dropSupersededPromptBranches(rows);

  // Read each workflow run's journal once, keyed by the directory the launch
  // row names. The journal is the only thing that says which of a run's
  // agents are still going — see `readWorkflowJournal`.
  const workflowAgentsByDir = new Map<string, WorkflowAgentInfo[]>();
  for (const message of messages) {
    const transcriptDir = message.toolUseResult?.transcriptDir;
    if (
      readBackgroundLaunch(message.toolUseResult) === 'workflow'
      && typeof transcriptDir === 'string'
      && transcriptDir
      && !workflowAgentsByDir.has(transcriptDir)
    ) {
      workflowAgentsByDir.set(transcriptDir, await readWorkflowJournal(transcriptDir));
    }
  }

  // A background launch's tool result is internal bookkeeping ("Async agent
  // launched successfully…", "Workflow launched in background. Task ID: …",
  // "Command running in background with ID: …"); its real answer arrives
  // later as a separate `<task-notification>` turn. Folding the notification
  // back onto the tool call that started the work keeps one card per launch
  // instead of a card, an unrelated status line, and a stray markdown reply.
  // Reading only rows with an `agentId` left a workflow's card on its launch
  // acknowledgement forever, with its report rendering as a raw user bubble
  // further down or, for a queue-operation record, nowhere at all.
  const notificationsByToolUseId = collectTaskNotifications(messages);
  const foldedNotificationUuids = new Set<string>();

  // A background agent runs inside the CLI process that launched it, so once
  // that process is gone an agent that has not reported back never will. A
  // later run of the same session is a new process, so a launch row older
  // than the live run belongs to a process that has already exited. The
  // runtime keys its process map by the app session id when the chat gateway
  // starts a run and by the provider-native id when the agent API does, so
  // both are asked. Short of a process of its own, the session may be held
  // by a Claude process this server did not spawn, which reports the same way.
  const liveRunStartedAt = getLiveRunStartTime(sessionId)
    ?? getLiveRunStartTime(providerSessionId)
    ?? (await listExternalClaudeCliSessions()).find((live) => live.sessionId === sessionId)?.startedAt
    ?? null;
  const launchedByLiveRun = (message: AnyRecord): boolean =>
    liveRunStartedAt !== null && Date.parse(String(message.timestamp ?? '')) >= liveRunStartedAt;

  for (const message of messages) {
    const launch = readBackgroundLaunch(message.toolUseResult);
    if (!launch) {
      continue;
    }

    const toolUseId = readLaunchToolUseId(message);
    const notification = toolUseId ? notificationsByToolUseId.get(toolUseId) : undefined;
    // A workflow and a backgrounded shell command have no foreground form;
    // only an agent can hand its answer back inline.
    const isAsyncLaunch = launch !== 'agent' || message.toolUseResult?.isAsync === true;

    // An async launch row never tells you it finished — only the later
    // notification does, so a missing notification means the outcome is
    // still unknown.
    //
    // The agent's own transcript cannot stand in for that. A background agent
    // routinely ends its turn cleanly while its work is still outstanding: it
    // replies "I've started that, waiting for it to finish" and stops, or it
    // has live background children of its own, which is precisely when the
    // harness holds the notification back. Treating a cleanly-ended timeline
    // as proof of completion therefore marked every background agent
    // `completed` the moment it launched, collapsing its card and dropping
    // its spinner while it was still working.
    //
    // "Unknown" only means "still outstanding" while the process the agent
    // runs in is alive. Once it is gone — the run was stopped or crashed, or
    // this transcript is a fork, which copies the parent's conversation rows
    // but not its agent files or queue-operation records — nothing can still
    // report, and reading that as `running` pinned a spinner on the card
    // forever.
    //
    // A synchronous agent hands its answer back inline on its own tool
    // result, so its status never depends on a notification or the process.
    const unreportedStatus = isAsyncLaunch
      ? launchedByLiveRun(message) ? 'running' : 'stopped'
      : 'completed';
    // Work stopped before it finished is not work that failed. The CLI
    // writes such a notification as `killed` — the user stopped it, or the
    // CLI exited under it — and reads that back as `stopped`, as the live
    // `task_updated` patch does.
    const backgroundStatus: WorkflowInfo['status'] = notification
      ? notification.status === 'completed' ? 'completed'
        : notification.status === 'stopped' || notification.status === 'killed' ? 'stopped' : 'failed'
      : unreportedStatus;

    if (launch === 'agent') {
      // The agent's own transcript names its type, model and timeline
      // (`attachSubagentActivity` adds those), but it is not what says
      // whether the agent finished, and it can be missing — a fork copies
      // only the parent's `.jsonl`. The card reads its status off
      // `subagent`, so the launch row publishes one with or without it;
      // otherwise a notification saying "completed" left the card `running`.
      message.subagent = {
        id: String(message.toolUseResult.agentId),
        description: typeof message.toolUseResult?.description === 'string' ? message.toolUseResult.description : undefined,
        model: typeof message.toolUseResult?.resolvedModel === 'string' ? message.toolUseResult.resolvedModel : undefined,
        status: backgroundStatus,
      };
    } else if (launch === 'workflow') {
      // The journal marks an agent `started` and later `result`/`failed`.
      // Once the run itself has settled, a `started` with no second record
      // is not still going: the run was stopped under it, or a resume re-ran
      // the step under a new id. Drawing those as running put a pulsing dot
      // on a finished card.
      const agents = (workflowAgentsByDir.get(String(message.toolUseResult.transcriptDir ?? '')) ?? [])
        .map((agent) => (backgroundStatus !== 'running' && agent.status === 'running' ? { ...agent, status: 'stopped' as const } : agent));
      const countWith = (agentStatus: WorkflowAgentInfo['status']) =>
        agents.filter((agent) => agent.status === agentStatus).length;

      message.workflow = {
        runId: String(message.toolUseResult.runId ?? ''),
        name: String(message.toolUseResult.workflowName ?? ''),
        description: typeof message.toolUseResult.summary === 'string' ? message.toolUseResult.summary : undefined,
        status: backgroundStatus,
        agents,
        agentCounts: {
          total: agents.length,
          completed: countWith('completed'),
          failed: countWith('failed'),
          running: countWith('running'),
          stopped: countWith('stopped'),
        },
        scriptPath: typeof message.toolUseResult.scriptPath === 'string' ? message.toolUseResult.scriptPath : undefined,
      };
    } else {
      // A backgrounded command or monitor has no card of its own to carry a
      // status, so it rides on the row as `backgroundStatus`.
      message.backgroundStatus = backgroundStatus;
    }

    if (notification) {
      replaceLaunchToolResultContent(message, notification.result || notification.summary);
      for (const sourceUuid of notification.sourceUuids) {
        foldedNotificationUuids.add(sourceUuid);
      }
    } else if (launch === 'workflow' || (launch === 'agent' && isAsyncLaunch)) {
      // Without a notification there is no answer to show, and an agent's
      // or workflow's launch acknowledgement is internal bookkeeping the
      // user must never read. A backgrounded command's or monitor's
      // acknowledgement is different: it names the output file or the
      // monitor's timeout, the only handle on the work until it reports, so
      // it stays.
      replaceLaunchToolResultContent(message, '');
    }
  }

  return messages
    .filter((message) => !foldedNotificationUuids.has(String(message.uuid ?? '')))
    .sort(
    (a, b) => new Date(a.timestamp || 0).getTime() - new Date(b.timestamp || 0).getTime(),
  );
}

/** Rows read off the end of a transcript at first, and at most before the whole file is read instead. */
const FIRST_TAIL_ROWS = 3_000;
const MAX_TAIL_ROWS = 48_000;
/** About how many rows a transcript holds per message, so that a deep page starts with enough of them. */
const TAIL_ROWS_PER_MESSAGE = 5;
/** Messages a tail must hold beyond the page, so that a row stamped slightly out of order cannot shift it. */
const TAIL_MARGIN_MESSAGES = 50;
const TAIL_EDGE_ROWS = 100;

/**
 * Decides whether a page built from the end of a transcript is the page the
 * whole transcript gives, by looking for what could reach back past the part
 * read. `rows` are that part in file order, and `shown` is the transcript from
 * the page's first message on, since a newer row that should not be there
 * shifts the page as well.
 */
function isTailPageSettled(rows: AnyRecord[], shown: NormalizedMessage[]): boolean {
  // The history is ordered by time, and the file nearly is. Where the part read
  // begins later than the page does, the part not read may hold newer rows.
  // shortcut: a block of newer rows wholly before the part read goes unnoticed;
  // no real transcript ended that way, sample the file's start if one does.
  const edgeTime = Math.max(...rows.slice(0, TAIL_EDGE_ROWS).map((row) => Date.parse(row.timestamp) || 0));
  if (edgeTime > Date.parse(shown[0].timestamp)) {
    return false;
  }

  // An edit hides the version it replaced. While every row read hangs off one
  // row before them, both versions are here or neither matters; a second such
  // row can be a branch whose other side was not read.
  const byUuid = indexRowsByUuid(rows);
  const missingParents = new Set(rows
    .filter((row) => typeof row.uuid === 'string' && typeof row.parentUuid === 'string' && !byUuid.has(row.parentUuid))
    .map((row) => row.parentUuid));
  if (missingParents.size > 1) {
    return false;
  }

  // The live side is the one with the leaf the CLI last stamped, which can be
  // an old one: then everything after it was abandoned. A compaction clears the
  // stamp. Without either here, or with a leaf further back, it is not known.
  const leafMark = [...rows].reverse().find((row) => (
    (row.type === 'last-prompt' && row.leafUuid) || row.subtype === 'compact_boundary'
  ));
  if (!leafMark || (leafMark.type === 'last-prompt' && !byUuid.has(leafMark.leafUuid))) {
    return false;
  }

  // A report folds into the call that launched the work, and stands on its own
  // when that call launched none. Either is settled once the call's result was
  // read; until then the call may be one further back.
  const answeredCalls = new Set<unknown>(rows.flatMap((row) => (
    row.message?.role === 'user' && Array.isArray(row.message.content)
      ? row.message.content.map((part: AnyRecord) => part?.tool_use_id)
      : []
  )));
  const reportsOnUnreadCall = (content: string): boolean => {
    const toolUseId = content.trimStart().startsWith('<task-notification>') && readTaggedValue(content, 'tool-use-id');
    return Boolean(toolUseId) && !answeredCalls.has(toolUseId);
  };

  return !shown.some((message) => (
    (message.role === 'user' && typeof message.content === 'string' && reportsOnUnreadCall(message.content))
    // shortcut: a checklist adds up every task call before it, so a page with
    // one needs the whole file; keep running lists if large sessions use them.
    || (message.kind === 'tool_use' && message.toolName === 'TodoWrite')
  ));
}

async function getSessionMessages(
  sessionId: string,
  providerSessionId: string,
  limit: number | null,
  offset: number,
  getLiveRunStartTime: LiveRunStartTimeProbe,
  transcriptPath?: string,
): Promise<ClaudeHistoryMessagesResult> {
  try {
    // The DB row is keyed by the app-facing session id, while the JSONL rows
    // on disk carry the provider-native id — both ids are needed here. An
    // explicit path is an earlier part of the conversation (its context was
    // cleared since), which the row no longer points at.
    const jsonLPath = transcriptPath ?? sessionsDb.getSessionById(sessionId)?.jsonl_path;

    if (!jsonLPath) {
      return { messages: [], total: 0, hasMore: false };
    }

    const sortedMessages = await foldTranscriptRows(
      await readTranscriptRows(jsonLPath, providerSessionId),
      sessionId,
      providerSessionId,
      getLiveRunStartTime,
    );
    const total = sortedMessages.length;

    if (limit === null) {
      return sortedMessages;
    }

    const startIndex = Math.max(0, total - offset - limit);
    const endIndex = total - offset;
    const paginatedMessages = sortedMessages.slice(startIndex, endIndex);
    const hasMore = startIndex > 0;

    return {
      messages: paginatedMessages,
      total,
      hasMore,
      offset,
      limit,
    };
  } catch (error) {
    console.error(`Error reading messages for session ${sessionId}:`, error);
    return limit === null ? [] : { messages: [], total: 0, hasMore: false };
  }
}

/**
 * Claude writes a mix of truly internal transcript rows and "UI-hidden" local
 * command artifacts into the same JSONL stream.
 *
 * Important distinction:
 * - system reminders / caveats / interruption banners should stay hidden
 * - local command payloads (`<command-name>...`) and stdout wrappers
 *   (`<local-command-stdout>...`) should be remapped into normal chat messages
 *   instead of being discarded as internal content
 *
 * Skill bodies belong in the first group. When a skill is invoked, Claude
 * injects the entire SKILL.md as a synthetic user turn. Persisted transcripts
 * tag it `isMeta: true`, but the live SDK stream does not, so without a
 * content-level check the same payload renders as a huge user bubble during the
 * run and then vanishes on reload. The skill is already represented by the
 * `Skill` tool call, so it is never user-visible content.
 */
const INTERNAL_CONTENT_PREFIXES = [
  '<system-reminder>',
  'Caveat:',
  '[Request interrupted',
  'Base directory for this skill:',
] as const;

/**
 * Claude Code 2.1.282+ writes pasted text into the transcript already wrapped as
 * `<pasted_content id="ID">\nBODY\n</pasted_content id="ID">`. The closing tag
 * carries the id too, so a generic closing-tag stripper misses it.
 */
const PASTED_CONTENT =
  /<pasted_content id="([^"]*)">\n?([\s\S]*?)\n?<\/pasted_content(?: id="\1")?>/g;

/**
 * Replaces each well-formed `<pasted_content>` wrapper with its body so a user
 * message shows the text that was pasted. Unclosed or mismatched-id wrappers are
 * left untouched, and a message with no wrapper is returned unchanged.
 */
function unwrapPastedContent(text: string): string {
  let unwrapped = false;
  const result = text.replace(PASTED_CONTENT, (_match, _id: string, body: string) => {
    unwrapped = true;
    return body;
  });

  if (!unwrapped) return text;
  return result.replace(/^[\r\n]+|[\r\n]+$/g, '');
}

function isInternalContent(content: string): boolean {
  return INTERNAL_CONTENT_PREFIXES.some((prefix) => content.startsWith(prefix));
}

/** The CLI's fixed opening of a compaction summary, with the notice it can put on the lines above. */
const COMPACT_SUMMARY_OPENING =
  /^(?:<artifact-content-authored-by-others\/>\n.*\n)?This session is being continued from a previous conversation/;

/**
 * Returns the summary a compaction leaves behind, or null for any other row.
 *
 * The transcript flags it. The live stream only says `isSynthetic`, which other
 * injected rows share, so there the opening has to tell it apart. Its content is
 * a string after `/compact` and a list of text blocks after an automatic one.
 */
function readCompactSummary(raw: AnyRecord): string | null {
  if (raw.isCompactSummary !== true && raw.isSynthetic !== true) {
    return null;
  }

  const content = raw.message?.content;
  const text = Array.isArray(content)
    ? content.map((part: AnyRecord) => (part?.type === 'text' ? part.text : '')).filter(Boolean).join('\n')
    : content;
  if (typeof text !== 'string' || !text.trim()) {
    return null;
  }

  return raw.isCompactSummary === true || COMPACT_SUMMARY_OPENING.test(text) ? text : null;
}

/**
 * Claude wraps local slash-command metadata in lightweight XML-like tags inside
 * a plain string payload. We intentionally parse only the small tag surface we
 * care about instead of introducing a generic XML parser for untrusted history.
 */
function extractTaggedContent(content: string, tagName: string): string | null {
  const escapedTagName = tagName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = new RegExp(`<${escapedTagName}>([\\s\\S]*?)<\\/${escapedTagName}>`).exec(content);
  return match ? match[1] : null;
}

type ClaudeLocalCommandPayload = {
  commandName: string;
  commandMessage: string;
  commandArgs: string;
};

/**
 * Converts Claude's hidden local command wrapper into structured metadata.
 *
 * The three tags often coexist in one string payload. Returning `null` lets the
 * normal text path continue untouched for unrelated messages.
 */
function parseLocalCommandPayload(content: string): ClaudeLocalCommandPayload | null {
  const commandName = extractTaggedContent(content, 'command-name');
  const commandMessage = extractTaggedContent(content, 'command-message');
  const commandArgs = extractTaggedContent(content, 'command-args');

  if (commandName === null && commandMessage === null && commandArgs === null) {
    return null;
  }

  return {
    commandName: commandName ?? '',
    commandMessage: commandMessage ?? '',
    commandArgs: commandArgs ?? '',
  };
}

/**
 * Produces the short user-visible command string that should appear in chat.
 *
 * We prefer the slash-prefixed command name because that most closely matches
 * what the user actually typed, and only fall back to the message body when the
 * command name is unavailable in older transcript variants.
 */
function buildLocalCommandDisplayText(payload: ClaudeLocalCommandPayload): string {
  const commandName = payload.commandName.trim();
  const commandMessage = payload.commandMessage.trim();
  const commandArgs = payload.commandArgs.trim();
  const baseCommand = commandName || commandMessage;

  if (!baseCommand) {
    return '';
  }

  return commandArgs ? `${baseCommand} ${commandArgs}` : baseCommand;
}

/** The `task_status` fields of a normalized message, minus the envelope. */
type ClaudeTaskStatusEvent = Pick<
  NormalizedMessage,
  'event' | 'taskId' | 'toolUseId' | 'taskType' | 'workflowName' | 'description' | 'status' | 'summary' | 'usage' | 'outputFile' | 'agents'
>;

const readOptionalString = (value: unknown): string | undefined =>
  typeof value === 'string' && value ? value : undefined;

/**
 * The model an assistant row reports, or undefined when there is nothing
 * honest to report.
 *
 * Rows Claude Code fabricated locally — a usage-limit notice, an API-error
 * placeholder — are stamped `<synthetic>`; labelling one with a model would
 * claim a request that never ran, so those are dropped here rather than
 * guessed at further down.
 */
const readAssistantModel = (value: unknown): string | undefined => {
  const model = readOptionalString(value)?.trim();
  return model && !isPlaceholderProviderModel(model) ? model : undefined;
};

/** The CLI's `{total_tokens, tool_uses, duration_ms}` in the app's spelling. */
function readTaskUsage(value: unknown): TaskUsage | undefined {
  const usage = readObjectRecord(value);
  if (!usage) {
    return undefined;
  }
  return {
    totalTokens: Number(usage.total_tokens) || 0,
    toolUses: Number(usage.tool_uses) || 0,
    durationMs: Number(usage.duration_ms) || 0,
  };
}

const readOptionalNumber = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) ? value : undefined;

/**
 * The SDK's word on one workflow agent, in the app's spelling.
 *
 * The SDK reports `start` for an agent the script has queued as well as one
 * that is running; only an `agentId` — the transcript the agent writes — tells
 * the two apart. `progress` is a running agent that has reported, `done` one
 * that finished, and anything else (`error`, `failed`) one that did not.
 */
function readWorkflowAgentState(state: unknown, agentId: string | undefined): WorkflowAgentProgress['state'] {
  switch (state) {
    case 'start':
      return agentId ? 'running' : 'queued';
    case 'progress':
      return 'running';
    case 'done':
      return 'done';
    default:
      return 'failed';
  }
}

/**
 * The per-agent progress a workflow's `task_progress` carries in its
 * undocumented `workflow_progress`, or undefined when the event has none (an
 * agent's or shell command's progress, or a workflow that has not spawned).
 */
function readWorkflowAgentsProgress(value: unknown): WorkflowAgentProgress[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }

  const agents: WorkflowAgentProgress[] = [];
  for (const raw of value) {
    const entry = readObjectRecord(raw);
    const index = readOptionalNumber(entry?.index);
    if (!entry || entry.type !== 'workflow_agent' || index === undefined) {
      continue;
    }
    const agentId = readOptionalString(entry.agentId);
    agents.push({
      index,
      label: readOptionalString(entry.label),
      phase: readOptionalString(entry.phaseTitle),
      agentId,
      model: readOptionalString(entry.model),
      state: readWorkflowAgentState(entry.state, agentId),
      startedAt: readOptionalNumber(entry.startedAt),
      lastToolName: readOptionalString(entry.lastToolName),
      lastToolSummary: readOptionalString(entry.lastToolSummary),
      promptPreview: readOptionalString(entry.promptPreview),
      tokens: readOptionalNumber(entry.tokens),
      toolCalls: readOptionalNumber(entry.toolCalls),
      durationMs: readOptionalNumber(entry.durationMs),
      resultPreview: readOptionalString(entry.resultPreview),
    });
  }
  return agents;
}

/**
 * Maps one of the SDK's four background-task `system` events onto the
 * `task_status` fields, or returns null for any other `system` subtype.
 *
 * `task_started` and `task_progress` name the tool call that launched the
 * task; `task_updated` carries only the task id and a patch of what changed,
 * so the client has to remember the id from the start event. The patch's
 * `killed` is spelled `stopped` here, the word the task notification and the
 * history reader already use for a task that ended without an outcome.
 */
function readTaskStatusEvent(raw: AnyRecord): ClaudeTaskStatusEvent | null {
  const taskId = readOptionalString(raw.task_id);
  if (!taskId) {
    return null;
  }

  const shared = {
    taskId,
    toolUseId: readOptionalString(raw.tool_use_id),
  };

  switch (raw.subtype) {
    case 'task_started':
      return {
        ...shared,
        event: 'started',
        taskType: readOptionalString(raw.task_type),
        workflowName: readOptionalString(raw.workflow_name),
        description: readOptionalString(raw.description),
      };
    case 'task_progress':
      // A workflow's progress reports on each agent it spawned. Its
      // task-level `last_tool_name` is the current agent's label rather than
      // a tool — and nothing draws a task's, so it is not forwarded; the
      // client reads the current agent from `agents`.
      return {
        ...shared,
        event: 'progress',
        description: readOptionalString(raw.description),
        summary: readOptionalString(raw.summary),
        usage: readTaskUsage(raw.usage),
        agents: readWorkflowAgentsProgress(raw.workflow_progress),
      };
    case 'task_updated': {
      const patched = readOptionalString(readObjectRecord(raw.patch)?.status);
      return {
        ...shared,
        event: 'updated',
        status: patched === 'killed' ? 'stopped' : patched,
      };
    }
    case 'task_notification':
      return {
        ...shared,
        event: 'notification',
        status: readOptionalString(raw.status),
        summary: readOptionalString(raw.summary),
        usage: readTaskUsage(raw.usage),
        outputFile: readOptionalString(raw.output_file),
      };
    default:
      return null;
  }
}

/** The CLI deletes a recurring CronCreate job this long after creating it. */
const RECURRING_CRON_LIFETIME_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * When a one-shot cron fires, or Infinity when that cannot be read without a
 * cron parser. Only a schedule with a literal minute, hour, day and month is
 * read: it fires at the first such local time after its creation.
 */
function readOneShotFireTime(schedule: string, createdAt: number): number {
  const [minute, hour, day, month] = schedule.trim().split(/\s+/);
  if (![minute, hour, day, month].every((field) => /^\d+$/.test(field ?? ''))) {
    return Infinity;
  }
  const fireTimeIn = (year: number) => new Date(year, Number(month) - 1, Number(day), Number(hour), Number(minute)).getTime();
  const createdYear = new Date(createdAt).getFullYear();
  return fireTimeIn(createdYear) >= createdAt ? fireTimeIn(createdYear) : fireTimeIn(createdYear + 1);
}

/**
 * The prompts a Claude process still has scheduled, folded from its session's
 * history: CronCreate jobs and ScheduleWakeup wakeups.
 *
 * Used by the providers module's sessions service for a session held by a
 * Claude process this server did not spawn. The runtime learns a process's
 * schedule from the Stop hook, which fires only for processes it drives, so
 * the transcript is all there is for any other.
 *
 * A job lives in the process that made it, so only calls made at or after
 * the process's `startedAt` count, and a call that failed scheduled nothing.
 * A wakeup is listed like the CLI lists one, as a one-shot job pinned to its
 * minute, keyed by its tool_use id. Expiry is approximate where reading it
 * would take a cron parser: a one-shot job without a literal date lasts until
 * the process exits.
 */
export function listScheduledPrompts(
  messages: NormalizedMessage[],
  startedAt: number,
  now: number,
): SessionCronSummary[] {
  const scheduled = new Map<string, { cron: SessionCronSummary; dropsAt: number }>();
  for (const message of messages) {
    const calledAt = Date.parse(message.timestamp);
    if (message.kind !== 'tool_use' || !(calledAt >= startedAt) || !message.toolResult || message.toolResult.isError) {
      continue;
    }
    const input = readObjectRecord(message.toolInput) ?? {};
    const result = readObjectRecord(message.toolResult.toolUseResult) ?? {};
    const prompt = typeof input.prompt === 'string' ? input.prompt : '';

    if (message.toolName === 'CronCreate' && typeof result.id === 'string' && typeof input.cron === 'string') {
      const recurring = input.recurring !== false;
      scheduled.set(result.id, {
        cron: { id: result.id, schedule: input.cron, recurring, prompt },
        dropsAt: recurring ? calledAt + RECURRING_CRON_LIFETIME_MS : readOneShotFireTime(input.cron, calledAt),
      });
    } else if (message.toolName === 'CronDelete' && typeof input.id === 'string') {
      scheduled.delete(input.id);
    } else if (message.toolName === 'ScheduleWakeup' && message.toolId && typeof result.scheduledFor === 'number') {
      const firesAt = new Date(result.scheduledFor);
      scheduled.set(message.toolId, {
        cron: { id: message.toolId, schedule: `${firesAt.getMinutes()} ${firesAt.getHours()} * * *`, recurring: false, prompt },
        dropsAt: result.scheduledFor,
      });
    }
  }
  return [...scheduled.values()].filter(({ dropsAt }) => now < dropsAt).map(({ cron }) => cron);
}

type ClaudeSessionsProviderOptions = {
  /**
   * When the CLI run behind a session started, or null when none is up.
   * Injected so history tests can pin what a stopped run reads as without
   * driving a real SDK run.
   */
  getLiveRunStartTime?: LiveRunStartTimeProbe;
};

export class ClaudeSessionsProvider implements IProviderSessions {
  private readonly getLiveRunStartTime: LiveRunStartTimeProbe;

  constructor({ getLiveRunStartTime = getClaudeSDKSessionStartTime }: ClaudeSessionsProviderOptions = {}) {
    this.getLiveRunStartTime = getLiveRunStartTime;
  }

  /**
   * Normalizes one Claude JSONL entry or live SDK stream event into the shared
   * message shape consumed by REST and WebSocket clients.
   *
   * Every user turn it produces is stamped with the transcript row's `uuid`,
   * which is the anchor "edit this message" and "fork from here" address. It is
   * applied here rather than at each `createNormalizedMessage` call because the
   * row-shape branches below have several exits, and an anchor missing from one
   * of them would show up as a message the user silently cannot edit.
   */
  normalizeMessage(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const messages = this.normalizeMessageRows(rawMessage, sessionId);
    // Show the text that was pasted, not the wrapper tags Claude Code stores it in.
    for (const message of messages) {
      if (message.role === 'user' && message.kind === 'text' && typeof message.content === 'string') {
        message.content = unwrapPastedContent(message.content);
      }
    }
    // A synthesized id is useless as an anchor — it changes on every read — so
    // a row without its own uuid produces messages with no anchor at all.
    const raw = readObjectRecord(rawMessage);
    // An attachment row (a message steered into a running turn) is part of the
    // turn it joined, not a turn of its own, so it is no place to edit from.
    const anchorId = raw?.type !== 'attachment' && typeof raw?.uuid === 'string' && raw.uuid ? raw.uuid : null;
    if (anchorId) {
      for (const message of messages) {
        if (message.role === 'user' && !message.peerSender) {
          message.transcriptAnchorId = anchorId;
        }
      }
    }

    return messages;
  }

  private normalizeMessageRows(rawMessage: unknown, sessionId: string | null): NormalizedMessage[] {
    const raw = readObjectRecord(rawMessage);
    if (!raw) {
      return [];
    }

    if (raw.type === 'content_block_delta' && raw.delta?.text) {
      return [createNormalizedMessage({ kind: 'stream_delta', content: raw.delta.text, sessionId, provider: PROVIDER })];
    }
    if (raw.type === 'content_block_stop') {
      return [createNormalizedMessage({ kind: 'stream_end', sessionId, provider: PROVIDER })];
    }

    const messages: NormalizedMessage[] = [];
    const ts = raw.timestamp || new Date().toISOString();
    const baseId = raw.uuid || generateMessageId('claude');

    // A message from another session or agent. It starts a turn as a user row
    // (`isMeta` on disk, unmarked live) or joins a running one as an attachment,
    // and is read here, before those branches hide it or take it for the user's.
    // `origin` states its sender and its text without the envelope the CLI puts
    // around it; a message that is not exactly one envelope has no `body`.
    const attachment = raw.type === 'attachment' ? readObjectRecord(raw.attachment) : null;
    // Only a user row's own: a turn's `result` carries the origin of what started it.
    const origin = readObjectRecord(attachment ? attachment.origin : raw.type === 'user' ? raw.origin : null);
    if (origin?.kind === 'peer') {
      const content = origin.body ?? attachment?.prompt ?? raw.message?.content;
      if (typeof content === 'string' && content.trim()) {
        return [createNormalizedMessage({
          // `source_uuid` is the id the live copy carried, as for a steered message.
          id: attachment?.source_uuid || baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'user',
          content,
          peerSender: origin.name || origin.from || 'unknown',
        })];
      }
    }

    // A message steered into a running turn that Claude read at a tool-call
    // boundary is stored as a `queued_command` attachment of that turn rather
    // than as a user row. It reads as the user's message, at the point Claude
    // read it — under the id it was sent with (`source_uuid`), which is the id
    // the live echo carried, so the two reconcile into one bubble.
    // `commandMode` other than `prompt` (task notifications and the like) is
    // the CLI talking to itself, not the user.
    if (raw.type === 'attachment') {
      const commandMode = attachment?.commandMode ?? 'prompt';
      if (attachment?.type === 'queued_command' && commandMode === 'prompt' && attachment.prompt) {
        return this.normalizeMessageRows({
          type: 'user',
          uuid: typeof attachment.source_uuid === 'string' && attachment.source_uuid ? attachment.source_uuid : baseId,
          timestamp: ts,
          message: { role: 'user', content: attachment.prompt },
        }, sessionId);
      }
    }

    // The live stream reports on background work — a launched workflow, agent
    // or shell command — through four `system` subtypes that the transcript
    // never records. They normalize to one `task_status` kind so the client
    // can keep a workflow's card current while it runs; before this they fell
    // through every branch below and were dropped.
    if (raw.type === 'system') {
      const taskStatus = readTaskStatusEvent(raw);
      if (taskStatus) {
        return [createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'task_status',
          ...taskStatus,
        })];
      }
    }

    // A compaction is the most expensive thing a long session does without
    // being asked, and neither record that describes it survives the branches
    // below: `system` events normalize to nothing. Both become one ordinary
    // assistant row, so a client that knows nothing of `compact` still reads
    // the sentence, while one that does can draw it as a row of its own.
    if (raw.type === 'system' && (raw.subtype === 'compact_boundary' || raw.subtype === 'status')) {
      const compactionRow = (content: string, compact: CompactionInfo): NormalizedMessage[] => [
        createNormalizedMessage({
          id: `${baseId}_compact`,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content,
          compact,
        }),
      ];

      if (raw.subtype === 'compact_boundary') {
        // `compact_metadata` live, `compactMetadata` on disk.
        const metadata = readObjectRecord(raw.compact_metadata ?? raw.compactMetadata) ?? {};
        const trigger = metadata.trigger === 'manual' ? 'manual' : 'auto';
        const preTokens = Number(metadata.pre_tokens ?? metadata.preTokens) || 0;
        const postTokens = Number(metadata.post_tokens ?? metadata.postTokens) || 0;
        const durationMs = Number(metadata.duration_ms ?? metadata.durationMs) || 0;
        const said = ['Compacted', trigger];
        if (preTokens) {
          said.push(postTokens
            ? `${formatTokenCount(preTokens)} → ${formatTokenCount(postTokens)} tokens`
            : `${formatTokenCount(preTokens)} tokens`);
        }
        if (durationMs) {
          said.push(formatDuration(durationMs));
        }

        return compactionRow(said.join(' · '), {
          phase: 'done',
          trigger,
          preTokens,
          postTokens,
          durationMs,
        });
      }

      // A status message reports several things, and compaction is the only one
      // with anything to say: every other turn sends `requesting` or nothing.
      if (raw.status === 'compacting') {
        return compactionRow('Compacting conversation…', { phase: 'running' });
      }
      if (raw.compact_result === 'failed') {
        const error = typeof raw.compact_error === 'string' ? raw.compact_error : null;
        return compactionRow(`Compaction failed${error ? `: ${error}` : ''}`, {
          phase: 'failed',
          error,
        });
      }

      return [];
    }

    if (raw.message?.role === 'user' && raw.message?.content && raw.isMeta !== true) {
      // Claude stores a compaction's summary as a "user" row so the CLI can
      // resume with it in context. The user did not write it, so it is read as
      // assistant text, which the client folds into the compaction's own row.
      const compactSummary = readCompactSummary(raw);
      if (compactSummary) {
        return [createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: compactSummary,
          isCompactSummary: true,
        })];
      }

      if (Array.isArray(raw.message.content)) {
        // Image attachments sent through the SDK are persisted as base64
        // `image` blocks next to the prompt text. Collect them so the UI can
        // render them on the user bubble.
        const imageAttachments: Array<{ data: string }> = [];
        for (const part of raw.message.content) {
          if (part?.type === 'image' && part.source?.type === 'base64' && typeof part.source.data === 'string') {
            const mediaType = typeof part.source.media_type === 'string' ? part.source.media_type : 'image/png';
            imageAttachments.push({ data: `data:${mediaType};base64,${part.source.data}` });
          }
        }
        let imagesAttached = false;
        let filesAttached = false;

        for (let partIndex = 0; partIndex < raw.message.content.length; partIndex++) {
          const part = raw.message.content[partIndex];
          if (part.type === 'tool_result') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_tr_${part.tool_use_id}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_result',
              toolId: part.tool_use_id,
              content: typeof part.content === 'string' ? part.content : JSON.stringify(part.content),
              isError: Boolean(part.is_error),
              // `toolUseResult` on disk, `tool_use_result` on the live SDK
              // stream. Reading only the transcript key meant a live agent
              // launch reached the client with no `isAsync`, so the card could
              // not tell the launch acknowledgement from an answer. The stream
              // value is the tool's whole structured output — an Edit carries
              // the file it edited — so it gets the same per-string cap the
              // transcript path applies before anything is sent or buffered.
              toolUseResult: truncateNestedOutput(raw.toolUseResult ?? raw.tool_use_result),
            }));
          } else if (part.type === 'text') {
            const text = part.text || '';
            const parsedFiles = parseFilesInputTag(text);
            if (
              (parsedFiles.text || parsedFiles.attachments.length > 0)
              && !isInternalContent(parsedFiles.text)
            ) {
              messages.push(createNormalizedMessage({
                id: `${baseId}_text_${partIndex}`,
                sessionId,
                timestamp: ts,
                provider: PROVIDER,
                kind: 'text',
                role: 'user',
                content: parsedFiles.text,
                images: !imagesAttached && imageAttachments.length > 0 ? imageAttachments : undefined,
                files: !filesAttached && parsedFiles.attachments.length > 0
                  ? parsedFiles.attachments
                  : undefined,
              }));
              imagesAttached = true;
              filesAttached = filesAttached || parsedFiles.attachments.length > 0;
            }
          }
        }

        if (messages.length === 0) {
          const textParts = raw.message.content
            .filter((part: AnyRecord) => part.type === 'text')
            .map((part: AnyRecord) => part.text)
            .filter(Boolean)
            .join('\n');
          if (textParts && !isInternalContent(textParts)) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_text`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: textParts,
              images: imageAttachments.length > 0 ? imageAttachments : undefined,
            }));
            imagesAttached = true;
          }
        }

        // Image-only turns still deserve a user bubble even without text.
        if (!imagesAttached && imageAttachments.length > 0) {
          messages.push(createNormalizedMessage({
            id: `${baseId}_images`,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: '',
            images: imageAttachments,
          }));
        }
      } else if (typeof raw.message.content === 'string') {
        const text = raw.message.content;

        /**
         * Local slash commands are serialized as tagged text even though they
         * are semantically a user action. Expose the parsed fields to the
         * frontend and emit a plain user-visible command string so the command
         * no longer disappears from history.
         */
        const localCommandPayload = parseLocalCommandPayload(text);
        if (localCommandPayload) {
          const displayText = buildLocalCommandDisplayText(localCommandPayload);
          if (displayText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'user',
              content: displayText,
              commandName: localCommandPayload.commandName,
              commandMessage: localCommandPayload.commandMessage,
              commandArgs: localCommandPayload.commandArgs,
              isLocalCommand: true,
            }));
          }
          return messages;
        }

        /**
         * Local command stdout is also written as a "user" row in Claude's
         * transcript, but it is terminal output produced in response to the
         * command. Re-label it as assistant text so the chat transcript matches
         * the actual conversational flow seen by the user.
         */
        const localCommandStdout = extractTaggedContent(text, 'local-command-stdout');
        if (localCommandStdout !== null) {
          const stdoutText = stripAnsiSequences(localCommandStdout).trim();
          if (stdoutText) {
            messages.push(createNormalizedMessage({
              id: baseId,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: stdoutText,
              isLocalCommandStdout: true,
            }));
          }
          return messages;
        }

        const parsedFiles = parseFilesInputTag(text);
        if (
          (parsedFiles.text || parsedFiles.attachments.length > 0)
          && !isInternalContent(parsedFiles.text)
        ) {
          messages.push(createNormalizedMessage({
            id: baseId,
            sessionId,
            timestamp: ts,
            provider: PROVIDER,
            kind: 'text',
            role: 'user',
            content: parsedFiles.text,
            files: parsedFiles.attachments.length > 0 ? parsedFiles.attachments : undefined,
          }));
        }
      }
      return messages;
    }

    if (raw.type === 'thinking' && raw.message?.content) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'thinking',
        content: raw.message.content,
      }));
      return messages;
    }

    if (raw.type === 'tool_use' && raw.toolName) {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_use',
        toolName: raw.toolName,
        toolInput: raw.toolInput,
        toolId: raw.toolCallId || baseId,
      }));
      return messages;
    }

    if (raw.type === 'tool_result') {
      messages.push(createNormalizedMessage({
        id: baseId,
        sessionId,
        timestamp: ts,
        provider: PROVIDER,
        kind: 'tool_result',
        toolId: raw.toolCallId || '',
        content: raw.output || '',
        isError: false,
      }));
      return messages;
    }

    if (raw.message?.role === 'assistant' && raw.message?.content) {
      // Which model actually answered. It rides on the assistant row itself in
      // both the transcript and the live SDK stream, so history renders it
      // retroactively with no migration. Only prose carries it: a tool call has
      // no footer to show it in, and a locally-fabricated row (`<synthetic>`,
      // e.g. the usage-limit notice) gets no label rather than a guessed one.
      const answeredByModel = readAssistantModel(raw.message.model);

      if (Array.isArray(raw.message.content)) {
        let partIndex = 0;
        for (const part of raw.message.content) {
          if (part.type === 'text' && part.text) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'text',
              role: 'assistant',
              content: part.text,
              model: answeredByModel,
            }));
          } else if (part.type === 'tool_use') {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'tool_use',
              toolName: part.name,
              toolInput: part.input,
              toolId: part.id,
            }));
          } else if (part.type === 'thinking' && part.thinking) {
            messages.push(createNormalizedMessage({
              id: `${baseId}_${partIndex}`,
              sessionId,
              timestamp: ts,
              provider: PROVIDER,
              kind: 'thinking',
              content: part.thinking,
            }));
          }
          partIndex++;
        }
      } else if (typeof raw.message.content === 'string') {
        messages.push(createNormalizedMessage({
          id: baseId,
          sessionId,
          timestamp: ts,
          provider: PROVIDER,
          kind: 'text',
          role: 'assistant',
          content: raw.message.content,
          model: answeredByModel,
        }));
      }
      return messages;
    }

    return messages;
  }

  /**
   * Finds the row to resume *through* so that `anchorId`'s turn is replaced.
   *
   * Walks up the `parentUuid` chain to the nearest assistant row, because the
   * SDK's `resumeSessionAt` is documented against assistant message ids — the
   * user row's immediate parent can be an attachment or an injected note.
   * Returns `null` when nothing precedes the edited prompt, which means the
   * conversation should start over rather than resume.
   */
  async resolveEditAnchor(
    sessionId: string,
    anchorId: string,
  ): Promise<{ found: boolean; resumeThroughId: string | null }> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return { found: false, resumeThroughId: null };
    }

    const rows = await readTranscriptRows(jsonlPath, providerSessionId, { keepNonTurnRows: true });
    const byUuid = new Map<string, AnyRecord>();
    for (const row of rows) {
      if (typeof row.uuid === 'string') {
        byUuid.set(row.uuid, row);
      }
    }

    const target = byUuid.get(anchorId);
    if (!target) {
      return { found: false, resumeThroughId: null };
    }

    const visited = new Set<string>([anchorId]);
    let parentUuid: unknown = target.parentUuid;
    while (typeof parentUuid === 'string' && !visited.has(parentUuid)) {
      visited.add(parentUuid);
      const parent = byUuid.get(parentUuid);
      if (!parent) {
        break;
      }
      if (parent.type === 'assistant') {
        return { found: true, resumeThroughId: parentUuid };
      }
      parentUuid = parent.parentUuid;
    }

    return { found: true, resumeThroughId: null };
  }

  /**
   * Reads one workflow agent's timeline from the transcript the run wrote for
   * it, under `<projectDir>/<providerSessionId>/subagents/workflows/<runId>/`
   * — the only place it exists, since the SDK never streams a workflow agent's
   * rows to the parent session.
   *
   * The journal beside it settles the agent when it has; short of that the
   * agent is running only while the process that spawned it is — the same
   * rule history applies to a launch row, keyed here on the agent's first row
   * rather than the launch's.
   */
  async readWorkflowAgentActivity(
    sessionId: string,
    runId: string,
    agentId: string,
  ): Promise<WorkflowAgentActivity | null> {
    const session = sessionsDb.getSessionById(sessionId);
    const jsonlPath = session?.jsonl_path;
    const providerSessionId = session?.provider_session_id;
    if (!jsonlPath || !providerSessionId) {
      return null;
    }

    const transcriptDir = path.join(path.dirname(jsonlPath), providerSessionId, 'subagents', 'workflows', runId);
    const transcriptPath = path.join(transcriptDir, `agent-${agentId}.jsonl`);
    try {
      await fsp.access(transcriptPath);
    } catch {
      return null;
    }

    const [transcript, journalAgents] = await Promise.all([
      readClaudeSubagentTranscript(transcriptPath),
      readWorkflowJournal(transcriptDir),
    ]);
    const journalAgent = journalAgents.find((agent) => agent.id === agentId);

    let status: WorkflowAgentActivity['agent']['status'];
    if (journalAgent && journalAgent.status !== 'running') {
      status = journalAgent.status;
    } else {
      const liveRunStartedAt = this.getLiveRunStartTime(sessionId) ?? this.getLiveRunStartTime(providerSessionId);
      status = liveRunStartedAt !== null && Date.parse(transcript.startedAt ?? '') >= liveRunStartedAt
        ? 'running'
        : 'stopped';
    }

    return {
      agent: {
        id: agentId,
        label: journalAgent?.label,
        model: transcript.model,
        status,
      },
      activity: transcript.activity
        .slice(-MAX_TRANSMITTED_SUBAGENT_ACTIVITIES)
        .map(truncateSubagentActivity),
      activityCount: transcript.activity.length,
    };
  }

  /**
   * Turns folded transcript rows into everything the transcript draws, and
   * nothing else — so a page of N rows is N rows the user sees, and counting
   * them counts the same thing.
   */
  private buildTranscript(rawMessages: AnyRecord[], sessionId: string): NormalizedMessage[] {
    const toolResultMap = new Map<string, ClaudeToolResult>();
    for (const raw of rawMessages) {
      if (raw.message?.role === 'user' && Array.isArray(raw.message?.content)) {
        for (const part of raw.message.content) {
          if (part.type === 'tool_result' && part.tool_use_id) {
            toolResultMap.set(part.tool_use_id, {
              content: part.content,
              isError: Boolean(part.is_error),
              subagent: raw.subagent,
              workflow: raw.workflow,
              backgroundStatus: raw.backgroundStatus,
              toolUseResult: raw.toolUseResult,
            });
          }
        }
      }
    }

    const normalized: NormalizedMessage[] = [];
    for (const raw of rawMessages) {
      normalized.push(...this.normalizeMessage(raw, sessionId));
    }

    for (const msg of normalized) {
      if (msg.kind === 'tool_use' && msg.toolId && toolResultMap.has(msg.toolId)) {
        const toolResult = toolResultMap.get(msg.toolId);
        if (!toolResult) {
          continue;
        }

        msg.toolResult = {
          content: typeof toolResult.content === 'string'
            ? toolResult.content
            : JSON.stringify(toolResult.content),
          isError: toolResult.isError,
          toolUseResult: toolResult.toolUseResult,
        };
        msg.subagent = toolResult.subagent;
        msg.workflow = toolResult.workflow;
        msg.backgroundStatus = toolResult.backgroundStatus;
      }
    }

    return prepareTranscriptMessages(normalized);
  }

  /**
   * Reads one page off the end of the transcript, going back only until the
   * page is settled (`isTailPageSettled`). A long session's file is hundreds
   * of megabytes, and its last few hold any recent page.
   */
  async fetchHistoryTail(
    sessionId: string,
    { limit, offset, providerSessionId, transcriptPath }: { limit: number; offset: number; providerSessionId: string; transcriptPath: string },
  ): Promise<FetchHistoryResult | null> {
    const fromEnd = readJsonlRowsFromEnd(transcriptPath);
    const newestFirst: AnyRecord[] = [];
    let reachedStart = false;

    try {
      const firstTarget = FIRST_TAIL_ROWS + offset * TAIL_ROWS_PER_MESSAGE;
      for (let target = firstTarget; target <= MAX_TAIL_ROWS; target *= 2) {
        while (!reachedStart && newestFirst.length < target) {
          const next = await fromEnd.next();
          if (next.done) {
            reachedStart = true;
          } else if (isTranscriptRowOf(next.value as AnyRecord, providerSessionId)) {
            newestFirst.push(next.value as AnyRecord);
          }
        }

        // The whole file, and not a small one: read as such it is cached, while
        // from here every page would go through all of it again.
        if (reachedStart && newestFirst.length > FIRST_TAIL_ROWS) {
          return null;
        }

        const rows = [...newestFirst].reverse();
        // Folding writes on the rows, and what it writes can change with more of them.
        const folded = await foldTranscriptRows(rows.map((row) => ({ ...row })), sessionId, providerSessionId, this.getLiveRunStartTime);
        const transcript = this.buildTranscript(folded, sessionId);
        const { page, hasMore } = sliceTailPage(transcript, limit, offset);
        const tokenUsage = summarizeClaudeTokenUsage(folded, undefined, getReportedClaudeContextWindow(providerSessionId));
        const shown = transcript.slice(Math.max(0, transcript.length - offset - limit));
        if (
          reachedStart
          || (transcript.length >= offset + limit + TAIL_MARGIN_MESSAGES
            && tokenUsage.used > 0
            && isTailPageSettled(rows, shown))
        ) {
          return {
            messages: page,
            total: reachedStart ? transcript.length : null,
            hasMore,
            offset,
            limit,
            tokenUsage,
          };
        }
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ClaudeProvider] Failed to read the end of session ${sessionId}:`, message);
    } finally {
      await fromEnd.return(undefined);
    }

    return null;
  }

  /**
   * Fills in what the agents these rows spawned did, each read from its own
   * transcript. Reading them for the whole history instead took over a minute
   * on a session with thousands of agents, to show the few on one page.
   */
  async attachSubagentActivity(
    messages: NormalizedMessage[],
    transcripts: Array<{ transcriptPath: string; providerSessionId: string }>,
  ): Promise<NormalizedMessage[]> {
    const subagentsById = new Map<string, Pick<NormalizedMessage, 'subagentTools'> & { info: Partial<SubagentInfo> }>();
    const attached: NormalizedMessage[] = [];

    for (const message of messages) {
      const agentId = message.subagent?.id;
      if (!message.subagent || !agentId) {
        attached.push(message);
        continue;
      }

      let subagent = subagentsById.get(agentId);
      if (!subagent) {
        subagent = await readClaudeSubagent(agentId, transcripts);
        subagentsById.set(agentId, subagent);
      }
      attached.push({
        ...message,
        subagentTools: subagent.subagentTools,
        subagent: {
          ...message.subagent,
          ...subagent.info,
          description: subagent.info.description ?? message.subagent.description,
          model: subagent.info.model ?? message.subagent.model,
        },
      });
    }

    return attached;
  }

  /**
   * Loads Claude JSONL history for a project/session and returns normalized
   * messages, preserving the existing pagination behavior from projects.js.
   */
  async fetchHistory(
    sessionId: string,
    options: FetchHistoryOptions = {},
  ): Promise<FetchHistoryResult> {
    const { limit = null, offset = 0 } = options;
    const providerSessionId = options.providerSessionId ?? sessionId;

    let result: ClaudeHistoryResult;
    try {
      // Load full history first so `total` reflects frontend-normalized messages,
      // not raw JSONL records.
      result = await getSessionMessages(
        sessionId,
        providerSessionId,
        null,
        0,
        this.getLiveRunStartTime,
        options.transcriptPath,
      );
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(`[ClaudeProvider] Failed to load session ${sessionId}:`, message);
      return { messages: [], total: 0, hasMore: false, offset: 0, limit: null };
    }

    const rawMessages = Array.isArray(result) ? result : (result.messages || []);
    const transcript = this.buildTranscript(rawMessages, sessionId);
    const total = transcript.length;
    const normalizedOffset = Math.max(0, offset);
    const normalizedLimit = limit === null ? null : Math.max(0, limit);
    const { page, hasMore } = sliceTailPage(transcript, normalizedLimit, normalizedOffset);
    const transcriptPath = options.transcriptPath ?? sessionsDb.getSessionById(sessionId)?.jsonl_path;

    return {
      messages: options.deferSubagentActivity || !transcriptPath
        ? page
        : await this.attachSubagentActivity(page, [{ transcriptPath, providerSessionId }]),
      total,
      hasMore,
      offset: normalizedOffset,
      limit: normalizedLimit,
      // Carried on every page, like the Codex and OpenCode readers do, so the
      // composer's counter tracks the conversation instead of being frozen at
      // whatever it was when the session was opened.
      tokenUsage: summarizeClaudeTokenUsage(
        rawMessages,
        undefined,
        getReportedClaudeContextWindow(providerSessionId),
      ),
    };
  }
}
