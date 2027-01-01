import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { mapDaemonBlockDetails } from "./daemonBlockDetails.ts";

describe("daemon block details", () => {
    it("preserves difficulty and base reward for PoW and PoS fallback blocks", () => {
        const pow = mapDaemonBlockDetails({
            height: 136395,
            type: 1,
            timestamp: 1798833373,
            actual_timestamp: 1798833300,
            difficulty: "89851362",
            base_reward: "1000000000000",
        });
        const pos = mapDaemonBlockDetails({
            height: 136391,
            type: 0,
            timestamp: 1798833300,
            actual_timestamp: 1798833280,
            difficulty: "31100543090241973936",
            base_reward: "1000000000000",
        });

        assert.equal(pow.difficulty, "89851362");
        assert.equal(pow.base_reward, "1000000000000");
        assert.equal(pos.difficulty, "31100543090241973936");
        assert.equal(pos.base_reward, "1000000000000");
        assert.equal(pos.timestamp, 1798833280);
    });
});
