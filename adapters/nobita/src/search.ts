import type { RetentionBudget } from "./retention.js";
import { adoptStyles } from "./styles.js";
import type { ReadonlyScope } from "@timelinekit/core";
import {
  normalizeSearchQuery,
  validateSearchResponse,
  validateSearchRequest,
  type SearchResponse,
  type SearchResult,
} from "@timelinekit/core/v2/search";

export interface SearchTransport {
  search(
    query: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<SearchResponse>;
  clear?(): void;
}
export type SearchChange = {
  entryId: string;
  projectionVersion: number | null;
  contentState: "visible" | "deleted" | "redacted" | "removed";
};
const scopeEqual = (a: ReadonlyScope, b: ReadonlyScope) =>
  a.tenantId === b.tenantId &&
  a.subject.type === b.subject.type &&
  a.subject.id === b.subject.id;
const codeOf = (e: unknown) =>
  typeof e === "object" && e !== null && "code" in e ? String(e.code) : "";
let nextSearchId = 0;
/** A search view belongs to a single viewer/scope/access generation. */
export function mountSearchView(
  container: HTMLElement,
  options: {
    scope: ReadonlyScope;
    accessVersion: string;
    transport: SearchTransport;
    budget?: RetentionBudget;
    onNavigate(target: { entryId: string; parentEntryId?: string }): void;
    onAccessLost?(): void;
    labels?: Partial<
      Record<
        | "label"
        | "submit"
        | "more"
        | "loading"
        | "empty"
        | "timeout"
        | "unavailable"
        | "restart"
        | "changed"
        | "invalid"
        | "limit"
        | "revoked"
        | "open"
        | "reply"
        | "results",
        string
      >
    >;
  },
) {
  let alive = true,
    generation = 0,
    controller: AbortController | null = null,
    timeout: ReturnType<typeof setTimeout> | null = null,
    busy = false,
    query = "",
    cursor: string | null = null,
    started = false;
  const rows = new Map<
      string,
      {
        element: HTMLLIElement;
        version: number;
        parentEntryId: string | undefined;
        bytes: number;
      }
    >(),
    fences = new Map<string, number | "deleted" | "hidden">();
  const lease = options.budget?.lease();
  const labels = options.labels ?? {},
    id = `timeline-search-${++nextSearchId}`;
  const wrapper = document.createElement("div"),
    search = document.createElement("search"),
    form = document.createElement("form"),
    label = document.createElement("label"),
    input = document.createElement("input"),
    submit = document.createElement("button"),
    status = document.createElement("div"),
    list = document.createElement("ol"),
    more = document.createElement("button");
  wrapper.className = "tkc";
  status.className = "tkc-st";
  list.className = "tkc-r";
  form.method = "post";
  form.setAttribute("action", "");
  label.htmlFor = id;
  label.textContent = labels.label ?? "Search timeline";
  input.id = id;
  input.name = "query";
  input.type = "search";
  input.setAttribute("enterkeyhint", "search");
  submit.type = "submit";
  submit.textContent = labels.submit ?? "Search";
  status.setAttribute("role", "status");
  more.type = "button";
  more.textContent = labels.more ?? "Load more results";
  more.hidden = true;
  form.append(label, input, submit);
  search.append(form);
  wrapper.append(search, status, list, more);
  container.append(wrapper);
  adoptStyles(wrapper);
  const cancel = () => {
    generation++;
    controller?.abort();
    controller = null;
    if (timeout !== null) {
      clearTimeout(timeout);
      timeout = null;
    }
    busy = false;
    submit.disabled = false;
    more.disabled = false;
  };
  const clearRows = () => {
    rows.clear();
    lease?.replace([], 0);
    list.replaceChildren();
    cursor = null;
    more.hidden = true;
  };
  const revoke = () => {
    if (!alive) return;
    alive = false;
    cancel();
    clearRows();
    fences.clear();
    lease?.release();
    query = "";
    input.value = "";
    input.disabled = submit.disabled = true;
    more.hidden = true;
    options.transport.clear?.();
    status.textContent = labels.revoked ?? "Access changed";
    options.onAccessLost?.();
  };
  const show = (result: SearchResult) => {
    const li = document.createElement("li"),
      button = document.createElement("button");
    button.type = "button";
    if (result.parentEntryId) {
      const tag = document.createElement("span");
      tag.className = "tkc-aud";
      tag.textContent = labels.reply ?? "Reply";
      button.append(tag, " ");
    }
    const points = [...result.snippet.text];
    let offset = 0;
    for (const range of result.snippet.ranges) {
      button.append(
        document.createTextNode(points.slice(offset, range.start).join("")),
      );
      const mark = document.createElement("mark");
      mark.textContent = points.slice(range.start, range.end).join("");
      button.append(mark);
      offset = range.end;
    }
    button.append(document.createTextNode(points.slice(offset).join("")));
    const open = document.createElement("span");
    open.className = "tkc-g";
    open.textContent = ` ${labels.open ?? "Open result"}`;
    button.append(open);
    button.addEventListener("click", () => {
      if (!alive) return;
      options.onNavigate(
        result.parentEntryId
          ? { entryId: result.entryId, parentEntryId: result.parentEntryId }
          : { entryId: result.entryId },
      );
    });
    li.append(button);
    list.append(li);
    rows.set(result.entryId, {
      element: li,
      version: result.projectionVersion,
      parentEntryId: result.parentEntryId,
      bytes: new TextEncoder().encode(JSON.stringify(result)).byteLength,
    });
  };
  const run = async (next: string | null) => {
    if (!alive || busy || !query) return;
    const epoch = ++generation,
      c = new AbortController();
    controller = c;
    busy = true;
    submit.disabled = true;
    more.disabled = true;
    status.textContent = labels.loading ?? "Searching";
    timeout = setTimeout(() => {
      if (!alive || epoch !== generation) return;
      generation++;
      c.abort();
      controller = null;
      timeout = null;
      busy = false;
      submit.disabled = false;
      more.disabled = false;
      status.textContent = labels.timeout ?? "Search timed out. Try again.";
    }, 1500);
    try {
      const response = validateSearchResponse(
        await options.transport.search(query, next, c.signal),
      );
      if (!alive || epoch !== generation || c.signal.aborted) return;
      if (!response.ok) throw Error("Invalid search response");
      const value = response.value;
      if (value.status !== "ok") {
        clearRows();
        status.textContent =
          value.status === "restart"
            ? (labels.restart ?? "Results changed. Search again.")
            : (labels.unavailable ?? "Search is unavailable.");
        return;
      }
      if (
        !scopeEqual(value.scope, options.scope) ||
        value.accessVersion !== options.accessVersion
      ) {
        revoke();
        return;
      }
      if (value.results.some((item) => rows.has(item.entryId))) {
        clearRows();
        status.textContent = labels.restart ?? "Results changed. Search again.";
        return;
      }
      if (
        value.results.some((item) => {
          const known = fences.get(item.entryId);
          return (
            (item.parentEntryId !== undefined && fences.get(item.parentEntryId) === "hidden") ||
            known === "hidden" ||
            known === "deleted" ||
            (typeof known === "number" && item.projectionVersion < known)
          );
        })
      ) {
        cursor = null;
        more.hidden = true;
        status.textContent = labels.changed ?? "Results changed. Search again.";
        return;
      }
      if (rows.size + value.results.length > 500) {
        cursor = null;
        more.hidden = true;
        status.textContent =
          labels.limit ?? "Result limit reached. Refine your search.";
        return;
      }
      if (next === null) clearRows();
      const bytes =
        [...rows.values()].reduce((sum, row) => sum + row.bytes, 0) +
        value.results.reduce(
          (sum, item) =>
            sum + new TextEncoder().encode(JSON.stringify(item)).byteLength,
          0,
        );
      if (
        lease &&
        !lease.replace(
          [...rows.keys(), ...value.results.map((item) => item.entryId)],
          bytes,
        )
      ) {
        cursor = null;
        more.hidden = true;
        status.textContent =
          labels.limit ?? "Result limit reached. Refine your search.";
        return;
      }
      for (const item of value.results) show(item);
      cursor = value.nextCursor;
      more.hidden = cursor === null;
      status.textContent = rows.size
        ? `${rows.size} ${labels.results ?? "results shown"}`
        : (labels.empty ?? "No results");
    } catch (error) {
      if (!alive || epoch !== generation || c.signal.aborted) return;
      const code = codeOf(error);
      if (
        [
          "FORBIDDEN",
          "UNAUTHENTICATED",
          "ACCESS_DENIED",
          "SESSION_EXPIRED",
          "VIEW_CHANGED",
        ].includes(code)
      ) {
        revoke();
        return;
      }
      if (code === "CURSOR_EXPIRED") {
        clearRows();
        status.textContent = labels.restart ?? "Results changed. Search again.";
      } else
        status.textContent =
          code === "TIMEOUT"
            ? (labels.timeout ?? "Search timed out. Try again.")
            : (labels.unavailable ?? "Search is unavailable.");
    } finally {
      if (epoch === generation) {
        if (timeout !== null) clearTimeout(timeout);
        timeout = null;
        controller = null;
        busy = false;
        submit.disabled = false;
        more.disabled = false;
      }
    }
  };
  let composing = false,
    imeEnter = false;
  input.addEventListener("compositionstart", () => {
    composing = true;
  });
  input.addEventListener("compositionend", () => {
    composing = false;
  });
  input.addEventListener("keydown", (event) => {
    if (event.key !== "Enter") return;
    if (composing || event.isComposing || event.keyCode === 229) {
      imeEnter = true;
      setTimeout(() => {
        imeEnter = false;
      }, 0);
      return;
    }
    event.preventDefault();
    form.requestSubmit();
  });
  input.addEventListener("input", () => {
    if (!alive) return;
    cancel();
    clearRows();
    query = "";
    started = false;
    input.removeAttribute("aria-invalid");
    status.textContent = "";
  });
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    if (!alive || composing || imeEnter) return;
    cancel();
    clearRows();
    const normalized = normalizeSearchQuery(input.value);
    if (!normalized.ok) {
      input.setAttribute("aria-invalid", "true");
      status.textContent = labels.invalid ?? "Enter a valid search term.";
      input.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    query = input.value;
    started = true;
    void run(null);
  });
  more.onclick = () => {
    if (alive && !busy && cursor) void run(cursor);
  };
  return Object.freeze({
    invalidate: (change?: SearchChange) => {
      if (!alive || !started) return;
      const old = change ? rows.get(change.entryId) : undefined;
      if (
        change &&
        old &&
        change.contentState === "visible" &&
        change.projectionVersion !== null &&
        change.projectionVersion <= old.version
      )
        return;
      const focusMore = document.activeElement === more;
      if (change) {
        const previous = fences.get(change.entryId);
        // A deleted entry cannot match search, but its authorized replies can.
        // Once hidden, a later tombstone cannot loosen this view's fence.
        if (previous !== "hidden") {
          if (change.contentState === "deleted")
            fences.set(change.entryId, "deleted");
          else if (change.contentState !== "visible" || change.projectionVersion === null)
            fences.set(change.entryId, "hidden");
          else if (previous !== "deleted")
            fences.set(change.entryId, Math.max(previous ?? 0, change.projectionVersion));
        }
        if (fences.size > 500) {
          cancel();
          clearRows();
          fences.clear();
          query = "";
          started = false;
          status.textContent =
            labels.changed ?? "Results changed. Search again.";
          return;
        } else if (
          old &&
          (change.projectionVersion === null ||
            change.contentState !== "visible" ||
            change.projectionVersion > old.version)
        ) {
          const focus = old.element.contains(document.activeElement);
          const next = (
            old.element.nextElementSibling ?? old.element.previousElementSibling
          )?.querySelector("button");
          old.element.remove();
          rows.delete(change.entryId);
          if (focus) {
            if (next instanceof HTMLElement) next.focus();
            else input.focus();
          }
        }
        if (fences.get(change.entryId) === "hidden") {
          for (const [id, row] of rows)
            if (row.parentEntryId === change.entryId) {
              const focused = row.element.contains(document.activeElement);
              row.element.remove();
              rows.delete(id);
              if (focused) input.focus();
            }
        }
      } else clearRows();
      lease?.replace(
        [...rows.keys()],
        [...rows.values()].reduce((sum, row) => sum + row.bytes, 0),
      );
      if (started) {
        cancel();
        cursor = null;
        more.hidden = true;
        if (focusMore) input.focus();
        status.textContent = labels.changed ?? "Results changed. Search again.";
      }
    },
    updateAccessVersion: (version: string) => {
      if (version !== options.accessVersion) revoke();
    },
    destroy: () => {
      if (!alive) {
        wrapper.remove();
        return;
      }
      alive = false;
      cancel();
      clearRows();
      fences.clear();
      lease?.release();
      query = "";
      input.value = "";
      options.transport.clear?.();
      wrapper.remove();
    },
  });
}

export class SearchHttpError extends Error {
  constructor(
    readonly code:
      | "UNAUTHENTICATED"
      | "FORBIDDEN"
      | "TIMEOUT"
      | "RATE_LIMITED"
      | "CURSOR_EXPIRED"
      | "UNAVAILABLE"
      | "CONTRACT_INVALID",
  ) {
    super(`Search request failed (${code})`);
    this.name = "SearchHttpError";
  }
}
/** Same-origin authenticated POST transport. The query is never placed in the URL. */
export function createSearchHttpTransport(options: {
  scope: ReadonlyScope;
  accessVersion: string;
  csrfToken: string;
  baseUrl?: string;
  fetchImpl?: typeof fetch;
}): SearchTransport {
  const origin =
    typeof location === "undefined" ? options.baseUrl : location.origin;
  if (!origin || !options.csrfToken || !options.accessVersion)
    throw new SearchHttpError("CONTRACT_INVALID");
  const base = new URL(options.baseUrl ?? origin, origin);
  if (
    !/^https?:$/.test(base.protocol) ||
    base.origin !== new URL(origin).origin ||
    base.pathname !== "/" ||
    base.search ||
    base.hash ||
    base.username ||
    base.password
  )
    throw new SearchHttpError("CONTRACT_INVALID");
  const scope = Object.freeze({
    tenantId: options.scope.tenantId,
    subject: Object.freeze({ ...options.scope.subject }),
  });
  const fetcher = options.fetchImpl ?? fetch,
    pending = new Set<AbortController>();
  let generation = 0;
  const clear = () => {
    generation++;
    for (const item of pending) item.abort();
    pending.clear();
  };
  const search = async (
    query: string,
    cursor: string | null,
    signal?: AbortSignal,
  ): Promise<SearchResponse> => {
    const request = validateSearchRequest({
      schemaVersion: 2,
      scope,
      query,
      cursor,
    });
    if (!request.ok) throw new SearchHttpError("CONTRACT_INVALID");
    const epoch = generation,
      c = new AbortController();
    pending.add(c);
    const abort = () => c.abort();
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) c.abort();
    try {
      const response = await fetcher(new URL("/api/v2/timeline/search", base), {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-timeline-csrf": options.csrfToken,
        },
        credentials: "same-origin",
        cache: "no-store",
        redirect: "error",
        body: JSON.stringify(request.value),
        signal: c.signal,
      });
      if (epoch !== generation || c.signal.aborted)
        throw new DOMException("Aborted", "AbortError");
      if (!response.ok)
        throw new SearchHttpError(
          response.status === 401
            ? "UNAUTHENTICATED"
            : response.status === 403
              ? "FORBIDDEN"
              : response.status === 504
                ? "TIMEOUT"
                : response.status === 429
                  ? "RATE_LIMITED"
                  : response.status === 410
                    ? "CURSOR_EXPIRED"
                    : "UNAVAILABLE",
        );
      if (
        !/^application\/json(?:\s*;|\s*$)/i.test(
          response.headers.get("content-type") ?? "",
        ) ||
        !response.body
      )
        throw new SearchHttpError("CONTRACT_INVALID");
      const length = response.headers.get("content-length");
      if (
        length !== null &&
        (!/^\d+$/.test(length) || Number(length) > 1048576)
      )
        throw new SearchHttpError("CONTRACT_INVALID");
      const reader = response.body.getReader(),
        chunks: Uint8Array[] = [];
      let size = 0;
      try {
        while (true) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > 1048576) {
            await reader.cancel();
            throw new SearchHttpError("CONTRACT_INVALID");
          }
          chunks.push(part.value);
        }
      } finally {
        reader.releaseLock();
      }
      if (epoch !== generation || c.signal.aborted)
        throw new DOMException("Aborted", "AbortError");
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.byteLength;
      }
      let raw: unknown;
      try {
        raw = JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        throw new SearchHttpError("CONTRACT_INVALID");
      }
      const parsed = validateSearchResponse(raw);
      if (!parsed.ok) throw new SearchHttpError("CONTRACT_INVALID");
      if (
        parsed.value.status === "ok" &&
        (!scopeEqual(parsed.value.scope, scope) ||
          parsed.value.accessVersion !== options.accessVersion)
      ) {
        clear();
        throw new SearchHttpError("FORBIDDEN");
      }
      return parsed.value;
    } finally {
      pending.delete(c);
      signal?.removeEventListener("abort", abort);
    }
  };
  return Object.freeze({ search, clear });
}
