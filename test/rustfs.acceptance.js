"use strict";

const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");

const endpoint = process.env.QS3_RUSTFS_ENDPOINT;
const presignEndpoint = process.env.QS3_RUSTFS_PRESIGN_ENDPOINT || endpoint;
const region = process.env.QS3_RUSTFS_REGION || "us-east-1";
const bucket = process.env.QS3_RUSTFS_BUCKET;
if (!endpoint || !bucket) {
    throw new Error("Set QS3_RUSTFS_ENDPOINT and QS3_RUSTFS_BUCKET for your RustFS test instance");
}

const signingOrigin = new URL(presignEndpoint).origin;
const { loadFlow, runNode } = require("./flow.js");

function useLink(ticket, body, headers = ticket.headers) {
    assert.equal(new URL(ticket.url).origin, signingOrigin, "URL uses the configured signing endpoint");
    return fetch(ticket.url, {
        method: ticket.method,
        headers,
        body,
        redirect: "error",
        signal: AbortSignal.timeout(20000)
    });
}

async function put(ticket, bytes, headers) {
    const response = await useLink(ticket, bytes, headers);
    await response.body?.cancel();
    return response;
}

test("uploads through the configured RustFS signing endpoint and reads back via the S3 endpoint", { timeout: 180000 }, async () => {
    await loadFlow([
        { id: "get", operation: "GetObject" },
        { id: "delete", operation: "DeleteObject" },
        { id: "create", operation: "CreateMultipartUpload" },
        { id: "list", operation: "ListParts" },
        { id: "merge", operation: "CompleteMultipartUpload" },
        { id: "abort", operation: "AbortMultipartUpload" },
        { id: "sign-get", type: "qs3-presign", operation: "GetObject" },
        { id: "sign-put", type: "qs3-presign", operation: "PutObject" },
        { id: "sign-expiring", type: "qs3-presign", operation: "PutObject", expiresIn: 1 },
        { id: "sign-part", type: "qs3-presign", operation: "UploadPart" }
    ], { endpoint, presignEndpoint, region, addressingStyle: "path" });

    const prefix = `qs3-acceptance/${randomUUID()}`;
    const single = `${prefix}/单次 + upload.txt`;
    const expired = `${prefix}/expired.txt`;
    const multipart = `${prefix}/分片 upload.bin`;
    const abandoned = `${prefix}/abandoned.bin`;
    const sessions = new Map();
    const failures = [];

    async function command(node, Key, params) {
        const result = await runNode(node, { s3: { Bucket: bucket, Key, ...params } });
        return result.payload;
    }

    async function start(Key) {
        const { UploadId } = await command("create", Key, { ContentType: "application/octet-stream" });
        assert.ok(UploadId, "RustFS returned an UploadId");
        sessions.set(Key, UploadId);
        return UploadId;
    }

    async function uploadPart(Key, UploadId, PartNumber, bytes) {
        const ticket = await command("sign-part", Key, { UploadId, PartNumber });
        const response = await put(ticket, bytes);
        assert.ok(response.ok, `Part ${PartNumber} PUT returned HTTP ${response.status}`);
        const ETag = response.headers.get("etag");
        assert.ok(ETag, `Part ${PartNumber} returned an ETag`);
        return { PartNumber, ETag };
    }

    try {
        const bytes = Buffer.from("RustFS 单次直传\n");
        const singleTicket = await command("sign-put", single, { ContentType: "text/plain" });
        const mismatched = await put(singleTicket, bytes, { "Content-Type": "application/octet-stream" });
        assert.ok(mismatched.status >= 400 && mismatched.status < 500, `Wrong signed header returned HTTP ${mismatched.status}`);
        const uploaded = await put(singleTicket, bytes);
        assert.ok(uploaded.ok, `Single PUT returned HTTP ${uploaded.status}`);
        assert.deepEqual(await command("get", single), bytes);
        const download = await useLink(await command("sign-get", single));
        assert.ok(download.ok, `Presigned GET returned HTTP ${download.status}`);
        assert.deepEqual(Buffer.from(await download.arrayBuffer()), bytes);

        const expiredTicket = await command("sign-expiring", expired);
        await delay(2500);
        const expiredResponse = await put(expiredTicket, bytes);
        assert.ok(expiredResponse.status >= 400 && expiredResponse.status < 500, `Expired URL returned HTTP ${expiredResponse.status}`);

        const uploadId = await start(multipart);
        const original = Buffer.alloc(5 * 1024 * 1024, 1);
        const replacement = Buffer.alloc(original.length, 2);
        const last = Buffer.from("最后一片");
        const initialPart = await uploadPart(multipart, uploadId, 1, original);
        const firstPart = await uploadPart(multipart, uploadId, 1, replacement);
        assert.notEqual(firstPart.ETag, initialPart.ETag, "Reupload updates the part ETag");
        const lastPart = await uploadPart(multipart, uploadId, 2, last);
        const listed = await command("list", multipart, { UploadId: uploadId });
        assert.deepEqual(listed.Parts.map(part => part.PartNumber), [1, 2]);
        await command("merge", multipart, { UploadId: uploadId, MultipartUpload: { Parts: [firstPart, lastPart] } });
        sessions.delete(multipart);
        const merged = await command("get", multipart);
        assert.ok(merged.equals(Buffer.concat([replacement, last])), "Merged bytes match the latest uploads");

        const abandonedId = await start(abandoned);
        await uploadPart(abandoned, abandonedId, 1, last);
        await command("abort", abandoned, { UploadId: abandonedId });
        sessions.delete(abandoned);
        await assert.rejects(command("list", abandoned, { UploadId: abandonedId }), /does not exist|no.?such.?upload|not found|404/i);
    } catch (error) {
        failures.push(error);
    } finally {
        for (const [Key, UploadId] of sessions) {
            await command("abort", Key, { UploadId }).catch(error => failures.push(error));
        }
        for (const Key of [single, expired, multipart, abandoned]) {
            await command("delete", Key).catch(error => failures.push(error));
        }
    }
    if (failures.length === 1) {
        throw failures[0];
    }
    if (failures.length > 1) {
        throw new AggregateError(failures, "RustFS acceptance or test data cleanup failed");
    }
});
