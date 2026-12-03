import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from "node:crypto";

/**
 * Encryption for provider credentials at rest: AES-256-GCM with a key derived
 * from the instance secret. Output is "v1.<iv>.<tag>.<ciphertext>" in base64url.
 */
export interface SecretBox {
  encryptJson(value: unknown): string;
  decryptJson<T>(boxed: string): T;
}

export function createSecretBox(secret: string): SecretBox {
  const key = Buffer.from(hkdfSync("sha256", secret, "dynadash", "provider-credentials", 32));
  return {
    encryptJson(value) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const data = Buffer.concat([cipher.update(JSON.stringify(value), "utf8"), cipher.final()]);
      return ["v1", iv.toString("base64url"), cipher.getAuthTag().toString("base64url"), data.toString("base64url")].join(".");
    },
    decryptJson<T>(boxed: string): T {
      const [version, iv, tag, data] = boxed.split(".");
      if (version !== "v1" || !iv || !tag || data === undefined) throw new Error("Unrecognised encrypted value");
      const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(iv, "base64url"));
      decipher.setAuthTag(Buffer.from(tag, "base64url"));
      const plain = Buffer.concat([decipher.update(Buffer.from(data, "base64url")), decipher.final()]);
      return JSON.parse(plain.toString("utf8")) as T;
    },
  };
}

export function sha256Hex(data: Buffer | string): string {
  return createHash("sha256").update(data).digest("hex");
}
