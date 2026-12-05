"use strict";

const path = require("node:path");
const { before, afterEach } = require("node:test");
const { i18n } = require("@node-red/util");
const helper = require("node-red-node-test-helper");
const qs3 = require("../nodes/qs3.js");
const namespace = `${require("../package.json").name}/qs3`;

helper.init(require.resolve("node-red"));

before(async () => {
    i18n.init({ lang: "en-US" });
    await i18n.registerMessageCatalog(namespace, path.join(__dirname, "../nodes/locales"), "qs3.json");
});
afterEach(() => helper.unload());

function translate(key, options) {
    return i18n._(`${namespace}:${key}`, options);
}

async function loadFlow(operations, config = {}, credentials = {}) {
    const scope = operations.map(({ id }) => id);
    const nodes = [
        ...operations.map(operation => ({
            type: "qs3-s3", z: "tab", connection: "connection", wires: [["output"]], ...operation
        })),
        { id: "catch", type: "catch", z: "tab", scope, wires: [["errors"]] },
        { id: "complete", type: "complete", z: "tab", scope, wires: [["completed"]] },
        { id: "output", type: "helper", z: "tab" },
        { id: "errors", type: "helper", z: "tab" },
        { id: "completed", type: "helper", z: "tab" }
    ];
    const flow = [
        { id: "tab", type: "tab", label: "QS3 test" },
        { id: "connection", type: "qs3-config", region: "us-east-1", ...config },
        ...nodes.map((node, index) => ({ x: 100, y: 40 + 50 * index, ...node }))
    ];
    await helper.load(RED => qs3({ ...RED, _: translate }), flow, { connection: credentials });
}

function runNode(id, msg) {
    const output = helper.getNode("output");
    const errors = helper.getNode("errors");
    return new Promise((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => finish(reject, new Error(`${id} timed out`)), 20000);
        function finish(callback, value) {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            // Wait until Node-RED has finished dispatching all input listeners.
            queueMicrotask(() => {
                output.removeListener("input", onOutput);
                errors.removeListener("input", onError);
                callback(value);
            });
        }
        function onOutput(result) {
            finish(resolve, result);
        }
        function onError(result) {
            finish(reject, new Error(result.error.message));
        }
        output.on("input", onOutput);
        errors.on("input", onError);
        helper.getNode(id).receive(msg);
    });
}

module.exports = { helper, loadFlow, runNode, translate };
