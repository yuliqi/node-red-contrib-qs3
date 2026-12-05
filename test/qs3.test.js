"use strict";

const assert = require("node:assert/strict");
const { once } = require("node:events");
const { readFileSync } = require("node:fs");
const path = require("node:path");
const { test } = require("node:test");
const { setImmediate } = require("node:timers/promises");
const vm = require("node:vm");
const s3 = require("@aws-sdk/client-s3");
const { S3Client } = s3;
const { i18n } = require("@node-red/util");
const { helper, loadFlow, runNode, translate } = require("./flow.js");

const credentials = { accessKeyId: "example-key", secretAccessKey: "example-secret", sessionToken: "example-token" };
const endpoint = "http://s3.internal.test:9000";
const bucket = "qs3-test";
const key = "uploads/示例 +#?.txt ";
const presign = { type: "qs3-presign" };

function editorTypes(html) {
    const types = new Map();
    vm.runInNewContext(html.match(/<script type="text\/javascript">([\s\S]+?)<\/script>/)[1], {
        URL,
        RED: {
            nodes: { registerType: (name, type) => types.set(name, type) },
            validators: { regex: () => {}, typedInput: () => {} }
        }
    });
    return types;
}

test("loads all editor types with matching forms, help and credential definitions", async () => {
    const html = readFileSync(path.join(__dirname, "../nodes/qs3.html"), "utf8");
    const types = editorTypes(html);
    assert.deepEqual([...types.keys()], [
        "qs3-config", "qs3-s3", "qs3-presign", "qs3-presign-upload", "qs3-presign-download"
    ]);
    assert.equal(types.get("qs3-presign").category, "storage");
    for (const alias of ["qs3-presign-upload", "qs3-presign-download"]) {
        assert.equal(types.get(alias).category, "deprecated");
    }
    const addressing = html.match(/<select id="node-config-input-addressingStyle" required>([\s\S]+?)<\/select>/)[1];
    assert.deepEqual([...addressing.matchAll(/<option value="([^"]+)">([^<]+)<\/option>/g)].map(match => match.slice(1)), [
        ["automatic", "Automatic"], ["path", "Path-style"], ["virtual", "Virtual-hosted"]
    ]);
    for (const [type, definition] of types) {
        const form = html.match(new RegExp(`data-template-name="${type}">([\\s\\S]+?)<\\/script>`))[1];
        const prefix = definition.category === "config" ? "node-config-input-" : "node-input-";
        const editable = Object.keys(definition.defaults).filter(field => definition.defaults[field].value !== undefined);
        for (const field of [...editable, ...Object.keys(definition.credentials || {})]) {
            assert.match(form, new RegExp(`id="${prefix}${field}"`));
        }
        assert.match(html, new RegExp(`data-help-name="${type}"`));
    }
    await loadFlow([], { endpoint }, credentials);
    const config = helper.getNode("connection");
    const resolved = await config.getClient().config.credentials();
    for (const [field, value] of Object.entries(credentials)) {
        assert.equal(resolved[field], value);
        assert.equal(Object.hasOwn(config, field), false);
        assert.equal(helper.credentials.getDefinition("qs3-config")[field].type,
            types.get("qs3-config").credentials[field].type);
    }
    const saved = require("@node-red/runtime/lib/nodes").getFlows();
    for (const field of Object.keys(credentials)) {
        assert.equal(Object.hasOwn(saved.flows.find(node => node.id === "connection"), field), false);
    }
});

test("groups SDK operations and keeps the custom command entry", () => {
    const html = readFileSync(path.join(__dirname, "../nodes/qs3.html"), "utf8");
    const picker = html.match(/<select id="qs3-operation-select" required>([\s\S]+?)<\/select>/)[1];
    const groups = [...picker.matchAll(/<optgroup[^>]+qs3\.operationGroup\.([^"]+)"[^>]*>([\s\S]+?)<\/optgroup>/g)];
    assert.deepEqual(groups.map(([, group]) => group), ["buckets", "objects", "tags", "multipart"]);
    const operations = groups.flatMap(([, , contents]) =>
        [...contents.matchAll(/<option value="([^"]+)"/g)].map(([, operation]) => operation));
    assert.equal(operations.length, new Set(operations).size);
    assert.ok(operations.includes("DeleteObjects") && operations.includes("UploadPartCopy"));
    for (const operation of operations) {
        assert.equal(typeof s3[operation + "Command"]?.prototype?.resolveMiddleware, "function", operation);
    }
    assert.match(picker, /value="__custom__"/);
});

for (const addressingStyle of ["automatic", "path", "virtual"]) {
    test(`uses ${addressingStyle} addressing for API requests and presigned URLs`, async (t) => {
        await loadFlow([
            { id: "head", operation: "HeadObject" },
            { id: "sign", operation: "GetObject", ...presign }
        ], { endpoint, presignEndpoint: "https://download.example.test:9443", addressingStyle, bucket }, credentials);
        const client = helper.getNode("connection").getClient();
        const request = t.mock.method(client.config.requestHandler, "handle",
            async () => ({ response: { statusCode: 200, headers: {} } }));
        const input = { s3: { Key: key } };
        await runNode("head", input);
        const api = request.mock.calls[0].arguments[0];
        const ticket = new URL((await runNode("sign", input)).payload.url);
        const pathStyle = addressingStyle === "path";
        const prefix = pathStyle ? "" : bucket + ".";
        const pathname = pathStyle ? `/${bucket}/${key}` : `/${key}`;
        assert.equal(api.hostname, prefix + "s3.internal.test");
        assert.equal(decodeURIComponent(api.path), pathname);
        assert.equal(ticket.host, prefix + "download.example.test:9443");
        assert.equal(decodeURIComponent(ticket.pathname), pathname);

        const dotted = { s3: { Bucket: "with.dot", Key: key } };
        if (addressingStyle === "virtual") {
            await assert.rejects(runNode("sign", dotted), /Virtual-hosted addressing is unavailable/);
            const withoutBucket = client.config.endpointProvider({ Region: "us-east-1", Endpoint: endpoint });
            assert.equal(withoutBucket.url.hostname, "s3.internal.test");
        } else {
            const signed = new URL((await runNode("sign", dotted)).payload.url);
            assert.equal(signed.hostname, "download.example.test");
            assert.ok(signed.pathname.startsWith("/with.dot/"));
        }
    });
}

test("uses the explicit addressing option ahead of the legacy checkbox and rejects IP hosts in virtual mode", async () => {
    await loadFlow([{ id: "sign", ...presign }], {
        endpoint: "http://127.0.0.1:9000", addressingStyle: "virtual", forcePathStyle: true, bucket
    }, credentials);
    await assert.rejects(runNode("sign", { s3: { Key: key } }), /Virtual-hosted addressing is unavailable/);
});

test("routes invalid private CA contents to Catch without sending a request", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", () => assert.fail("Invalid CA reached the SDK"));
    await loadFlow([{ id: "head", operation: "HeadObject" }], {
        endpoint: "https://s3.example.test", bucket,
        caCertificate: "-----BEGIN CERTIFICATE-----\ninvalid\n-----END CERTIFICATE-----"
    }, credentials);

    await assert.rejects(runNode("head", { s3: { Key: key } }), /valid PEM-encoded CA certificates/);
    assert.equal(send.mock.callCount(), 0);
});

test("resolves Chinese forms, labels and errors while retaining English fallback", async (t) => {
    const html = readFileSync(path.join(__dirname, "../nodes/qs3.html"), "utf8");
    const zhHelp = readFileSync(path.join(__dirname, "../nodes/locales/zh-CN/qs3.html"), "utf8");
    const english = require("../nodes/locales/en-US/qs3.json");
    const chinese = require("../nodes/locales/zh-CN/qs3.json");
    for (const [, attribute] of html.matchAll(/data-i18n="([^"]+)"/g)) {
        const key = attribute.replace(/^\[[^\]]+\]/, "");
        for (const catalog of [english, chinese]) {
            assert.equal(typeof key.split(".").reduce((entry, field) => entry?.[field], catalog), "string", key);
        }
    }
    for (const [, type] of html.matchAll(/data-template-name="([^"]+)"/g)) {
        assert.match(zhHelp, new RegExp(`data-help-name="${type}"`));
    }

    const types = editorTypes(html);
    const s3Editor = types.get("qs3-s3");
    assert.equal(s3Editor.paletteLabel.call({ _: translate }), "QS3 S3");
    await i18n.i.changeLanguage("zh-CN");
    t.after(() => i18n.i.changeLanguage("en-US"));
    assert.equal(s3Editor.paletteLabel.call({ _: translate }), "QS3 存储操作");
    assert.equal(s3Editor.label.call({ _: translate, operation: "GetObject" }), "读取对象");
    assert.equal(s3Editor.label.call({ _: translate, operation: "GetBucketPolicy" }), "GetBucketPolicy");
    assert.equal(types.get("qs3-presign").label.call({ _: translate, operation: "UploadPart" }), "签发分片链接");
    assert.equal(translate("success"), "成功");

    await loadFlow([{ id: "sign", ...presign }], { endpoint: "ftp://s3.example.test" }, credentials);
    await assert.rejects(runNode("sign", { s3: { Bucket: bucket, Key: key } }), /S3 API 地址必须是 HTTP 或 HTTPS URL/);
    const statusKeys = helper.getNode("sign").status.getCalls().map(call => call.args[0].text);
    assert.deepEqual(statusKeys, ["working", "error"]);
    assert.deepEqual(statusKeys.map(value => translate(value)), ["处理中", "失败"]);
});

test("reuses one client per address and destroys each on flow close", async (t) => {
    const destroy = t.mock.method(S3Client.prototype, "destroy");
    await loadFlow([], { endpoint, presignEndpoint: "https://upload.example.test" }, credentials);
    const config = helper.getNode("connection");
    const apiClient = config.getClient();
    const signingClient = config.getClient(true);
    assert.notEqual(apiClient, signingClient);
    assert.equal(config.getClient(), apiClient);
    assert.equal(config.getClient(true), signingClient);
    assert.equal((await apiClient.config.endpoint()).hostname, "s3.internal.test");
    assert.equal((await signingClient.config.endpoint()).hostname, "upload.example.test");
    await helper.clearFlows();
    assert.deepEqual(destroy.mock.calls.map(call => call.this), [apiClient, signingClient]);
});

test("passes native AWS command parameters and keeps Node-RED message fields", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", async command => ({ name: command.constructor.name }));
    await loadFlow([
        { id: "put", operation: "PutObject" },
        { id: "list", operation: "ListBuckets" },
        { id: "complete-upload", operation: "CompleteMultipartUpload" }
    ], { endpoint }, credentials);

    const params = { Bucket: bucket, Key: key, Metadata: { name: "file" } };
    const completed = once(helper.getNode("completed"), "input");
    const sent = await runNode("put", { s3: params, payload: "hello", topic: "keep", operation: "DeleteObject" });
    assert.equal(sent.topic, "keep");
    assert.equal(sent.operation, "PutObject");
    assert.deepEqual(sent.payload, { name: "PutObjectCommand" });
    assert.deepEqual(sent.s3, params);
    assert.deepEqual(send.mock.calls[0].arguments[0].input, { ...params, Body: Buffer.from("hello") });
    assert.equal((await completed)[0].operation, "PutObject");

    await runNode("put", { s3: { ...params, Body: "" }, payload: "ignored" });
    assert.equal(send.mock.calls[1].arguments[0].input.Body, "");

    await runNode("list", {});
    assert.deepEqual(send.mock.calls[2].arguments[0].input, {});

    const completion = {
        Bucket: bucket, Key: key, UploadId: "sample-id", MultipartUpload: { Parts: [{ PartNumber: 1, ETag: '"abc"' }] }
    };
    await runNode("complete-upload", { s3: completion });
    assert.deepEqual(send.mock.calls[3].arguments[0].input, completion);
});

test("uses the shared bucket for object operations and presigning, with per-message overrides", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", async command => command.input);
    const overrideBucket = "qs3-other";
    await loadFlow([
        { id: "get", operation: "HeadObject" },
        { id: "list", operation: "ListBuckets" },
        { id: "put-url", operation: "PutObject", ...presign },
        { id: "part-url", operation: "UploadPart", ...presign }
    ], { endpoint, forcePathStyle: true, bucket: ` ${bucket} ` }, credentials);

    const object = { Key: key };
    const getResult = await runNode("get", { s3: object });
    assert.deepEqual(getResult.payload, { Key: key, Bucket: bucket });
    assert.deepEqual(getResult.s3, object);
    assert.deepEqual((await runNode("get", { s3: { ...object, Bucket: overrideBucket } })).payload,
        { Key: key, Bucket: overrideBucket });
    assert.deepEqual((await runNode("list", {})).payload, {});
    assert.equal(send.mock.callCount(), 3);

    const { payload: put } = await runNode("put-url", { s3: object });
    assert.equal(put.bucket, bucket);
    assert.equal(decodeURIComponent(new URL(put.url).pathname), `/${bucket}/${key}`);
    const partParams = { ...object, UploadId: "sample-id", PartNumber: 1 };
    assert.equal((await runNode("part-url", { s3: partParams })).payload.bucket, bucket);
    assert.equal((await runNode("part-url", { s3: { ...partParams, Bucket: overrideBucket } })).payload.bucket, overrideBucket);
    await assert.rejects(runNode("put-url", { s3: { ...object, Bucket: "" } }), /Bucket and Key/);
});

test("returns a Buffer and metadata for GetObject and delivers a stream failure to Catch once", async (t) => {
    const metadata = { ContentType: "text/plain", ContentLength: 3, ETag: '"abc"', Metadata: { name: "file" } };
    const transform = t.mock.fn(async () => Uint8Array.of(0, 23, 255));
    t.mock.method(S3Client.prototype, "send", async () => ({ Body: { transformToByteArray: transform }, ...metadata }));
    await loadFlow([{ id: "get", operation: "GetObject" }], { endpoint }, credentials);
    const input = { s3: { Bucket: bucket, Key: key }, topic: "keep" };
    const result = await runNode("get", input);
    assert.deepEqual(result.payload, Buffer.from([0, 23, 255]));
    assert.deepEqual(result.s3Metadata, { ...metadata, LastModified: undefined });

    transform.mock.mockImplementation(async () => { throw new Error("reading stream failed"); });
    const errors = [];
    helper.getNode("errors").on("input", msg => errors.push(msg));
    await assert.rejects(runNode("get", input), /reading stream failed/);
    await setImmediate();
    assert.equal(errors.length, 1);
    assert.equal(errors[0].topic, "keep");
    assert.equal(errors[0].error.source.id, "get");
});

test("presigns PUT with the public address, original key and only the configured headers", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", () => assert.fail("Presigning uploaded bytes"));
    await loadFlow([{ id: "put-url", operation: "PutObject", ...presign }],
        { endpoint, presignEndpoint: "https://upload.example.test:9443", forcePathStyle: true }, credentials);

    const { payload, topic } = await runNode("put-url", {
        topic: "keep", payload: "ignore", s3: { Bucket: bucket, Key: key, ContentType: "text/plain", Body: "ignore" }
    });
    const { url: signedUrl, ...fields } = payload;
    assert.deepEqual(fields, { method: "PUT", headers: { "Content-Type": "text/plain" }, bucket, key, expiresIn: 900 });
    assert.equal(topic, "keep");
    const url = new URL(signedUrl);
    assert.equal(url.origin, "https://upload.example.test:9443");
    assert.equal(decodeURIComponent(url.pathname), `/${bucket}/${key}`);
    assert.equal(url.searchParams.get("X-Amz-Algorithm"), "AWS4-HMAC-SHA256");
    assert.equal(url.searchParams.get("X-Amz-Expires"), "900");
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "content-type;host");
    assert.equal(url.searchParams.get("X-Amz-Security-Token"), credentials.sessionToken);
    assert.equal(url.searchParams.get("X-Amz-Content-Sha256"), "UNSIGNED-PAYLOAD");
    assert.ok(![...url.searchParams.keys()].some(name => name.includes("checksum")));

    const withoutType = await runNode("put-url", { s3: { Bucket: bucket, Key: key } });
    assert.deepEqual(withoutType.payload.headers, {});
    assert.equal(new URL(withoutType.payload.url).searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.equal(send.mock.callCount(), 0);
});

test("presigns a multipart part using the shared endpoint, exact upload ID and boundary values", async () => {
    await loadFlow([{ id: "part-url", operation: "UploadPart", expiresIn: "604800", ...presign }],
        { endpoint, forcePathStyle: true }, credentials);
    const config = helper.getNode("connection");
    assert.equal(config.getClient(), config.getClient(true));
    const uploadId = "part-id+/=";
    const { payload } = await runNode("part-url", { s3: { Bucket: bucket, Key: key, UploadId: uploadId, PartNumber: 10000 } });
    const { url: signedUrl, ...fields } = payload;
    assert.deepEqual(fields, { method: "PUT", headers: {}, bucket, key, expiresIn: 604800, uploadId, partNumber: 10000 });
    const url = new URL(signedUrl);
    assert.equal(url.origin, endpoint);
    assert.equal(url.searchParams.get("partNumber"), "10000");
    assert.equal(url.searchParams.get("uploadId"), uploadId);
    assert.equal(url.searchParams.get("X-Amz-Expires"), "604800");
    assert.equal(url.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.ok(![...url.searchParams.keys()].some(name => name.includes("checksum")));
});

test("reports invalid inputs and an SDK failure without sending a successful result", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", async () => { throw new Error("S3 request failed"); });
    await loadFlow([
        { id: "put-url", operation: "PutObject", ...presign },
        { id: "part-url", operation: "UploadPart", ...presign },
        { id: "bad-expiry", expiresIn: 604801, ...presign },
        { id: "missing-config", connection: "missing", ...presign },
        { id: "unknown", operation: "DoesNotExist" },
        { id: "get", operation: "GetObject" }
    ], { endpoint }, credentials);
    const basic = { Bucket: bucket, Key: key };
    const complete = { ...basic, UploadId: "part-id", PartNumber: 1 };
    const errors = [];
    helper.getNode("errors").on("input", msg => errors.push(msg));
    const sent = t.mock.fn();
    helper.getNode("output").on("input", sent);

    await assert.rejects(runNode("put-url", { s3: [] }), /s3 must be an object/);
    await assert.rejects(runNode("put-url", { s3: { Bucket: bucket } }), /Bucket and Key/);
    await assert.rejects(runNode("put-url", { s3: { ...basic, ContentType: "text/plain\r\nX:1" } }), /Content-Type/);
    await assert.rejects(runNode("part-url", { s3: { ...basic, PartNumber: 1 } }), /UploadId/);
    for (const PartNumber of [0, 10001, 1.5, "1"]) {
        await assert.rejects(runNode("part-url", { s3: { ...complete, PartNumber } }), /PartNumber/);
    }
    await assert.rejects(runNode("bad-expiry", { s3: basic }), /Expiration/);
    await assert.rejects(runNode("missing-config", { s3: basic }), /Select a QS3 configuration/);
    await assert.rejects(runNode("unknown", { s3: basic }), /supported S3 command/);
    await assert.rejects(runNode("get", { s3: basic }), /S3 request failed/);
    await setImmediate();
    assert.equal(errors.length, 12);
    assert.equal(sent.mock.callCount(), 0);
    assert.equal(send.mock.callCount(), 1);
});

test("resolves visible editor fields with message overrides and a connection bucket fallback", async (t) => {
    t.mock.method(S3Client.prototype, "send", async command => command.input);
    await loadFlow([
        { id: "list", operation: "ListBuckets", bucket: "unused", key: "unused" },
        { id: "put", operation: "PutObject", bucket: "editor-bucket",
            key: "msg.upload.items[0].key", keyType: "msg", contentType: "text/plain",
            partNumber: "invalid", uploadId: "must not be passed" },
        { id: "list-objects", operation: "ListObjectsV2", bucket: "upload.bucket", bucketType: "msg", prefix: "folder/" },
        { id: "custom", operation: "GetBucketPolicy", bucket: "unused", key: "unused" },
        { id: "part", operation: "UploadPart", ...presign, key, uploadId: "upload-id", partNumber: "3", partNumberType: "num" },
        { id: "part-from-msg", operation: "UploadPart", ...presign, key, uploadId: "upload-id",
            partNumber: "part.number", partNumberType: "msg" }
    ], { endpoint, bucket, forcePathStyle: true }, credentials);
    assert.deepEqual((await runNode("list", {})).payload, {});
    assert.deepEqual((await runNode("list-objects", {})).payload, { Bucket: bucket, Prefix: "folder/" });
    assert.deepEqual((await runNode("list-objects", { upload: { bucket: "from-message" } })).payload,
        { Bucket: "from-message", Prefix: "folder/" });
    assert.deepEqual((await runNode("custom", {})).payload, { Bucket: bucket });
    const input = { upload: { items: [{ key }] }, payload: "contents" };
    assert.deepEqual((await runNode("put", input)).payload,
        { Bucket: "editor-bucket", Key: key, ContentType: "text/plain", Body: Buffer.from("contents") });
    const s3 = { Bucket: "override", Key: "override", Body: "" };
    const overridden = await runNode("put", { ...input, s3 });
    assert.deepEqual(overridden.payload, { ...s3, ContentType: "text/plain" });
    assert.deepEqual(overridden.s3, s3);
    assert.equal((await runNode("part", {})).payload.partNumber, 3);
    assert.equal((await runNode("part-from-msg", { part: { number: 4 } })).payload.partNumber, 4);
    await assert.rejects(runNode("part-from-msg", { part: { number: "4" } }), /PartNumber/);
});

test("accepts the legacy message field and prefers msg.s3 as a whole", async (t) => {
    t.mock.method(S3Client.prototype, "send", async command => command.input);
    await loadFlow([
        { id: "head", operation: "HeadObject" },
        { id: "sign", ...presign, operation: "GetObject" }
    ], { endpoint, bucket, forcePathStyle: true }, credentials);

    const legacy = { Bucket: "legacy-bucket", Key: "legacy-key" };
    const head = await runNode("head", { s3Params: legacy });
    assert.deepEqual(head.payload, legacy);
    assert.deepEqual(head.s3Params, legacy);
    assert.equal((await runNode("sign", { s3Params: legacy })).payload.key, legacy.Key);

    const s3 = { Key: key };
    const selected = await runNode("head", { s3, s3Params: legacy });
    assert.deepEqual(selected.payload, { Key: key, Bucket: bucket });
    assert.deepEqual(selected.s3, s3);
    assert.deepEqual(selected.s3Params, legacy);
    assert.equal((await runNode("sign", { s3, s3Params: [] })).payload.bucket, bucket);
    await assert.rejects(runNode("sign", { s3: null, s3Params: legacy }), /msg\.s3 must be an object/);
    await assert.rejects(runNode("head", { s3Params: [] }), /msg\.s3Params must be an object/);
});

test("signs an exact object key for GET using the signing endpoint and the selected expiry", async (t) => {
    const send = t.mock.method(S3Client.prototype, "send", () => assert.fail("Signing should not fetch an object"));
    await loadFlow([{
        id: "download", ...presign, operation: "GetObject", key, expiresIn: "60",
        contentType: "ignored", uploadId: "ignored", partNumber: "invalid"
    }],
        { endpoint, bucket, presignEndpoint: "https://download.example.test:9443", forcePathStyle: true }, credentials);
    const { operation, payload, topic } = await runNode("download", { topic: "keep" });
    assert.equal(operation, "GetObject");
    assert.equal(topic, "keep");
    const { url, ...fields } = payload;
    assert.deepEqual(fields, { method: "GET", headers: {}, expiresIn: 60, bucket, key });
    const signed = new URL(url);
    assert.equal(signed.origin, "https://download.example.test:9443");
    assert.equal(decodeURIComponent(signed.pathname), `/${bucket}/${key}`);
    assert.equal(signed.searchParams.get("X-Amz-Expires"), "60");
    assert.equal(signed.searchParams.get("X-Amz-SignedHeaders"), "host");
    assert.ok(signed.searchParams.get("X-Amz-Signature"));
    await assert.rejects(runNode("download", { s3: { Key: "" } }), /Bucket and Key/);
    assert.equal(send.mock.callCount(), 0);
});

test("keeps the legacy signing node operations and output shape", async () => {
    await loadFlow([
        { id: "upload", type: "qs3-presign-upload", key, contentType: "text/plain" },
        { id: "part", type: "qs3-presign-upload", operation: "UploadPart", key, uploadId: "part-id", partNumber: "2" },
        { id: "get", type: "qs3-presign-download", key, expiresIn: 60 },
        { id: "invalid-legacy", type: "qs3-presign-upload", operation: "GetObject", key },
        { id: "invalid-unified", ...presign, operation: "DeleteObject", key }
    ], { endpoint, bucket, forcePathStyle: true }, credentials);
    const upload = await runNode("upload", {});
    assert.equal(upload.operation, "PutObject");
    assert.deepEqual(upload.payload.headers, { "Content-Type": "text/plain" });
    const part = await runNode("part", {});
    assert.equal(part.operation, "UploadPart");
    assert.equal(part.payload.method, "PUT");
    assert.equal(part.payload.uploadId, "part-id");
    assert.equal(part.payload.partNumber, 2);
    const download = await runNode("get", {});
    assert.equal(download.operation, "GetObject");
    assert.equal(download.payload.method, "GET");
    assert.equal(download.payload.expiresIn, 60);
    await assert.rejects(runNode("invalid-legacy", {}), /PutObject, UploadPart/);
    await assert.rejects(runNode("invalid-unified", {}), /GetObject, PutObject, UploadPart/);
});

test("routes unsupported saved connection settings to Catch", async () => {
    await loadFlow([{ id: "sign", ...presign, key }], {
        configname: "Old connection", endpoint: "stored.path", endpointType: "msg", forcepathstyle: false, bucket
    }, credentials);
    await assert.rejects(runNode("sign", {}), /connection configuration is unsupported/);
});
