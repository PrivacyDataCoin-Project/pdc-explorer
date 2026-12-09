import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
    classifyZmqTopic,
    parseChainMainHint,
    parseTxPoolAddHints,
    parseZmqFrame,
} from "./zmqDaemon.service.ts";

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

describe("parseChainMainHint", () => {
    it("maps first_height + ids to get_info-style tip height", () => {
        const hint = parseChainMainHint(
            JSON.stringify({
                first_height: 103459,
                first_prev_id: "aa",
                ids: ["bb", "cc"],
            })
        );
        assert.ok(hint);
        assert.equal(hint.firstHeight, 103459);
        assert.equal(hint.tipHeight, 103461);
        assert.equal(hint.tipHash, "cc");
        assert.equal(hint.ids.length, 2);
    });

    it("rejects empty ids", () => {
        assert.equal(parseChainMainHint('{"first_height":1,"ids":[]}'), null);
    });
});

describe("parseTxPoolAddHints", () => {
    it("keeps id/size/fee rows", () => {
        const rows = parseTxPoolAddHints(
            JSON.stringify([
                { id: "deadbeef", blob_size: 1200, fee: 1000000000 },
                { id: "", blob_size: 1, fee: 1 },
            ])
        );
        assert.equal(rows.length, 1);
        assert.equal(rows[0].id, "deadbeef");
        assert.equal(rows[0].blob_size, 1200);
        assert.equal(rows[0].fee, 1000000000);
    });
});
