import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { classifyZmqTopic, parseZmqFrame } from "./zmqDaemon.service.ts";

describe("parseZmqFrame", () => {
    it("parses minimal chain_main topic and JSON payload", () => {
        const raw = 'json-minimal-chain_main:{"first_height":103456,"first_prev_id":"ab","ids":["cd"]}';
        const parsed = parseZmqFrame(raw);
        assert.equal(parsed.kind, "chain");
        assert.equal(parsed.topic, "json-minimal-chain_main");
        assert.equal(parsed.payload.startsWith("{"), true);
        assert.equal(JSON.parse(parsed.payload).first_height, 103456);
    });

    it("parses minimal txpool_add array payload", () => {
        const raw = 'json-minimal-txpool_add:[{"id":"aa","blob_size":12,"fee":1000}]';
        const parsed = parseZmqFrame(raw);
        assert.equal(parsed.kind, "txpool");
        assert.equal(JSON.parse(parsed.payload)[0].id, "aa");
    });

    it("classifies full topics", () => {
        assert.equal(classifyZmqTopic("json-full-chain_main"), "chain");
        assert.equal(classifyZmqTopic("json-full-txpool_add"), "txpool");
        assert.equal(classifyZmqTopic("json-full-miner_data"), "unknown");
    });

    it("handles missing colon as unknown", () => {
        const parsed = parseZmqFrame("not-a-frame");
        assert.equal(parsed.kind, "unknown");
    });
});
