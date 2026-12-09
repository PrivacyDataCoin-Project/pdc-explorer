import { EventEmitter } from "events";
import { log } from "../utils/utils";

export type ZmqTopic = "chain" | "txpool" | "unknown";

export interface ParsedZmqFrame {
    topic: string;
    kind: ZmqTopic;
    payload: string;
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

export const zmqEvents = new EventEmitter();

export type ZmqDaemonHandlers = {
    onChain?: (payload: string) => void | Promise<void>;
    onTxPool?: (payload: string) => void | Promise<void>;
};

let stopRequested = false;
let subscriberTask: Promise<void> | null = null;

function debounceAsync(fn: () => void | Promise<void>, waitMs: number) {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let running = false;
    let pending = false;

    const run = async () => {
        if (running) {
            pending = true;
            return;
        }
        running = true;
        try {
            await fn();
        } finally {
            running = false;
            if (pending) {
                pending = false;
                timer = setTimeout(() => {
                    void run();
                }, waitMs);
            }
        }
    };

    return () => {
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
            void run();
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
    const debounceMs = options.debounceMs ?? 250;
    const onChain = debounceAsync(async () => {
        if (handlers.onChain) await handlers.onChain("");
    }, debounceMs);
    const onTxPool = debounceAsync(async () => {
        if (handlers.onTxPool) await handlers.onTxPool("");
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
                        onChain();
                    } else if (parsed.kind === "txpool") {
                        log(`[zmq] recv txpool topic=${parsed.topic}`);
                        zmqEvents.emit("txpool", parsed.payload);
                        onTxPool();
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
