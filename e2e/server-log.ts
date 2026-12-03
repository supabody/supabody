import { readFileSync } from "node:fs";
import path from "node:path";

export const SERVER_LOG = path.resolve("test-results/server.log");

/** Without SMTP the server logs sign-in mails; this picks the newest link for an address. */
export async function latestSignInLink(email: string): Promise<string> {
  const deadline = Date.now() + 5_000;
  for (;;) {
    const log = readFileSync(SERVER_LOG, "utf8");
    const section = log.split("[mail] SMTP is not configured; mail for ").filter((part) => part.startsWith(`${email}:`)).at(-1);
    const link = section?.match(/https?:\/\/\S+/)?.[0];
    if (link) return link;
    if (Date.now() > deadline) throw new Error(`No sign-in link for ${email} in ${SERVER_LOG}`);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}
