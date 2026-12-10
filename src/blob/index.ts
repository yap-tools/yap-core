/**
 * Blob store: file bytes behind a uniform obtain-a-file contract — the
 * requester always gets an opaque, short-lived signed link, never the durable
 * location. Only the signing mechanism differs per adapter:
 *
 * - s3 (and compatible): FlyDrive presigned URLs; bytes go browser↔store
 *   directly and never pass through the API layer.
 * - fs (single-machine default): there is nothing to presign against, so Yap
 *   mints HMAC tokens for its own app-served upload/download endpoints —
 *   bytes do pass through the app layer, the accepted local-disk tradeoff.
 */
import { createReadStream } from "node:fs";
import { join } from "node:path";
import type { Readable } from "node:stream";

import { GetObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { Disk } from "flydrive";

import type { YapConfig } from "../config.js";
import { headerSafeFilename } from "../core/util.js";
import { signToken } from "../crypto.js";

export interface BlobStat {
  size: number;
  contentType?: string;
}

export interface DownloadUrlOpts {
  fileId: string;
  name: string;
  mimeType: string;
  /** Force an attachment (download) disposition instead of an inline preview. */
  download?: boolean;
}

/** An inclusive byte range, as HTTP's `bytes=start-end` counts it. */
export interface ByteRange {
  start: number;
  end: number;
}

export interface BlobStore {
  driver: "fs" | "s3";
  put(key: string, bytes: Uint8Array): Promise<void>;
  /** Store a stream without holding it in memory; the caller bounds its size. */
  putStream(key: string, stream: Readable): Promise<void>;
  getStream(key: string): Promise<Readable>;
  /**
   * Stream only bytes start..end (inclusive) of the blob. FlyDrive has no
   * ranged read, so each adapter implements this beside it, not through it.
   */
  getRangeStream(key: string, range: ByteRange): Promise<Readable>;
  delete(key: string): Promise<void>;
  /** null when no bytes exist at the key. */
  stat(key: string): Promise<BlobStat | null>;
  /** Short-lived, single-use upload link for direct-to-storage writes. */
  uploadUrl(key: string, fileId: string, ttlSeconds: number): Promise<string>;
  /** Fresh, expiring download link (minted per request, post-permission-check). */
  downloadUrl(key: string, ttlSeconds: number, opts: DownloadUrlOpts): Promise<string>;
}

/**
 * Delete stored bytes once the rows that pointed at them are gone for good:
 * after the deleting transaction has committed, never inside it, because a
 * rollback cannot bring a blob back. Each delete is best effort. A failure is
 * logged and the rest carry on; the caller's write has already succeeded, so
 * the worst case is an orphaned blob, not a broken record.
 */
export async function deleteBlobsAfterCommit(
  blob: BlobStore,
  keys: string[],
  logger?: { warn(...args: unknown[]): void },
): Promise<void> {
  for (const key of keys) {
    try {
      await blob.delete(key);
    } catch (err) {
      (logger ?? console).warn(`blob delete failed after commit; the bytes at ${key} are orphaned`, err);
    }
  }
}

function diskBacked(disk: Disk): Pick<BlobStore, "put" | "putStream" | "getStream" | "delete" | "stat"> {
  return {
    put: async (key, bytes) => {
      await disk.put(key, bytes);
    },
    putStream: async (key, stream) => {
      await disk.putStream(key, stream);
    },
    getStream: (key) => disk.getStream(key),
    delete: async (key) => {
      await disk.delete(key);
    },
    stat: async (key) => {
      try {
        const meta = await disk.getMetaData(key);
        return { size: meta.contentLength, contentType: meta.contentType };
      } catch {
        return null;
      }
    },
  };
}

export async function createBlobStore(config: YapConfig): Promise<BlobStore> {
  if (config.blob.driver === "fs") {
    const { FSDriver } = await import("flydrive/drivers/fs");
    const disk = new Disk(new FSDriver({ location: config.blob.root, visibility: "private" }));
    const root = config.blob.root;
    return {
      driver: "fs",
      ...diskBacked(disk),
      // Same path FlyDrive's fs driver reads (join(location, key)).
      getRangeStream: async (key, { start, end }) => createReadStream(join(root, key), { start, end }),
      // App-served signed-token endpoints (see rest/routes.ts).
      uploadUrl: async (_key, fileId, ttlSeconds) => {
        const token = signToken({ scope: "upload", fileId }, config.masterKey, ttlSeconds);
        return `${config.baseUrl}/v1/files/${fileId}/upload?token=${token}`;
      },
      downloadUrl: async (_key, ttlSeconds, opts) => {
        const token = signToken({ scope: "download", fileId: opts.fileId }, config.masterKey, ttlSeconds);
        const url = `${config.baseUrl}/v1/files/${opts.fileId}/download?token=${token}`;
        // The /download route reads ?download=1 to switch to attachment.
        return opts.download ? `${url}&download=1` : url;
      },
    };
  }

  const { S3Driver } = await import("flydrive/drivers/s3");
  const s3 = config.blob;
  // One client shared by FlyDrive and the ranged read below.
  const client = new S3Client({
    credentials: { accessKeyId: s3.accessKeyId, secretAccessKey: s3.secretAccessKey },
    region: s3.region,
    ...(s3.endpoint ? { endpoint: s3.endpoint, forcePathStyle: s3.forcePathStyle } : {}),
  });
  const disk = new Disk(new S3Driver({ client, bucket: s3.bucket, visibility: "private" }));
  return {
    driver: "s3",
    ...diskBacked(disk),
    // Download links on S3 are presigned URLs, which answer Range requests
    // themselves; Yap only reads a range here when it serves the bytes.
    getRangeStream: async (key, { start, end }) => {
      const res = await client.send(new GetObjectCommand({ Bucket: s3.bucket, Key: key, Range: `bytes=${start}-${end}` }));
      return res.Body as Readable;
    },
    // FlyDrive parses numeric expiresIn as seconds.
    uploadUrl: async (key, _fileId, ttlSeconds) =>
      disk.getSignedUploadUrl(key, { expiresIn: ttlSeconds }),
    // The presign bakes the response disposition in (extra query params would
    // break the SigV4 signature), so inline vs attachment is decided here.
    downloadUrl: async (key, ttlSeconds, opts) =>
      disk.getSignedUrl(key, {
        expiresIn: ttlSeconds,
        contentType: opts.mimeType || undefined,
        contentDisposition: opts.name
          ? `${opts.download ? "attachment" : "inline"}; filename="${headerSafeFilename(opts.name)}"`
          : undefined,
      }),
  };
}
