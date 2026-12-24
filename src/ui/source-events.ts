export const SOURCE_EVENTS = ["SETTINGS_UPDATED", "PRESET_CHANGED", "PRESET_DELETED", "PRESET_PROFILE_CHANGED", "CONNECTION_PROFILE_LOADED", "MAIN_API_CHANGED",
  "WORLD_BOOK_CHANGED", "WORLD_BOOK_LIBRARY_CHANGED", "WORLD_BOOK_DELETED", "WORLD_BOOK_ENTRY_CHANGED", "WORLD_BOOK_ENTRY_DELETED", "SPINDLE_BATCH_CHANGED", "CHARACTER_EDITED", "CHARACTER_LIBRARY_CHANGED", "PERSONA_CHANGED",
  "REGEX_SCRIPT_CHANGED", "REGEX_SCRIPT_DELETED", "MESSAGE_SENT", "MESSAGE_EDITED", "MESSAGE_DELETED", "MESSAGE_SWIPED", "SWIPE_EDITED", "CHAT_CHANGED", "GENERATION_BREAKDOWN_READY"];
interface SourcePayload { chatId?: string; chat_id?: string; chat?: { id?: string }; id?: string;
  script?: { updated_at?: number; metadata?: Record<string, unknown> | null } }

/** Decides which host events can change the open chat's prompt. */
export class SourceChanges {
  private scripts = new Map<string, string>();
  affects(name: string, payload: unknown, activeChat?: string): boolean {
    const event = payload as SourcePayload | null, chat = event?.chatId ?? event?.chat_id ?? event?.chat?.id;
    if (chat && chat !== activeChat) return false;
    return name !== "REGEX_SCRIPT_CHANGED" || this.scriptChanged(event);
  }
  /**
   * Lumiverse sets and clears a script's slow flag while it builds a prompt, and sends the same event as an edit.
   * A health check builds a prompt, so reacting to the flag would make checks trigger each other forever.
   */
  private scriptChanged(event: SourcePayload | null): boolean {
    const script = event?.script;
    if (!event?.id || !script) return true;
    const { regex_performance: flag, ...metadata } = script.metadata ?? {};
    const content = JSON.stringify({ ...script, metadata }), previous = this.scripts.get(event.id);
    this.scripts.set(event.id, content);
    if (previous !== undefined) return previous !== content;
    // The flag records the script version it measured, and an edit moves the script past it.
    return !flag || (flag as { version?: unknown }).version !== script.updated_at;
  }
}
