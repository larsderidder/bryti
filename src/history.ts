/**
 * Conversation history as JSONL files, rotated by day. Used as an audit log;
 * conversation_search reads these directly. Persistent pi sessions are the
 * source of truth for agent context.
 */

import fs from "node:fs";
import path from "node:path";

export interface ChatMessage {
  role: "user" | "assistant" | "system" | "tool";
  content: string;
  /** Owning user and initiating turn, set by the application rather than message text. */
  userId?: string;
  origin?: "human" | "automation";
  /** Original human request, excluding extracted documents and system notices. */
  userText?: string;
  tool_calls?: Array<{
    id: string;
    type: "function";
    function: {
      name: string;
      arguments: string;
    };
  }>;
  tool_call_id?: string;
  name?: string;
  timestamp: string;
}

export interface HistoryManager {
  /** Append a message to today's history file. */
  append(message: Omit<ChatMessage, "timestamp">): Promise<void>;

  /** Clear all history. */
  clear(): Promise<void>;
}

/**
 * Create a file-based history manager.
 */
export function createHistoryManager(dataDir: string): HistoryManager {
  const historyDir = path.join(dataDir, "history");

  // Ensure directory exists
  fs.mkdirSync(historyDir, { recursive: true });

  function getTodayFilename(): string {
    const today = new Date().toISOString().split("T")[0];
    return `${today}.jsonl`;
  }

  function getHistoryFilePath(filename: string): string {
    return path.join(historyDir, filename);
  }

  function listHistoryFiles(): string[] {
    if (!fs.existsSync(historyDir)) {
      return [];
    }
    return fs.readdirSync(historyDir)
      .filter((f) => f.endsWith(".jsonl"))
      .sort()
      .reverse(); // Most recent first
  }

  return {
    async append(message: Omit<ChatMessage, "timestamp">): Promise<void> {
      const fullMessage: ChatMessage = {
        ...message,
        timestamp: new Date().toISOString(),
      };
      const filePath = getHistoryFilePath(getTodayFilename());
      const line = JSON.stringify(fullMessage) + "\n";
      fs.appendFileSync(filePath, line, "utf-8");
    },

    async clear(): Promise<void> {
      const files = listHistoryFiles();
      for (const file of files) {
        fs.unlinkSync(getHistoryFilePath(file));
      }
    },
  };
}
