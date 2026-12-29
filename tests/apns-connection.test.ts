import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import { APNsProvider } from "../src/modules/notifications/providers/APNsProvider";

// Vitest fails the run on an uncaught error, which is what a refused connection used to be: it took the
// whole server down with it, not just the one push.
describe("APNs connection", () => {
  it("reports a push as failed when Apple can't be reached", async () => {
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256", privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const provider = new APNsProvider({ teamId: "T", keyId: "K", bundleId: "b", privateKey, defaultEnvironment: "sandbox" });
    (provider as unknown as { hostFor: () => string }).hostFor = () => "https://127.0.0.1:1";
    const result = await provider.send({ deviceToken: "abc", title: "t", body: "b", data: {}, environment: "sandbox" } as never);
    expect(result.status).toBe("failed");
    expect(result.errorReason).toBeTruthy();
    await new Promise((r) => setTimeout(r, 50));
  });
});
