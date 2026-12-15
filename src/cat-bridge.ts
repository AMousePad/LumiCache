import { AsyncLocalStorage } from "node:async_hooks";
import type { LlmMessageDTO, SpindleAPI } from "lumiverse-spindle-types";
import type { Guard } from "./guard";
import { connectionDispatch } from "./host-context";
import { errorText, type Settings } from "./shared";

export const CAT_EXTENSION = "another_one";
const REQUEST = `${CAT_EXTENSION}.cache_request`;
const POLICY = { requires: ["generation"] };
const REVIEW_LIMIT_MS = 295_000;
// CAT stops polling after five minutes. A successful swipe may finish much later.
const RESULT_TTL_MS = 300_000;

interface CatCheck { op: "check"; id: string; userId: string; chatId: string; slotId: string; label: string; connectionId: string; model: string; session?: string; messages: LlmMessageDTO[] }
interface CatFinish { op: "finish"; id: string; userId: string; success: boolean }
interface CatCancel { op: "cancel"; id: string }
type CatRequest = CatCheck | CatFinish | CatCancel;
type Api = Pick<SpindleAPI, "rpcPool" | "connections">;
interface Review { user: string; slot: string; controller: AbortController; expiry?: ReturnType<typeof setTimeout> }

/** CAT streams through generate.rawStream, which skips the interceptor, so it hands prompts over here. */
export class CatBridge {
  private reviews = new Map<string, Review>();
  private lastBySlot = new Map<string, string>();
  constructor(private api: Api, private guard: Guard, private settings: (user: string) => Promise<Settings>,
    private epoch: (user: string, chatId: string) => Promise<string | null | undefined>,
    private resultTtlMs = RESULT_TTL_MS) {}
  register(account: string) {
    // A review can outlive the RPC handler. Run it in the registering user's
    // callback context so reads, result publication and cleanup share that account.
    const dispatch = AsyncLocalStorage.bind((request: CatRequest) => {
      if (request.op === "check") {
        if (this.reviews.has(request.id)) throw new Error("Duplicate CAT cache request.");
        void this.check(request);
      } else {
        const review = this.reviews.get(request.id);
        if (!review) return;
        if (request.op === "finish" && request.userId !== review.user) throw new Error("Invalid CAT cache owner.");
        this.finish(request.id, request.op === "finish" && request.success);
      }
    });
    this.api.rpcPool.handle("cat", async ctx => {
      if (ctx.requesterExtensionId !== CAT_EXTENSION) throw new Error("Unauthorized LumiCache caller.");
      const request = await this.api.rpcPool.read<CatRequest | null>(REQUEST);
      if (!request || typeof request !== "object" || !["check", "finish", "cancel"].includes(request.op)
        || typeof request.id !== "string" || !/^[a-z0-9][a-z0-9_-]{0,199}$/.test(request.id)) throw new Error("Invalid CAT cache request.");
      if (request.op !== "cancel" && request.userId !== account) {
        throw new Error("CAT request does not match the active LumiCache account.");
      }
      dispatch(request);
      return { accepted: true };
    }, POLICY);
  }
  private generation(id: string) { return `cat:${id}`; }
  private publish(id: string, review: Review, result: { status: "done"; messages: LlmMessageDTO[] } | { status: "error"; error: string }) {
    if (this.reviews.get(id) !== review) return;
    this.api.rpcPool.sync(`cat_result.${id}`, result, POLICY);
    const failed = result.status === "error";
    review.expiry = setTimeout(() => {
      if (this.reviews.get(id) !== review) return;
      if (failed) this.finish(id, false);
      else this.api.rpcPool.unregister(`cat_result.${id}`);
    }, this.resultTtlMs);
    review.expiry.unref?.();
  }
  private async check(request: CatCheck) {
    const controller = new AbortController();
    const slot = JSON.stringify([request.userId, request.chatId, request.slotId]);
    const previous = this.lastBySlot.get(slot);
    if (previous) this.finish(previous, false);
    const review = { user: request.userId, slot, controller };
    this.reviews.set(request.id, review);
    this.lastBySlot.set(slot, request.id);
    try {
      const settings = await this.settings(request.userId);
      controller.signal.throwIfAborted();
      const messages = await this.guard.inspect(request.messages, {
        userId: request.userId, chatId: request.chatId, generationId: this.generation(request.id), frontendSessionId: request.session,
        isDryRun: false, signal: controller.signal, interceptorDeadlineAt: Date.now() + REVIEW_LIMIT_MS,
        mainDispatch: await connectionDispatch(this.api, request.connectionId, request.userId, request.model),
        scope: request.slotId, label: request.label,
      }, settings, await this.epoch(request.userId, request.chatId));
      this.publish(request.id, review, { status: "done", messages });
    } catch (error) {
      this.publish(request.id, review, { status: "error", error: errorText(error) });
    }
  }
  private finish(id: string, success: boolean) {
    const review = this.reviews.get(id);
    if (!review) return;
    this.reviews.delete(id);
    this.lastBySlot.delete(review.slot);
    clearTimeout(review.expiry);
    review.controller.abort();
    this.guard.finish(review.user, this.generation(id), success);
    this.api.rpcPool.unregister(`cat_result.${id}`);
  }
}
