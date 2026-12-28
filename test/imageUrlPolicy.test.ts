// Which image links the bot will fetch. Run with `npm test`.
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { BLOCKED_IMAGE_URL, blockedImageUrlReason, isPrivateAddress, publicOnlyLookup } from "../src/imageUrlPolicy.js";

describe("blockedImageUrlReason", () => {
  const blocked = [
    "ftp://example.com/a.png",
    "file:///etc/passwd",
    "http://localhost/a.png",
    "http://api.localhost/a.png",
    "http://printer.local/a.png",
    "http://db.internal:5432/",
    "http://intranet/a.png",
    "http://127.0.0.1/a.png",
    "http://127.1/a.png",
    "http://2130706433/a.png",
    "http://0x7f.0.0.1/a.png",
    "http://10.0.0.8/a.png",
    "http://172.16.0.1/a.png",
    "http://172.31.255.1/a.png",
    "http://192.168.1.1/a.png",
    "http://169.254.169.254/latest/meta-data/",
    "http://100.64.0.1/a.png",
    "http://0.0.0.0/a.png",
    "http://[::1]/a.png",
    "http://[::ffff:127.0.0.1]/a.png",
    "http://[fd00::1]/a.png",
    "http://[fe80::1]/a.png",
    "http://localhost./a.png",
    "http://printer.local./a.png",
    "http://[::127.0.0.1]/a.png",
    "http://[64:ff9b::7f00:1]/a.png",
    "http://[2002:a00:1::]/a.png",
    "not a url"
  ];
  for (const url of blocked) {
    it(`blocks ${url}`, () => assert.equal(blockedImageUrlReason(url), BLOCKED_IMAGE_URL));
  }

  const allowed = [
    "https://example.com/logo.png",
    "http://example.com/logo.png",
    "https://i.imgur.com/abc.jpg",
    "https://8.8.8.8/a.png",
    "http://172.32.0.1/a.png",
    "https://[2606:4700:4700::1111]/a.png"
  ];
  for (const url of allowed) {
    it(`allows ${url}`, () => assert.equal(blockedImageUrlReason(url), undefined));
  }
});

describe("isPrivateAddress: what a hostname resolves to", () => {
  it("catches a public name pointing at a private address", () => {
    assert.equal(isPrivateAddress("10.1.2.3"), true);
    assert.equal(isPrivateAddress("192.0.0.170"), true);
    assert.equal(isPrivateAddress("192.0.2.1"), true);
    assert.equal(isPrivateAddress("127.0.0.1"), true);
    assert.equal(isPrivateAddress("::1"), true);
    assert.equal(isPrivateAddress("::ffff:192.168.0.1"), true);
  });
  it("passes public addresses", () => {
    assert.equal(isPrivateAddress("93.184.216.34"), false);
    // i0.wp.com, where WordPress serves images from.
    assert.equal(isPrivateAddress("192.0.77.2"), false);
    assert.equal(isPrivateAddress("2606:4700:4700::1111"), false);
    assert.equal(isPrivateAddress("::ffff:8.8.8.8"), false);
    assert.equal(isPrivateAddress("64:ff9b::808:808"), false);
    assert.equal(isPrivateAddress("2002:808:808::1"), false);
  });
  it("sees private IPv4 inside the IPv6 forms that carry one", () => {
    assert.equal(isPrivateAddress("::7f00:1"), true);
    assert.equal(isPrivateAddress("::ffff:0:7f00:1"), true);
    assert.equal(isPrivateAddress("64:ff9b::a00:1"), true);
    assert.equal(isPrivateAddress("2002:c0a8:101::1"), true);
  });
  it("refuses IPv6 ranges that are never image hosts", () => {
    for (const address of ["::", "64:ff9b:1::1", "2001::1", "2001:db8::1", "100::1", "fec0::1", "ff02::1"]) {
      assert.equal(isPrivateAddress(address), true, address);
    }
  });
  it("treats anything unparseable as private", () => assert.equal(isPrivateAddress("not-an-ip"), true));
});

describe("publicOnlyLookup: the lookup a download connects with", () => {
  const resolve = (hostname: string, all: boolean) =>
    new Promise<{ error: Error | null; address: unknown }>((done) =>
      publicOnlyLookup(hostname, { all }, (error, address) => done({ error, address }))
    );
  it("refuses a name that resolves to this machine, whatever it's called", async () => {
    for (const all of [false, true]) {
      const { error } = await resolve("localhost", all);
      assert.equal(error?.message, BLOCKED_IMAGE_URL);
    }
  });
});
