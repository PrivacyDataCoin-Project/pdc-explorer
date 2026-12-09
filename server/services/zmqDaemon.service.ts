import { EventEmitter } from "events";
import { log } from "../utils/utils";

export type ZmqTopic = "chain" | "txpool" | "unknown";

export interface ParsedZmqFrame {
    topic: string;
    kind: ZmqTopic;
    payload: string;
}

export interface ChainMainHint {
    firstHeight: number;
    /** get_info-style height (next height / block count). */
    tipHeight: number;
    tipHash: string;
    ids: string[];
}

export interface TxPoolAddHint {
    id: string;
    blob_size: number;
    fee: number;
}

/**
 * PDC PUB frames are a single string: `topic-name:JSON` (split on first colon).
 * See PrivacyDataCoin-Project/PDC docs/ZMQ.md.
 */
export function parseZmqFrame(raw: string): ParsedZmqFrame {
    const text = String(raw ?? "");
    const idx = text.indexOf(":");
    if (idx <= 0) {
        return { topic: "", kind: "unknown", payload: text };
    }
    const topic = text.slice(0, idx);
    const payload = text.slice(idx + 1);
    let kind: ZmqTopic = "unknown";
    if (topic.startsWith("json-minimal-chain_main") || topic.startsWith("json-full-chain_main")) {
        kind = "chain";
    } else if (topic.startsWith("json-minimal-txpool_add") || topic.startsWith("json-full-txpool_add")) {
        kind = "txpool";
    }
    return { topic, kind, payload };
}

export function classifyZmqTopic(topic: string): ZmqTopic {
    return parseZmqFrame(`${topic}:{}`).kind;
}

/** Parse json-minimal-chain_main JSON into an optimistic tip hint. */
export function parseChainMainHint(payload: string): ChainMainHint | null {
    try {
        const data = JSON.parse(payload);
        const ids = Array.isArray(data?.ids)
            ? data.ids.filter((id: unknown) => typeof id === "string" && id.length > 0)
            : [];
        const firstHeight = Number(data?.first_height);
        if (!ids.length || !Number.isFinite(firstHeight) || firstHeight < 0) return null;
        return {
            firstHeight,
            tipHeight: firstHeight + ids.length,
            tipHash: ids[ids.length - 1],
            ids,
        };
    } catch {
        return null;
    }
}

/** Parse json-minimal-txpool_add JSON array. */
export function parseTxPoolAddHints(payload: string): TxPoolAddHint[] {
    try {
        const data = JSON.parse(payload);
        if (!Array.isArray(data)) return [];
        const out: TxPoolAddHint[] = [];
        for (const item of data) {
            const id = typeof item?.id === "string" ? item.id : "";
            if (!id) continue;
            const blob_size = Number(item?.blob_size);
            const fee = Number(item?.fee);
            out.push({
                id,
                blob_size: Number.isFinite(blob_size) ? blob_size : 0,
                fee: Number.isFinite(fee) ? fee : 0,
            });
        }
        return out;
    } catch {
        return [];
    }
}

export const zmqEvents = new EventEmitter();

export type ZmqDaemonHandlers = {
    onChain?: (payload: string) => void | Promise<void>;
    onTxPool?: (payload: string) => void | Promise<void>;
};

let stopRequested = false;
let subscriberTask: Promise<void> | null = null;

function debounceAsync<T>(fn: (arg: T) => void | Promise<void>, waitMs: number) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let pending: T | undefined;
    let hasPending = false;
    let latest: T;

    const run = async (arg: T) => {
        if (running) {
            pending = arg;
            hasPending = true;
            return;
        }
        running = true;
        try {
            await fn(arg);
        } finally {
            running = false;
            if (hasPending) {
                hasPending = false;
                const next = pending as T;
                timer = setTimeout(() => {
                    void run(next);
                }, waitMs);
            }
        }
    };

    return (arg: T) => {
        latest = arg;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            void run(latest);
        }, waitMs);
    };
}

/**
 * Subscribe to pdcd PUB notifications. Best-effort: reconnects on failure.
 * Callers must still reconcile via HTTP RPC periodically.
 */
export async function startZmqDaemonSubscriber(
    endpoint: string,
    handlers: ZmqDaemonHandlers = {},
    options: { debounceMs?: number } = {}
) {
    if (!endpoint) {
        log("[zmq] ZMQ_PUB_ENDPOINT empty — subscriber disabled");
        return;
    }
    if (subscriberTask) {
        log("[zmq] subscriber already running");
        return;
    }

    stopRequested = false;
    const debounceMs = options.debounceMs ?? 50;
    const onChain = debounceAsync(async (payload: string) => {
        if (handlers.onChain) await handlers.onChain(payload);
    }, debounceMs);
    const onTxPool = debounceAsync(async (payload: string) => {
        if (handlers.onTxPool) await handlers.onTxPool(payload);
    }, debounceMs);

    subscriberTask = (async () => {
        // Dynamic import so builds without native zeromq still load when ZMQ is off.
        const zmq = await import("zeromq");
        while (!stopRequested) {
            const sock = new zmq.Subscriber();
            try {
                sock.connect(endpoint);
                sock.subscribe("json-minimal-chain_main");
                sock.subscribe("json-minimal-txpool_add");
                sock.subscribe("json-full-chain_main");
                sock.subscribe("json-full-txpool_add");
                log(`[zmq] subscribed to ${endpoint}`);

                for await (const frames of sock) {
                    if (stopRequested) break;
                    // PDC publishes a single frame: `topic:JSON` (docs/ZMQ.md).
                    const parts = Array.isArray(frames) ? frames : [frames];
                    const raw = parts
                        .map((part) => Buffer.from(part as Uint8Array).toString("utf8"))
                        .join("");
                    const parsed = parseZmqFrame(raw);
                    if (parsed.kind === "chain") {
                        log(`[zmq] recv chain topic=${parsed.topic}`);
                        zmqEvents.emit("chain", parsed.payload);
                        onChain(parsed.payload);
                    } else if (parsed.kind === "txpool") {
                        log(`[zmq] recv txpool topic=${parsed.topic}`);
                        zmqEvents.emit("txpool", parsed.payload);
                        onTxPool(parsed.payload);
                    } else {
                        log(`[zmq] recv ignored topic=${parsed.topic || "?"}`);
                    }
                }
            } catch (error) {
                log(`[zmq] subscriber error: ${error instanceof Error ? error.message : String(error)}`);
            } finally {
                try {
                    sock.close();
                } catch {
                    // ignore
                }
            }
            if (stopRequested) break;
            await new Promise((r) => setTimeout(r, 2000));
            log(`[zmq] reconnecting to ${endpoint}`);
        }
    })();

    subscriberTask.catch((error) => {
        log(`[zmq] subscriber task failed: ${error instanceof Error ? error.message : String(error)}`);
        subscriberTask = null;
    });
}

export function stopZmqDaemonSubscriber() {
    stopRequested = true;
    subscriberTask = null;
}

export function isZmqSubscriberActive() {
    return subscriberTask != null && !stopRequested;
}
