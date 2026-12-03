import { gunzipSync } from "node:zlib";
import yauzl from "yauzl";
import { type ActivityFileKind, detectActivityFile } from "../ingest/files/index.js";

const MAX_BYTES = 64 * 1024 * 1024;

function firstActivityEntry(archive: Buffer): Promise<{ name: string; content: Buffer } | null> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(archive, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on("error", reject);
      zip.on("end", () => resolve(null));
      zip.on("entry", (entry: yauzl.Entry) => {
        if (!/\.(fit|gpx|tcx)$/i.test(entry.fileName) || entry.uncompressedSize > MAX_BYTES) return zip.readEntry();
        zip.openReadStream(entry, (streamError, stream) => {
          if (streamError) return reject(streamError);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("error", reject);
          stream.on("end", () => {
            zip.close();
            resolve({ name: entry.fileName, content: Buffer.concat(chunks) });
          });
        });
      });
      zip.readEntry();
    });
  });
}

/** Gets the activity file out of what a provider sent: the file itself, gzipped, or inside a zip. Null when there is none. */
export async function unpackActivityFile(file: Buffer): Promise<{ kind: ActivityFileKind; content: Buffer } | null> {
  let content = file;
  let name = "";
  for (let depth = 0; depth < 3; depth++) {
    const kind = detectActivityFile(name, content.subarray(0, 4096));
    if (kind === "fit" || kind === "gpx" || kind === "tcx") return { kind, content };
    if (kind === "gzip") {
      content = gunzipSync(content, { maxOutputLength: MAX_BYTES });
    } else if (kind === "zip") {
      const entry = await firstActivityEntry(content);
      if (!entry) return null;
      ({ name, content } = entry);
    } else {
      return null;
    }
  }
  return null;
}
