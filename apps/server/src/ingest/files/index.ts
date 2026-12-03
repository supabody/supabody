import type { CanonicalWorkout } from "../canonical.js";
import { UnsupportedFileError, parseFit } from "./fit.js";
import { parseGpx, parseTcx } from "./xml.js";

export { UnsupportedFileError };
export type ActivityFileKind = "fit" | "gpx" | "tcx";

/** Works out the file type from its content, falling back to the file name. */
export function detectActivityFile(filename: string, head: Buffer): ActivityFileKind | "gzip" | "zip" | null {
  if (head.length >= 12 && head.subarray(8, 12).toString("latin1") === ".FIT") return "fit";
  if (head[0] === 0x50 && head[1] === 0x4b) return "zip";
  if (head[0] === 0x1f && head[1] === 0x8b) return "gzip";
  const start = head.subarray(0, 2048).toString("utf8").toLowerCase();
  if (start.includes("<gpx")) return "gpx";
  if (start.includes("<trainingcenterdatabase")) return "tcx";
  const extension = filename.toLowerCase().split(".").pop();
  return extension === "fit" || extension === "gpx" || extension === "tcx" ? extension : null;
}

export function parseActivityFile(kind: ActivityFileKind, file: Buffer): CanonicalWorkout[] {
  if (kind === "fit") return parseFit(file);
  if (kind === "gpx") return parseGpx(file);
  return parseTcx(file);
}
