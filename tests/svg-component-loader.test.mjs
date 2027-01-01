import assert from "node:assert/strict";
import { createRequire } from "node:module";
import test from "node:test";

const loader = createRequire(import.meta.url)("../config/svg-component-loader.cjs");

function compileSvg(source) {
    return new Promise((resolve, reject) => {
        loader.call({
            resourcePath: "/sample.svg",
            sourceMap: true,
            async() {
                return (error, code, map) => error ? reject(error) : resolve({ code, map });
            },
        }, source);
    });
}

test("SVG loader preserves the viewBox and forwards component props", async () => {
    const { code, map } = await compileSvg('<svg viewBox="0 0 25 20"><path d="M0 0"/></svg>');
    assert.match(code, /viewBox: "0 0 25 20"/);
    assert.match(code, /props/);
    assert.ok(map);
});

test("SVG loader reports invalid SVG", async () => {
    await assert.rejects(compileSvg("<svg><path></svg>"));
});
