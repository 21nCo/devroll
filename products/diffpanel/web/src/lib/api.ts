import type { ReviewDecision, ReviewDecisions, ReviewRequest } from "diffpanel";

/** One row of GET /api/reviews. */
export interface ReviewSummary {
  reviewId: string;
  revision: number;
  title: string;
  state: "open" | "submitted";
  createdAt: string;
  submittedAt: string | null;
  url: string;
  apiUrl: string;
}

export interface ReviewProgress {
  itemId: string;
  status: "working" | "applied";
  note: string | null;
}

export interface ReviewReply {
  id: number;
  itemId: string;
  text: string;
  createdAt: string;
}

/** GET /api/reviews/<reviewId>. */
export interface StoredReview {
  request: ReviewRequest;
  decisions: ReviewDecisions;
  progress: ReviewProgress[];
  replies: ReviewReply[];
  /** The last event recorded for this review; the event stream resumes after it. */
  cursor: number;
}

/** One message of the review's event stream. */
export type ReviewEvent = {
  sequence: number;
  reviewId: string;
  revision: number;
  createdAt: string;
} & (
  | { kind: "decided" | "changed"; itemId: string; decision: ReviewDecision }
  | { kind: "cleared"; itemId: string }
  | { kind: "refresh_requested"; itemId: string | null }
  | { kind: "submitted" | "reopened"; itemId: null }
  | ({ kind: "progress" } & ReviewProgress)
  | ({ kind: "reply" } & ReviewReply)
);

export type StreamStatus = "connecting" | "live" | "offline";

export class ApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ReviewClient {
  listReviews(): Promise<ReviewSummary[]>;
  /** The review, or null when the daemon has no review with this ID. */
  getReview(reviewId: string): Promise<StoredReview | null>;
  /** Streams the review's events after `cursor`. Returns a function that closes the stream. */
  watch(reviewId: string, cursor: number, handlers: {
    onevent: (event: ReviewEvent) => void;
    onstatus: (status: StreamStatus) => void;
  }): () => void;
}

/** The daemon's API path segment for a review ID: a raw colon marks the two dot-segment IDs. */
export function apiReviewSegment(reviewId: string): string {
  return reviewId === "." || reviewId === ".." ? `:${reviewId}` : encodeURIComponent(reviewId);
}

type EventSourceFactory = (url: string) => EventSource;

export function createReviewClient(
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  openEvents: EventSourceFactory = (url) => new EventSource(url),
): ReviewClient {
  async function getJson<T>(path: string, missing: "null" | "error"): Promise<T | null> {
    const response = await fetcher(path, { headers: { accept: "application/json" }, cache: "no-store" });
    if (response.status === 404 && missing === "null") return null;
    if (!response.ok) {
      let message = `Diffpanel answered ${response.status}`;
      try {
        const body = await response.json() as { error?: { message?: unknown } };
        if (typeof body.error?.message === "string") message = body.error.message;
      } catch {
        // Keep the status message when the body is not JSON.
      }
      throw new ApiError(response.status, message);
    }
    return await response.json() as T;
  }

  return {
    async listReviews() {
      // The daemon answers an empty library with an empty list, so a 404 here means the API is missing.
      return (await getJson<ReviewSummary[]>("/api/reviews", "error"))!;
    },
    getReview(reviewId) {
      return getJson<StoredReview>(`/api/reviews/${apiReviewSegment(reviewId)}`, "null");
    },
    watch(reviewId, cursor, { onevent, onstatus }) {
      const source = openEvents(`/api/reviews/${apiReviewSegment(reviewId)}/events?cursor=${cursor}`);
      onstatus("connecting");
      source.onopen = () => onstatus("live");
      // EventSource reconnects by itself with Last-Event-ID unless the daemon refused the stream.
      source.onerror = () => onstatus(source.readyState === 2 ? "offline" : "connecting");
      source.onmessage = (message: MessageEvent<string>) => {
        let event: ReviewEvent;
        try {
          event = JSON.parse(message.data) as ReviewEvent;
        } catch {
          return;
        }
        if (event && typeof event === "object" && event.reviewId === reviewId) onevent(event);
      };
      return () => source.close();
    },
  };
}
