import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";

// A sleeping server loads everything the app imports before it answers its first request, so the big
// libraries only some requests need are loaded on first use (src/lib/lazy.ts).
const ON_DEMAND = ["nodemailer", "pdf-lib", "qrcode", "web-push", "@aws-sdk/client-s3", "@aws-sdk/s3-request-presigner"];

describe("start-up", () => {
  it("does not load the on-demand libraries", () => {
    const script = `require("./src/app.ts"); console.log("FILES" + JSON.stringify(Object.keys(require.cache)));process.exit(0)`;
    const out = execFileSync(process.execPath, ["--require", "tsx/cjs", "-e", script], { encoding: "utf8", env: process.env, maxBuffer: 20_000_000 });
    const files = JSON.parse(out.slice(out.indexOf("FILES") + 5)) as string[];
    expect(files.length).toBeGreaterThan(100);
    expect(ON_DEMAND.filter((lib) => files.some((f) => f.includes(`/node_modules/${lib}/`)))).toEqual([]);
  }, 60_000);
});

describe("on-demand libraries still work", () => {
  it("draws a PDF, a QR code, web push keys, a signed upload link and an email transport", async () => {
    const lazy = await import("../src/lib/lazy");
    const pdf = await lazy.loadPdfLib();
    expect(lazy.rgb(0.1, 0.2, 0.3)).toEqual(pdf.rgb(0.1, 0.2, 0.3));
    expect(await (await lazy.loadQrCode()).toString("x", { type: "svg" })).toContain("<svg");
    expect((await lazy.loadWebPush()).generateVAPIDKeys().publicKey).toBeTruthy();
    expect((await lazy.loadNodemailer()).createTransport({ jsonTransport: true }).sendMail).toBeTypeOf("function");
    const { presignUpload, presignDownload } = await import("../src/lib/r2");
    expect((await presignUpload("a/b", "image/png", 10)).url).toContain("X-Amz-Signature");
    expect(await presignDownload("a/b")).toContain("X-Amz-Signature");
  });
});
