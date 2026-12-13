import { mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

/** Describes how the Mac agent should upload an original directly (no secrets beyond a scoped, short-lived token). */
export type UploadDescriptor = { method: "PUT"; url: string; headers: Record<string, string> };

export interface BlobStore {
  put(key: string, body: Buffer, contentType: string, opts?: { ttlDays?: number }): Promise<void>;
  get(key: string): Promise<Buffer | null>;
  del(keys: string[]): Promise<void>;
  list(prefix?: string): Promise<string[]>;
  /** Upload instructions for a single key; `fallbackUrl` is our own upload route (used by non-Vercel stores). */
  uploadDescriptor(key: string, opts: { maxBytes: number; contentType: string; fallbackUrl: string; ttlDays: number }): Promise<UploadDescriptor>;
}

export class MemoryBlobStore implements BlobStore {
  objects = new Map<string, { body: Buffer; contentType: string }>();
  async put(key: string, body: Buffer, contentType: string) {
    this.objects.set(key, { body, contentType });
  }
  async get(key: string) {
    return this.objects.get(key)?.body ?? null;
  }
  async del(keys: string[]) {
    for (const k of keys) this.objects.delete(k);
  }
  async list(prefix = "") {
    return [...this.objects.keys()].filter((k) => k.startsWith(prefix));
  }
  async uploadDescriptor(_key: string, opts: { fallbackUrl: string; contentType: string }): Promise<UploadDescriptor> {
    return { method: "PUT", url: opts.fallbackUrl, headers: { "content-type": opts.contentType } };
  }
}

/** Local-dev store under a directory. */
export class FsBlobStore implements BlobStore {
  constructor(private dir: string) {}
  private file(key: string) {
    const p = path.resolve(this.dir, key);
    if (!p.startsWith(path.resolve(this.dir) + path.sep)) throw new Error("bad key");
    return p;
  }
  async put(key: string, body: Buffer) {
    const f = this.file(key);
    await mkdir(path.dirname(f), { recursive: true });
    await writeFile(f, body);
  }
  async get(key: string) {
    return readFile(this.file(key)).catch(() => null);
  }
  async del(keys: string[]) {
    for (const k of keys) await rm(this.file(k), { force: true });
  }
  async list(prefix = "") {
    const out: string[] = [];
    const walk = async (d: string) => {
      for (const e of await readdir(d, { withFileTypes: true }).catch(() => [])) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) await walk(full);
        else out.push(path.relative(this.dir, full));
      }
    };
    await walk(this.dir);
    return out.filter((k) => k.startsWith(prefix));
  }
  async uploadDescriptor(_key: string, opts: { fallbackUrl: string; contentType: string }): Promise<UploadDescriptor> {
    return { method: "PUT", url: opts.fallbackUrl, headers: { "content-type": opts.contentType } };
  }
}

/** Vercel private Blob. */
export class VercelBlobStore implements BlobStore {
  constructor(private token: string) {}
  private async sdk() {
    return import("@vercel/blob");
  }
  async put(key: string, body: Buffer, contentType: string, opts?: { ttlDays?: number }) {
    const { put } = await this.sdk();
    await put(key, body, {
      access: "private",
      token: this.token,
      contentType,
      addRandomSuffix: false,
      allowOverwrite: true,
      ...(opts?.ttlDays ? { ttlDays: opts.ttlDays } : {}),
    } as never);
  }
  async get(key: string) {
    const { get } = await this.sdk();
    try {
      const res = (await get(key, { access: "private", token: this.token } as never)) as unknown as {
        stream?: ReadableStream;
      } | null;
      if (!res?.stream) return null;
      return Buffer.from(await new Response(res.stream).arrayBuffer());
    } catch {
      return null;
    }
  }
  async del(keys: string[]) {
    if (!keys.length) return;
    const { del } = await this.sdk();
    await del(keys, { token: this.token });
  }
  async list(prefix = "") {
    const { list } = await this.sdk();
    const out: string[] = [];
    let cursor: string | undefined;
    do {
      const page = await list({ prefix, cursor, limit: 1000, token: this.token });
      out.push(...page.blobs.map((b) => b.pathname));
      cursor = page.hasMore ? page.cursor : undefined;
    } while (cursor);
    return out;
  }
  /** Mirrors @vercel/blob's client put(): PUT {api}/?pathname=… with a client token scoped to this one pathname. */
  async uploadDescriptor(key: string, opts: { maxBytes: number; contentType: string; ttlDays: number }): Promise<UploadDescriptor> {
    const { generateClientTokenFromReadWriteToken } = await import("@vercel/blob/client");
    const clientToken = await generateClientTokenFromReadWriteToken({
      token: this.token,
      pathname: key,
      maximumSizeInBytes: opts.maxBytes,
      allowedContentTypes: [opts.contentType],
      validUntil: Date.now() + 10 * 60_000,
      addRandomSuffix: false,
      allowOverwrite: true,
    } as never);
    const storeId = this.token.split("_")[3] ?? "";
    return {
      method: "PUT",
      url: `https://vercel.com/api/blob/?pathname=${encodeURIComponent(key)}`,
      headers: {
        authorization: `Bearer ${clientToken}`,
        "x-api-version": "13",
        "x-vercel-blob-store-id": storeId,
        "x-vercel-blob-access": "private",
        "x-content-type": opts.contentType,
        "x-add-random-suffix": "0",
        "x-allow-overwrite": "1",
        "x-ttl-days": String(opts.ttlDays),
      },
    };
  }
}
