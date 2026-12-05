"use strict";

const { X509Certificate } = require("node:crypto");
const { validateHeaderValue } = require("node:http");
const tls = require("node:tls");
const s3 = require("@aws-sdk/client-s3");
const { getSignedUrl } = require("@aws-sdk/s3-request-presigner");

const commands = new Map(
    Object.entries(s3)
        .filter(([name, Command]) => name.endsWith("Command") && typeof Command?.prototype?.resolveMiddleware === "function")
        .map(([name, Command]) => [name.slice(0, -"Command".length), Command])
);

const credentials = {
    accessKeyId: { type: "text" },
    secretAccessKey: { type: "password" },
    sessionToken: { type: "password" }
};

const uploadSigningOperations = ["PutObject", "UploadPart"];
const signingOperations = ["GetObject", ...uploadSigningOperations];
const addressingStyles = ["automatic", "path", "virtual"];

const legacyConnectionFields = [
    "configname", "regionType", "endpointType", "forcepathstyle", "skiptlsverify",
    "useIamRole", "accessKeyIdType", "secretAccessKeyType"
];

// Match the fields shown for each operation in the editor.
const operationFields = new Map([
    ["ListObjectsV2", ["Bucket", "Prefix"]],
    ["GetObject", ["Bucket", "Key"]],
    ["HeadObject", ["Bucket", "Key"]],
    ["PutObject", ["Bucket", "Key", "ContentType"]],
    ["CopyObject", ["Bucket", "Key", "CopySource"]],
    ["DeleteObject", ["Bucket", "Key"]],
    ["CreateMultipartUpload", ["Bucket", "Key", "ContentType"]],
    ["UploadPart", ["Bucket", "Key", "UploadId", "PartNumber"]],
    ["ListParts", ["Bucket", "Key", "UploadId"]],
    ["CompleteMultipartUpload", ["Bucket", "Key", "UploadId"]],
    ["AbortMultipartUpload", ["Bucket", "Key", "UploadId"]]
]);

function endpointUrl(value, field, translate) {
    if (value === undefined || value === "") {
        return undefined;
    }
    const url = typeof value === "string" && URL.canParse(value) ? new URL(value) : null;
    if (!url || !["http:", "https:"].includes(url.protocol) ||
        url.username || url.password || url.href.includes("?") || url.href.includes("#")) {
        throw new Error(translate("qs3.errors.invalidEndpoint", { field: translate(field) }));
    }
    return url.href;
}

function privateCaRequestHandler(value, translate) {
    if (value === undefined || (typeof value === "string" && !value.trim())) {
        return undefined;
    }
    const certificateBlock = /-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----/g;
    const certificates = typeof value === "string" ? value.match(certificateBlock) : null;
    if (certificates && !value.replace(certificateBlock, "").trim()) {
        try {
            if (certificates.every(pem => new X509Certificate(pem).ca)) {
                const trusted = tls.getCACertificates?.("default") ?? tls.rootCertificates;
                return { httpsAgent: { ca: [...trusted, ...certificates], rejectUnauthorized: true } };
            }
        } catch {
            // Report invalid certificate data without echoing the supplied PEM.
        }
    }
    throw new Error(translate("qs3.errors.invalidCa"));
}

function requireVirtualHostedAddressing(client, translate) {
    const resolveEndpoint = client.config.endpointProvider;
    client.config.endpointProvider = (params, context) => {
        const { Bucket, ForcePathStyle } = params;
        const hasBucket = typeof Bucket === "string" && Bucket.length > 0;
        if (hasBucket && ForcePathStyle) {
            throw new Error(translate("qs3.errors.virtualHostedUnavailable"));
        }
        const resolved = resolveEndpoint(params, context);
        // Access point ARNs use a hostname derived by the SDK from the access point and account.
        if (hasBucket && !Bucket.startsWith("arn:") && !resolved.url.hostname.startsWith(Bucket + ".")) {
            throw new Error(translate("qs3.errors.virtualHostedUnavailable"));
        }
        return resolved;
    };
}

function clientCredentials(translate, { accessKeyId, secretAccessKey, sessionToken } = {}) {
    if (!accessKeyId && !secretAccessKey && !sessionToken) {
        return undefined;
    }
    if (!accessKeyId || !secretAccessKey) {
        throw new Error(translate("qs3.errors.missingCredentials"));
    }
    return { accessKeyId, secretAccessKey, sessionToken: sessionToken || undefined };
}

function messageParams(RED, config, operation, msg, defaultBucket) {
    const field = msg.s3 === undefined ? "s3Params" : "s3";
    const input = msg[field];
    if (input !== undefined && Object.prototype.toString.call(input) !== "[object Object]") {
        throw new Error(RED._("qs3.errors.invalidParams", { field: "msg." + field }));
    }
    const params = { ...input };
    for (const field of operationFields.get(operation) || []) {
        const property = field[0].toLowerCase() + field.slice(1);
        const value = config[property];
        if (params[field] !== undefined || value === "" || value === undefined) {
            continue;
        }
        const type = config[property + "Type"] ?? (field === "PartNumber" ? "num" : "str");
        if (type === "msg" && typeof value === "string") {
            const path = RED.util.normalisePropertyExpression(value.replace(/^msg\./, ""), msg);
            const resolved = path.reduce((parent, part) => parent?.[part], msg);
            if (resolved !== undefined) {
                params[field] = resolved;
            }
        } else if (type === "num" && field === "PartNumber" && /^\d+$/.test(String(value).trim())) {
            params[field] = Number(value);
        } else if (type === "str" && field !== "PartNumber" && typeof value === "string") {
            params[field] = value;
        } else {
            throw new Error(RED._("qs3.errors.invalidParameterSource", { field }));
        }
        if (field === "PartNumber" && params[field] !== undefined) {
            validatePartNumber(params[field], RED._);
        }
    }
    if (params.Bucket === undefined && defaultBucket) {
        params.Bucket = defaultBucket;
    }
    return params;
}

function handleInput(node, connection, execute, translate) {
    node.on("input", async (msg, send, done) => {
        try {
            if (!connection) {
                throw new Error(translate("qs3.errors.missingConnection"));
            }
            node.status({ fill: "blue", shape: "dot", text: "working" });
            await execute(msg, connection);
            node.status({ fill: "green", shape: "dot", text: "success" });
            send(msg);
        } catch (error) {
            node.status({ fill: "red", shape: "ring", text: "error" });
            done(error);
            return;
        }
        done();
    });
}

function expiration(value, translate) {
    if (value === undefined) {
        return 900;
    }
    if (typeof value === "string" && /^\d+$/.test(value.trim())) {
        value = Number(value);
    }
    if (!Number.isInteger(value) || value < 1 || value > 604800) {
        throw new Error(translate("qs3.errors.invalidExpiration"));
    }
    return value;
}

function validatePartNumber(value, translate) {
    if (!Number.isInteger(value) || value < 1 || value > 10000) {
        throw new Error(translate("qs3.errors.invalidPartNumber"));
    }
}

function signingRequest(operation, params, translate) {
    const { Bucket, Key, ContentType, UploadId, PartNumber } = params;
    if (typeof Bucket !== "string" || !Bucket.trim() || typeof Key !== "string" || !Key.length) {
        throw new Error(translate("qs3.errors.invalidBucketOrKey"));
    }

    const result = { method: operation === "GetObject" ? "GET" : "PUT", headers: {}, bucket: Bucket, key: Key };
    if (operation === "GetObject") {
        return { command: new s3.GetObjectCommand({ Bucket, Key }), result };
    }
    if (operation === "UploadPart") {
        if (typeof UploadId !== "string" || !UploadId.trim()) {
            throw new Error(translate("qs3.errors.invalidUploadId"));
        }
        validatePartNumber(PartNumber, translate);
        result.uploadId = UploadId;
        result.partNumber = PartNumber;
        return { command: new s3.UploadPartCommand({ Bucket, Key, UploadId, PartNumber }), result };
    }

    const input = { Bucket, Key };
    if (ContentType !== undefined) {
        if (typeof ContentType !== "string" || !ContentType.trim()) {
            throw new Error(translate("qs3.errors.invalidContentType"));
        }
        validateHeaderValue("Content-Type", ContentType);
        input.ContentType = ContentType.trim();
        result.headers["Content-Type"] = input.ContentType;
    }
    return { command: new s3.PutObjectCommand(input), result };
}

module.exports = function (RED) {
    function Qs3Config(config) {
        RED.nodes.createNode(this, config);
        const clients = new Map();
        const legacy = legacyConnectionFields.some(field => config[field] !== undefined);
        const addressingStyle = config.addressingStyle === undefined
            ? (config.forcePathStyle === true || config.forcePathStyle === "true" ? "path" : "automatic")
            : config.addressingStyle;
        const skipTlsVerify = config.skipTlsVerify === true || config.skipTlsVerify === "true";
        this.bucket = typeof config.bucket === "string" ? config.bucket.trim() : "";

        this.getClient = (signing = false) => {
            if (legacy) {
                throw new Error(RED._("qs3.errors.legacyConnection"));
            }
            if (!addressingStyles.includes(addressingStyle)) {
                throw new Error(RED._("qs3.errors.invalidAddressingStyle"));
            }
            const endpoint = signing && config.presignEndpoint
                ? endpointUrl(config.presignEndpoint, "qs3.label.presignEndpoint", RED._)
                : endpointUrl(config.endpoint, "qs3.label.endpoint", RED._);
            if (!clients.has(endpoint)) {
                const region = config.region ?? "us-east-1";
                if (typeof region !== "string" || !region.trim()) {
                    throw new Error(RED._("qs3.errors.missingRegion"));
                }
                const client = new s3.S3Client({
                    region: region.trim(),
                    endpoint,
                    forcePathStyle: addressingStyle === "path",
                    credentials: clientCredentials(RED._, this.credentials),
                    requestHandler: skipTlsVerify
                        ? { httpsAgent: { rejectUnauthorized: false } }
                        : privateCaRequestHandler(config.caCertificate, RED._),
                    requestChecksumCalculation: "WHEN_REQUIRED"
                });
                if (addressingStyle === "virtual") {
                    requireVirtualHostedAddressing(client, RED._);
                }
                clients.set(endpoint, client);
            }
            return clients.get(endpoint);
        };

        this.on("close", () => {
            for (const client of clients.values()) {
                client.destroy();
            }
            clients.clear();
        });
    }

    function Qs3Operation(config) {
        RED.nodes.createNode(this, config);
        const operation = config.operation ?? "ListBuckets";
        const Command = commands.get(operation);
        const acceptsBucket = Command && Object.hasOwn(Command.getEndpointParameterInstructions(), "Bucket");
        handleInput(this, RED.nodes.getNode(config.connection), async (msg, connection) => {
            if (!Command) {
                throw new Error(RED._("qs3.errors.unsupportedCommand"));
            }
            const params = messageParams(RED, config, operation, msg, acceptsBucket ? connection.bucket : undefined);
            if ((operation === "PutObject" || operation === "UploadPart") &&
                params.Body === undefined && msg.payload !== undefined) {
                params.Body = RED.util.ensureBuffer(msg.payload);
            }

            const response = await connection.getClient().send(new Command(params));
            if (operation === "GetObject") {
                const { Body, ContentType, ContentLength, LastModified, ETag, Metadata } = response;
                msg.payload = Body ? Buffer.from(await Body.transformToByteArray()) : Buffer.alloc(0);
                msg.s3Metadata = { ContentType, ContentLength, LastModified, ETag, Metadata };
            } else {
                msg.payload = response;
            }
            msg.operation = operation;
        }, RED._);
    }

    function configureSigning(node, config, operation, allowedOperations) {
        RED.nodes.createNode(node, config);
        handleInput(node, RED.nodes.getNode(config.connection), async (msg, connection) => {
            if (!allowedOperations.includes(operation)) {
                throw new Error(RED._("qs3.errors.unsupportedPresignOperation", {
                    operations: allowedOperations.join(", ")
                }));
            }
            const expiresIn = expiration(config.expiresIn, RED._);
            const params = messageParams(RED, config, operation, msg, connection.bucket);
            const { command, result } = signingRequest(operation, params, RED._);
            const options = { expiresIn };
            if (result.headers["Content-Type"]) {
                options.signableHeaders = new Set(["content-type"]);
            }
            const url = await getSignedUrl(connection.getClient(true), command, options);
            msg.payload = { url, ...result, expiresIn };
            msg.operation = operation;
        }, RED._);
    }

    function Qs3Presign(config) {
        configureSigning(this, config, config.operation ?? "PutObject", signingOperations);
    }

    function Qs3PresignUpload(config) {
        configureSigning(this, config, config.operation ?? "PutObject", uploadSigningOperations);
    }

    function Qs3PresignDownload(config) {
        configureSigning(this, config, "GetObject", ["GetObject"]);
    }

    RED.nodes.registerType("qs3-config", Qs3Config, { credentials });
    RED.nodes.registerType("qs3-s3", Qs3Operation);
    RED.nodes.registerType("qs3-presign", Qs3Presign);
    RED.nodes.registerType("qs3-presign-upload", Qs3PresignUpload);
    RED.nodes.registerType("qs3-presign-download", Qs3PresignDownload);
};
