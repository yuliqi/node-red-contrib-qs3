# @yuliqi/node-red-contrib-qs3

Node-RED 的 S3 操作和预签名节点。支持 AWS S3 和可配置的 S3 兼容端点。客户端可以通过预签名 URL 下载、单次 PUT 或分片直传。

## 安装与快速上手

需要 Node.js 22+ 和 Node-RED 4.x 或 5.x。Node-RED 5.x 自身要求 Node.js 22.9+。在 Node-RED 的“管理面板”中搜索 `@yuliqi/node-red-contrib-qs3`，或在 Node-RED 用户目录（通常为 `~/.node-red`）执行以下命令，然后重启 Node-RED。

```sh
npm install @yuliqi/node-red-contrib-qs3@2.0.1
```

验证本地制品时，使用 `npm install /path/to/yuliqi-node-red-contrib-qs3-2.0.1.tgz` 安装。

1. 导入 **QS3 basic upload and download** 示例，为 `qs3-config` 设置 S3 API 地址、区域、凭据及一个可写测试 Bucket。使用 RustFS IP 地址或未设置存储桶子域名时，选择 **Path-style**。
2. 点击 **Upload text**。Inject 把字符串交给 `qs3-s3` 的 `PutObject`，节点从表单读取 Key，从连接读取 Bucket。Debug 显示上传结果。
3. 点击 **Read uploaded text**，Debug 应收到与上传文本字节一致的 Buffer。点击 **Sign download**，用 Debug 返回的 `msg.payload.url` 下载同一对象。

QS3 随包提供简体中文（`zh-CN`）和英文（`en-US`）。节点面板、编辑表单、帮助和状态按编辑器语言显示，节点的参数校验提示按 Node-RED 运行时语言显示。

## 连接配置

| 配置项 | 用法 |
| --- | --- |
| 区域（Region） | 使用存储服务的签名区域，默认 `us-east-1`。 |
| S3 API 地址（S3 endpoint） | Node-RED 调用存储服务时使用的地址。AWS S3 通常留空。 |
| 签名地址（Signing endpoint） | 客户端可达的签名地址。两端使用同一地址时留空。两个地址应指向同一存储服务。 |
| 私有 CA 证书（PEM） | 可选。S3 API 使用私有 CA 签发 HTTPS 证书时，将对应的 CA 证书粘贴到这里。 |
| 忽略 HTTPS 证书验证 | 默认关闭。开启后，此连接的 S3 请求跳过证书链和主机名验证。 |
| 寻址方式（Addressing style） | **Automatic** 由 AWS SDK 决定。**Path-style** 使用 `s3.example.com/bucket/key`。**Virtual-hosted** 要求使用 `bucket.s3.example.com/key` 这样的存储桶域名，无法解析时进入 Catch。两个端点共用该选项。 |
| 默认存储桶（Default bucket） | 可选。节点和消息未提供 Bucket 时，使用这里的值。 |
| 访问密钥 ID、访问密钥、会话令牌 | 填写静态凭据，使用临时凭据时一并填写会话令牌。全部留空时交给 AWS SDK 默认凭据链，例如环境变量、共享配置文件或 IAM Role。 |

使用 **Virtual-hosted** 时，存储桶子域名需要可解析，HTTPS 证书需要覆盖该域名。 [AWS S3 寻址说明](https://docs.aws.amazon.com/AmazonS3/latest/userguide/VirtualHosting.html)

凭据由 Node-RED 单独保存，导出的流程不含这些字段。反向代理须保留签名请求的 Host、路径和查询参数。客户端应直接使用返回的 URL，包括原有协议、端口、路径和查询参数。 [Node-RED 凭据](https://nodered.org/docs/creating-nodes/credentials) · [RustFS S3 配置](https://docs.rustfs.com/en/administration/protocols/s3)

### 主流对象存储配置示例

以下配置填写在 `qs3-config`。区域和存储桶按服务控制台填写。客户端与 Node-RED 共用同一个服务地址时，**签名地址**留空。使用 **Virtual-hosted** 时，S3 API 地址填写服务的基础域名，桶名另填在**默认存储桶**或节点参数中。

| 服务 | S3 API 地址示例 | 区域示例 | 寻址方式 |
| --- | --- | --- | --- |
| AWS S3 | 留空，使用 SDK 的 AWS 端点 | `us-east-1` | **Automatic** |
| 阿里云 OSS（杭州） | `https://s3.oss-cn-hangzhou.aliyuncs.com` | `cn-hangzhou` | **Virtual-hosted** |
| 腾讯云 COS（广州） | `https://cos.ap-guangzhou.myqcloud.com` | `ap-guangzhou` | **Virtual-hosted** |
| Cloudflare R2 | `https://ACCOUNT_ID.r2.cloudflarestorage.com` | `auto` | **Automatic** |
| RustFS | `http://rustfs.internal:9000` | `us-east-1`，以部署设置为准 | **Path-style** |

- **AWS S3** 可使用 SDK 默认凭据链，或填写有对应桶权限的访问密钥。 [AWS S3 服务端点](https://docs.aws.amazon.com/general/latest/gr/s3.html)
- **阿里云 OSS** 使用 OSS AccessKey ID 和 AccessKey Secret，并确认已开通 S3 兼容鉴权。中国内地公网数据访问可能要求绑定自定义域名，签发后核对链接主机名是否与桶绑定的域名一致。 [OSS 的 AWS SDK 配置](https://www.alibabacloud.com/help/en/oss/developer-reference/use-aws-sdks-to-access-oss)
- **腾讯云 COS** 的桶名须包含 APPID，例如 `examplebucket-1250000000`。把 SecretId 填到访问密钥 ID，把 SecretKey 填到访问密钥。 [COS 的 S3 兼容配置](https://cloud.tencent.com/document/product/436/41284)
- **Cloudflare R2** 将 `ACCOUNT_ID` 换成账号 ID，使用 R2 的 S3 API 凭据。预签名链接使用 R2 的 S3 API 域名，签名地址留空。 [R2 预签名链接](https://developers.cloudflare.com/r2/api/s3/presigned-urls/)
- **RustFS** 使用对目标桶有权限的访问密钥。若客户端需要通过公网代理访问，在签名地址填写对应的 HTTPS 地址。 [RustFS S3 配置](https://docs.rustfs.com/en/administration/protocols/s3)

### 内网 API 与公网签名地址

| 字段 | 示例 |
| --- | --- |
| S3 API 地址 | `http://rustfs.internal:9000` |
| 签名地址 | `https://files.example.com` |
| 寻址方式 | **Path-style** |

`qs3-s3` 通过内网地址读写对象和管理分片。客户端使用 `qs3-presign` 返回的公网链接上传或下载。公网域名的反向代理转发到同一套存储的 S3 API。采用 **Virtual-hosted** 时，两个端点都需要支持存储桶子域名，公网 HTTPS 证书须覆盖该域名。

### 私有 CA

当 S3 API 使用企业 CA 或自建 CA 签发的证书时：

1. 将 **S3 API 地址**填成 HTTPS 地址，主机名须与服务端证书匹配。
2. 在 **私有 CA 证书（PEM）** 粘贴 CA 证书的完整内容，包括 `-----BEGIN CERTIFICATE-----` 和 `-----END CERTIFICATE-----`。可以粘贴多个 CA 证书块。
3. 保存连接配置并部署。直接 S3 请求仍会验证证书链和主机名。CA PEM 可以随连接配置导出，字段只接收 CA 证书。

留空时，Node-RED 使用当前 Node.js 进程的默认信任设置。填写时，配置的 CA 加入此连接的信任列表。Node.js 22.15+ 使用进程的默认信任列表作为基础，Node.js 22.0–22.14 使用内置根证书作为基础。客户端使用签名 URL 时，由客户端自己的信任设置验证签名地址的证书。 [Node.js TLS 文档](https://nodejs.org/api/tls.html#tlsgetcacertificatestype)

临时调试时可勾选 **忽略 HTTPS 证书验证**。勾选期间暂停使用该连接保存的私有 CA，取消勾选后恢复使用。签名 URL 的访问由客户端自行验证。

## 节点参数

在节点表单填写固定值，或切换为 `msg` 类型并填写消息属性路径，例如 `upload.key`。分片编号的固定值为整数，消息路径也应指向数值。每个字段按以下顺序取值。

1. `msg.s3` 中的对应值，例如 `msg.s3.Key`。
2. 当前操作显示的节点字段。留空或消息路径没有值时继续回退。
3. 连接中的默认存储桶，仅适用于需要 Bucket 的操作。

对象键会保留原有空格和特殊字符。复杂参数继续放在 `msg.s3` 中，例如 `Metadata`、`ContinuationToken` 或 `MultipartUpload.Parts`。消息中的参数名采用 SDK 的大小写。

## QS3 S3

在 `qs3-s3` 的下拉框按存储桶、对象、对象标签或分片上传选择操作。其他操作可选择 **自定义 SDK 命令**，输入命令名，例如 `GetBucketPolicy`（省略 `Command` 后缀）。表单按操作显示可配置的常用参数，其他参数通过 `msg.s3` 传入。`ListBuckets` 可以直接用 Inject 触发。

```js
msg.s3 = { Key: "photos/示例.jpg" };
return msg;
```

成功消息保留原有字段，并将 SDK 响应写入 `msg.payload`，将操作名写入 `msg.operation`。对于 `PutObject` 和 `UploadPart`，若 `msg.s3.Body` 未设置，节点将输入 `msg.payload` 转成 `Buffer` 作为请求体。`GetObject` 将下载内容读入内存，以 `Buffer` 写入 `msg.payload`，并在 `msg.s3Metadata` 附带 `ContentType`、`ContentLength`、`LastModified`、`ETag` 和 `Metadata`。使用 Catch 节点接收配置、SDK 或下载错误。

## QS3 预签名

在 `qs3-presign` 选择下载、整对象上传或分片上传。节点统一返回 `msg.payload.url`、`method`、`headers`、`expiresIn`、`bucket` 和 `key`，`msg.operation` 为所选操作的 SDK 命令名。有效期默认 900 秒，可设为 1 至 604800 秒，临时凭据提前失效时链接也会提前失效。

### 下载

选择 **下载（GET）**（`GetObject`），填写 Bucket 和 Key。生成的 GET 链接由客户端使用，存储端在收到请求时检查对象是否存在及访问权限。Bucket 可由连接默认值提供。

```sh
curl --fail --output ./downloaded-file "$DOWNLOAD_URL"
```

### 单次 PUT

选择 **整对象上传（PUT）**（`PutObject`），传入 `Key` 和可选的 `ContentType`。Bucket 可由节点、消息或连接提供。

```js
msg.s3 = {
    Key: "photos/示例.jpg",
    ContentType: "image/jpeg"
};
return msg;
```

成功时 `msg.payload` 包含 `url`、`method`、`headers`、`expiresIn`、`bucket` 和 `key`。指定了 `ContentType` 时，节点把该请求头纳入签名并随响应返回。客户端用原始文件内容作为 HTTP 请求体。

```sh
curl --fail -X PUT --upload-file './示例.jpg' \
  -H 'Content-Type: image/jpeg' "$UPLOAD_URL"
```

```js
const upload = async ({ url, method, headers }, fileOrPart) => {
    const response = await fetch(url, { method, headers, body: fileOrPart });
    if (!response.ok) {
        throw new Error(`Upload failed with HTTP ${response.status}`);
    }
    return response.headers.get("ETag");
};
```

### 分片上传

下表中的 `Bucket` 可统一填写在连接配置的**默认存储桶**里。

| 步骤 | 节点及 `msg.s3` |
| --- | --- |
| 创建会话 | `qs3-s3` 的 `CreateMultipartUpload` 接收 `Bucket`、`Key` 和整对象的可选 `ContentType`。调用方保存输出的 `msg.payload.UploadId`。 |
| 签发分片 URL | `qs3-presign` 的 **分片上传（PUT）**（`UploadPart`）接收 `Bucket`、`Key`、`UploadId` 和整数 `PartNumber`。每条消息签发一片，响应中另含 `uploadId` 和 `partNumber`。 |
| 上传和记录回执 | 客户端 PUT 对应分片的原始字节，保存每片响应的 `ETag`（保留原样）。失败时可沿用原编号重新签发，重传成功后更新该片 `ETag`。 |
| 查询进度 | `qs3-s3` 的 `ListParts` 接收 `Bucket`、`Key` 和 `UploadId`。如有下一页，使用返回的 `NextPartNumberMarker` 继续查询。 |
| 合并或取消 | `qs3-s3` 的 `CompleteMultipartUpload` 接收会话标识和 `MultipartUpload: { Parts: [{ PartNumber, ETag }, …] }`，分片按编号升序排列。放弃时，先停止分片 PUT，再用 `AbortMultipartUpload` 取消该会话。 |

分片号为 1 至 10000。按 AWS S3 的限制，除最后一片外每片至少 5 MiB。调用方保存会话及分片回执，并在选定的存储端核对其具体限制。 [S3 分片流程](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html) · [S3 分片限制](https://docs.aws.amazon.com/AmazonS3/latest/userguide/qfacts.html)

### 接入 HTTP 流程

在 Node-RED 中组合 `HTTP In → 鉴权和参数校验 → qs3-presign → HTTP Response`。签发前由流程根据业务权限确定 Bucket、对象键和所属上传会话。预签名 URL 在有效期内可以被持有者使用，同键 PUT 可能替换已有对象，业务流程应生成适当的对象键并限制 URL 分发。

浏览器直传时在存储端允许页面的 Origin、`PUT` 和返回的签名请求头，并配置 `Access-Control-Expose-Headers` 暴露 `ETag`。在目标 RustFS 版本上实际检查 `OPTIONS` 预检和 PUT 响应，确认 `fetch` 能读取 `ETag`。 [S3 CORS](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ManageCorsUsing.html) · [RustFS CORS](https://docs.rustfs.com/en/administration/cors)

从 Node-RED 的 Import → Examples 导入 **QS3 single PUT** 或 **QS3 multipart**。在连接配置中填写端点、凭据和默认存储桶，按流程内的说明用客户端上传。示例 Debug 会在编辑器中显示短时有效的签名 URL，适合在受控的验收流程中使用。

## RustFS 验收

1. 使用你已配置的 RustFS 实例，在其中准备一个测试 Bucket 和权限仅覆盖测试对象的访问凭据。自动验收会使用唯一的 `qs3-acceptance/` 子前缀，所需权限为 `s3:PutObject`、`s3:GetObject`、`s3:ListMultipartUploadParts`、`s3:AbortMultipartUpload` 和 `s3:DeleteObject`。
2. 在 Node-RED 的 `qs3-config` 填写 RustFS 的 **S3 API 地址**（默认端口 9000）、**区域**（默认 `us-east-1`）和访问凭据，寻址方式选择 **Path-style**。客户端通过另外的域名或端口访问时，在**签名地址**填写那个地址。在带反向代理的部署中，两处地址应指向同一个 Bucket 所在的服务。
3. 在源码目录中用已有项目开发依赖运行以下命令。将示例地址和 Bucket 替换成你的值。共享 AWS 配置文件中的 `AWS_PROFILE` 或事先设置到当前进程的 `AWS_ACCESS_KEY_ID`、`AWS_SECRET_ACCESS_KEY` 和可选 `AWS_SESSION_TOKEN` 均可提供凭据。

   ```sh
   export QS3_RUSTFS_ENDPOINT='http://rustfs.internal:9000'
   export QS3_RUSTFS_PRESIGN_ENDPOINT='https://uploads.example.com'
   export QS3_RUSTFS_REGION='us-east-1'
   export QS3_RUSTFS_BUCKET='qs3-test'
   AWS_PROFILE=rustfs-test npm run test:rustfs
   ```

   两端共用地址时，可省略 `QS3_RUSTFS_PRESIGN_ENDPOINT`。运行验收命令的机器需能访问两处地址。验收覆盖单次上传回读、预签名下载、分片重传合并和取消、特殊字符对象键、签名请求头和过期 URL。浏览器跨域使用上面的 `fetch` 示例单独验收。验收会清理本次创建的测试对象或未完成的分片会话，启用版本控制的 Bucket 中仍可能保留历史版本。
