import { decryptJson, encryptJson, sha256 } from "../src/lib/crypto.js";

describe("encrypted auth values", () => {
  it("round-trips JSON with authenticated encryption", () => {
    const key = Buffer.alloc(32, 3);
    const encrypted = encryptJson({ registered: true, value: "secret" }, key);
    expect(encrypted.ciphertext.toString("utf8")).not.toContain("secret");
    expect(decryptJson(encrypted, key)).toEqual({
      registered: true,
      value: "secret"
    });
  });

  it("rejects tampering", () => {
    const key = Buffer.alloc(32, 4);
    const encrypted = encryptJson({ value: "secret" }, key);
    encrypted.ciphertext[0] = encrypted.ciphertext[0]! ^ 1;
    expect(() => decryptJson(encrypted, key)).toThrow();
  });

  it("produces stable request hashes", () => {
    expect(sha256("hello")).toBe(
      "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
    );
  });
});
