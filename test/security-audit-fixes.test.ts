import { describe, expect, it } from "vitest";
import { redactSecrets } from "../server/quota-signal";
import { runSubmitInput } from "../shared/runs";

describe("working directory of a submitted run", () => {
  const accepts = (cwd: string) => runSubmitInput.safeParse({ prompt: "Do it", cwd }).success;

  it("accepts absolute local paths", () => {
    expect(accepts("C:\\dev\\project")).toBe(true);
    expect(accepts("c:/dev/project")).toBe(true);
    expect(accepts("/home/person/project")).toBe(true);
  });

  it("refuses relative paths, network shares and device paths", () => {
    expect(accepts("project")).toBe(false);
    expect(accepts("..\\project")).toBe(false);
    expect(accepts("\\\\host\\share\\project")).toBe(false);
    expect(accepts("//host/share/project")).toBe(false);
    expect(accepts("\\\\?\\C:\\project")).toBe(false);
    expect(accepts("C:project")).toBe(false);
    expect(accepts("/work/\0repo")).toBe(false);
  });
});

describe("redaction of credentials before text is stored, published or handed to another provider", () => {
  const hidden = (text: string, secret: string) => {
    const out = redactSecrets(text);
    expect(out).not.toContain(secret);
    return out;
  };

  it("covers names with a prefix and JSON-quoted keys", () => {
    hidden("OPENAI_API_KEY=abcd1234efgh5678", "abcd1234efgh5678");
    hidden("DB_PASSWORD: hunter2hunter2", "hunter2hunter2");
    hidden("AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENGbPxRfiCY", "wJalrXUtnFEMI");
    hidden('{"password": "correct-horse-battery"}', "correct-horse-battery");
    hidden("'token': 'abcdef1234567890'", "abcdef1234567890");
  });

  it("covers common token formats and credentials inside URLs", () => {
    hidden("slack xoxb-1234567890-abcdefghij", "xoxb-1234567890-abcdefghij");
    hidden("key AIzaSyA1234567890abcdefghijklmnopqrstuv", "AIzaSyA1234567890abcdefghijklmnopqrstuv");
    hidden("npm_abcdefghijklmnopqrstuvwxyz0123456789", "npm_abcdefghijklmnopqrstuvwxyz0123456789");
    hidden("jwt eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijklmnop", "eyJhbGciOiJIUzI1NiJ9");
    hidden("temporary ASIAABCDEFGHIJKLMNOP", "ASIAABCDEFGHIJKLMNOP");
    expect(hidden("clone https://user:s3cretpass@example.com/repo.git", "s3cretpass")).toContain("example.com/repo.git");
  });

  it("leaves ordinary text alone", () => {
    const text = "Update the token counter and the password field label in the form.";
    expect(redactSecrets(text)).toBe(text);
  });
});
