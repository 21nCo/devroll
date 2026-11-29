import { validateEvidenceEvent, type EvidenceEvent } from "catchfn";
import { describe, expect, it } from "vitest";
import { REDACTED, redactEvent, redactText, redactValue } from "./redact.js";

// Obviously fake values, built at runtime so no committed literal looks like a credential.
const fake = (name: string): string => ["test", name, "value"].join("-");
const basic = Buffer.from(fake("basic")).toString("base64");

describe("redactText", () => {
  it("replaces credentials written out in text and keeps the rest", () => {
    expect(redactText(`authorization: Bearer ${fake("bearer")}`)).toBe(`authorization: ${REDACTED}`);
    expect(redactText(`Cookie: sid=${fake("cookie")}; theme=dark`)).toBe(`Cookie: ${REDACTED}`);
    expect(redactText(`{"password":"${fake("password")} with spaces","user":"ann"}`)).toBe(`{"password":"${REDACTED}","user":"ann"}`);
    expect(redactText(`GET /api?access_token=${fake("token")}&page=2`)).toBe(`GET /api?access_token=${REDACTED}&page=2`);
    expect(redactText("card 4111 1111 1111 1111")).toBe("card XXXX-XXXX-XXXX-XXXX");
    expect(redactText(`token=${REDACTED}`)).toBe(`token=${REDACTED}`);
    // A stack keeps the line numbers of files whose names are sensitive words.
    expect(redactText("at load (http://localhost:5173/src/auth.ts:12:5)")).toBe("at load (http://localhost:5173/src/auth.ts:12:5)");
    expect(redactText("Saved the draft")).toBe("Saved the draft");
  });

  it("redacts a named header's whole value, quoted values with escaped quotes, JSON text and `api key` spelled with a space", () => {
    expect(redactText("Authorization: Bearer small")).toBe(`Authorization: ${REDACTED}`);
    expect(redactText(`Authorization: Basic ${basic}`)).toBe(`Authorization: ${REDACTED}`);
    expect(redactText(`Cookie: sid="${fake("cookie")}"; theme=dark`)).toBe(`Cookie: ${REDACTED}`);
    expect(redactText(`"authorization": "Bearer ${fake("bearer")}", "user": "ann"`)).toBe(`"authorization": "${REDACTED}", "user": "ann"`);
    expect(redactText(`saved {"password":"hello\\"${fake("password")}","user":"ann"}`)).toBe(`saved {"password":"${REDACTED}","user":"ann"}`);
    expect(redactText(JSON.stringify({ password: `hello"${fake("password")}` }))).toBe(`{"password":"${REDACTED}"}`);
    expect(redactText(JSON.stringify({ token: [fake("nested")], reason: "timeout" }))).toBe(`{"token":"${REDACTED}","reason":"timeout"}`);
    expect(redactText(`api key: ${fake("key")}`)).toBe(`api key: ${REDACTED}`);
    expect(redactText(`note: token=${fake("token")}`)).toBe(`note: token=${REDACTED}`);
    expect(redactText("[vite] connected.")).toBe("[vite] connected.");
  });

  it("redacts a sensitive member's whole value inside a longer text: nested, multiline, or to the end when it never closes", () => {
    expect(redactText(`saved {"token":[["${fake("one")}"],"${fake("two")}"],"user":"ann"}`)).toBe(`saved {"token":${REDACTED},"user":"ann"}`);
    expect(redactText(`saved {"password":{"hint":"${fake("hint")}","note":"}"},"user":"ann"}`)).toBe(`saved {"password":${REDACTED},"user":"ann"}`);
    expect(redactText(`saved {\n  "token": [\n    "${fake("one")}"\n  ],\n  "user": "ann"\n}`)).toBe(`saved {\n  "token": ${REDACTED},\n  "user": "ann"\n}`);
    expect(redactText(`cut {"token":["${fake("one")}", "${fake("two")}`)).toBe(`cut {"token":${REDACTED}`);
    expect(redactText(`secret: correct horse ${fake("words")}, user=ann`)).toBe(`secret: ${REDACTED}, user=ann`);
  });

  it("redacts header lines whole, written-out credentials of any length, and URL user names, passwords and key parameters", () => {
    expect(redactText(`Cookie: "${fake("one")}"; theme=${fake("two")}`)).toBe(`Cookie: ${REDACTED}`);
    expect(redactText("retrying with Bearer small")).toBe(`retrying with Bearer ${REDACTED}`);
    expect(redactText(`retrying with Basic ${basic}`)).toBe(`retrying with Basic ${REDACTED}`);
    const userinfo = ["test-user", fake("password")].join(":");
    expect(redactText(`GET https://${userinfo}@example.test/api?key=${fake("key")}&public=1`)).toBe(`GET https://example.test/api?key=${REDACTED}&public=1`);
  });

  it("takes time linear in the text, also for the longest entry catchfn records", () => {
    const words = [
      "a".repeat(10_000), "token".repeat(2000), `${"x-".repeat(5000)}=`, "password ".repeat(1100), "a.".repeat(5000),
      `token:${"[".repeat(10_000)}`, `https://${"a".repeat(10_000)}`, "%s".repeat(5000), "//".repeat(5000),
      `token:${'\\"'.repeat(5000)}`, "bearer ".repeat(2000), "digest x ".repeat(1100), `//${"@".repeat(10_000)}`, `?${"a".repeat(10_000)}`,
      `saved ${JSON.stringify(Array.from({ length: 2000 }, () => "Cookie: id=test-cookie"))}`, `${"a".repeat(10_000)}":`, "\\".repeat(10_000), 'x":'.repeat(3000), "\\u0041".repeat(2000), '{"token":'.repeat(1000), `"${"\\".repeat(10_000)}":`,
      `"${"x\\':x':".repeat(2000)}`, "%6B".repeat(5000), `"${"x':".repeat(3000)}`,
    ];
    const started = performance.now();
    for (const text of words) redactText(text);
    // A full buffer of long scheme-like messages, as the recorder redacts them on one send.
    for (let event = 0; event < 100; event += 1) redactText("digest x ".repeat(1100));
    // A backtracking scan took over a second on one such word.
    expect(performance.now() - started).toBeLessThan(250);
  });

  it("takes time linear in a console format's placeholders", () => {
    const placeholders = { schemaVersion: 1, kind: "console", seq: 0, timestamp: 1, level: "log", args: ["%%token:x,".repeat(3000)] } as EvidenceEvent;
    const started = performance.now();
    const unknown = { ...placeholders, args: ["token: %j ".repeat(1000), ...Array.from({ length: 1000 }, () => "x")] } as EvidenceEvent;
    for (let event = 0; event < 10; event += 1) redactEvent(placeholders);
    for (let event = 0; event < 10; event += 1) redactEvent(unknown);
    const encoded = { ...placeholders, args: ["detail %j ?%6Bey=%s ".repeat(1000), ...Array.from({ length: 1000 }, () => " ")] } as EvidenceEvent;
    for (let event = 0; event < 10; event += 1) redactEvent(encoded);
    // Matching each mask against every part took over three seconds.
    expect(performance.now() - started).toBeLessThan(1500);
  });
});

describe("redactValue", () => {
  it("replaces members under sensitive keys at any depth, and redacts every string", () => {
    const value = [{ authorization: fake("auth"), nested: { apiKey: fake("key"), note: `Bearer ${fake("bearer")}` }, list: [`password=${fake("password")}`], count: 2 }];
    expect(redactValue(value)).toEqual([{ authorization: REDACTED, nested: { apiKey: REDACTED, note: `Bearer ${REDACTED}` }, list: [`password=${REDACTED}`], count: 2 }]);
    expect(redactValue({ "api key": fake("key"), title: "Draft" })).toEqual({ "api key": REDACTED, title: "Draft" });
    const userinfo = ["test-user", fake("password")].join(":");
    expect(redactValue({ url: `/api?key=${fake("key")}&public=1`, href: `https://${userinfo}@example.test/x` }))
      .toEqual({ url: `/api?key=${REDACTED}&public=1`, href: "https://example.test/x" });
  });
});

describe("redactEvent", () => {
  it("redacts console arguments and error details, and leaves network events as catchfn redacted them", () => {
    const consoleEvent: EvidenceEvent = {
      schemaVersion: 1, kind: "console", seq: 0, timestamp: 1, level: "log",
      args: ["signed in", { user: "ann", token: fake("token"), headers: { Cookie: fake("cookie") } }],
    };
    const errorEvent: EvidenceEvent = {
      schemaVersion: 1, kind: "error", seq: 1, timestamp: 2, source: "unhandledrejection", name: `token=${fake("name")}`,
      message: `request failed: secret=${fake("secret")}`, stack: `Error: password: ${fake("password")}\n    at send (app.ts:3:1)`,
      value: { session: fake("session"), reason: "timeout" },
    };
    const networkEvent: EvidenceEvent = {
      schemaVersion: 1, kind: "network", seq: 2, timestamp: 3, transport: "fetch", method: "GET", url: "/api/fail", status: 500,
    };

    const redactedConsole = redactEvent(consoleEvent);
    expect(redactedConsole).toEqual({ ...consoleEvent, args: ["signed in", { user: "ann", token: REDACTED, headers: { Cookie: REDACTED } }] });
    const redactedError = redactEvent(errorEvent);
    expect(redactedError).toEqual({
      ...errorEvent, name: `token=${REDACTED}`, message: `request failed: secret=${REDACTED}`, stack: `Error: password: ${REDACTED}\n    at send (app.ts:3:1)`,
      value: { session: REDACTED, reason: "timeout" },
    });
    expect(redactEvent(networkEvent)).toBe(networkEvent);
    // A value logged in the argument after its name, or taken by a placeholder right after it, is masked whole.
    const split = (args: EvidenceEvent & { kind: "console" } extends { args: infer A } ? A : never): unknown =>
      (redactEvent({ ...consoleEvent, args }) as { args: unknown }).args;
    expect(split(["token:", fake("token")])).toEqual(["token:", REDACTED]);
    expect(split(["Authorization: %s", `Bearer ${fake("bearer")}`])).toEqual(["Authorization: %s", REDACTED]);
    // Every argument printed after a name is masked whole; one printed before it is kept.
    expect(split(["user %s, password: %s, %d%%", "ann", fake("password"), 3])).toEqual(["user %s, password: %s, %d%%", "ann", REDACTED, REDACTED]);
    expect(split(["count:", 3])).toEqual(["count:", 3]);
    // Still catchfn evidence events v1, and the recorded events are left as they were.
    for (const event of [redactedConsole, redactedError]) expect(validateEvidenceEvent(event)).toEqual([]);
    expect(JSON.stringify(consoleEvent)).toContain(fake("token"));
  });
});

describe("console redaction as the printed message", () => {
  // One obviously fake value, built at runtime, that must never come out.
  const leak = fake("leak");
  const userinfo = (password: string): string => ["test-user", password].join(":");
  const consoleArgs = (args: unknown[]): unknown =>
    (redactEvent({ schemaVersion: 1, kind: "console", seq: 0, timestamp: 1, level: "log", args } as EvidenceEvent) as { args: unknown }).args;
  const cases: [string, unknown[], unknown[]][] = [
    ["a placeholder after Bearer", ["Authorization: Bearer %s", leak], [`Authorization: ${REDACTED}`, REDACTED]],
    ["a placeholder inside a Cookie line", ["Cookie: sid=%s; theme=dark", leak], [`Cookie: ${REDACTED}`, REDACTED]],
    ["a Set-Cookie line", ["Set-Cookie: sid=%s", leak], [`Set-Cookie: ${REDACTED}`, REDACTED]],
    ["a Proxy-Authorization value in the argument", ["Proxy-Authorization: %s", `Basic ${leak}`], ["Proxy-Authorization: %s", REDACTED]],
    ["the argument after a header name", ["Authorization:", `Bearer ${leak}`], ["Authorization:", REDACTED]],
    ["a lowercase scheme", [`sending bearer ${leak}`], [`sending bearer ${REDACTED}`]],
    ["an uppercase scheme", [`BEARER ${leak}`], [`BEARER ${REDACTED}`]],
    ["a scheme and its credential in two arguments", ["retrying with bearer", leak], ["retrying with bearer", REDACTED]],
    ["a Digest line", [`digest username="ann", response="${leak}"`], [`digest ${REDACTED}`]],
    ["user info holding @", [`https://${userinfo(`p@${leak}`)}@example.test/x`], ["https://example.test/x"]],
    ["scheme-relative user info", [`//${userinfo(leak)}@example.test/x`], ["//example.test/x"]],
    ["WebSocket user info", [`ws://${userinfo(leak)}@example.test/socket`], ["ws://example.test/socket"]],
    ["a percent-encoded parameter name", [`GET /api?access%5Ftoken=${leak}&%6Bey=${leak}&page=2`], [`GET /api?access%5Ftoken=${REDACTED}&%6Bey=${REDACTED}&page=2`]],
    ["escaped JSON", [`sent {\\"token\\":\\"${leak}\\"}`], [`sent {\\"token\\":\\"${REDACTED}\\"}`]],
    ["doubly escaped JSON", [`sent {\\\\\\"token\\\\\\":\\\\\\"${leak}\\\\\\"}`], [`sent {\\\\\\"token\\\\\\":\\\\\\"${REDACTED}\\\\\\"}`]],
    ["a quoted value with an escaped line break", [`password: "a\\\n${leak}"`], [`password: "${REDACTED}"`]],
    ["an object taken by %o", ["session: %o", { id: leak }], ["session: %o", REDACTED]],
    // Chromium prints %j as written, so where the value after the name is, is unknown: every argument after it on its line goes.
    ["%j after a name, and every argument after it", ["token: %j, page %d", leak, 2], [`token: ${REDACTED}, page %d`, REDACTED, REDACTED]],
    ["%j before a header line", ["detail %j, Authorization: Bearer %s", leak, "details"], ["detail %j, Authorization: [REDACTED]", REDACTED, REDACTED]],
    ["a scheme before %j", ["retrying with bearer %j", leak], [`retrying with bearer ${REDACTED}`, REDACTED]],
    ["a scheme before an object", ["retrying with bearer %o", { id: leak }], ["retrying with bearer %o", REDACTED]],
    ["a header line a quote opens", [`received "Cookie: id=a; refresh=${leak}"`], [`received "Cookie: ${REDACTED}"`]],
    ["an escaped header line a quote opens", [`sent {\\"note\\":\\"Cookie: id=a; refresh=${leak}\\"}`], [`sent {\\"note\\":\\"Cookie: ${REDACTED}\\"}`]],
    ["a header line in a JSON string, and the argument after it", ['saved {"note":"Cookie: id=%s","status":"%s"}', leak, "ready"], [`saved {"note":"Cookie: ${REDACTED}","status":"%s"}`, REDACTED, REDACTED]],
    ["%j and spaces before a separator", ["password: %j  , status %s", leak], [`password: ${REDACTED}, status %s`, REDACTED]],
    ["%j in a bracketed value", ["session: [%j], status %s", leak], [`session: ${REDACTED}, status %s`, REDACTED]],
    ["%j in a quoted value", ['saved {"password":"%j notes","status":"%s"}', leak], [`saved {"password":"${REDACTED}","status":"%s"}`, REDACTED]],
    ["%j before a line break", ["token: %j\n", leak], [`token: ${REDACTED}\n`, REDACTED]],
    ["%j before a line break and a placeholder", ["token: %j\n%s", leak], [`token: ${REDACTED}\n%s`, REDACTED]],
    ["a header line holding %j before a line break", ["Authorization: Bearer %j\n", leak], [`Authorization: ${REDACTED}\n`, REDACTED]],
    ["user info after extra slashes", ["GET https:///%s@example.test/api", userinfo(leak)], ["GET https:///example.test/api", REDACTED]],
    ["%j on a line before a header", ["detail %j\nAuthorization: Bearer %s\n", "test-diagnostic", leak], ["detail %j\nAuthorization: [REDACTED]\n", REDACTED, REDACTED]],
    ["%j on a line before a Cookie line", ["detail %j\nCookie: %s\n", "test-diagnostic", leak], ["detail %j\nCookie: %s\n", REDACTED, REDACTED]],
    ["%j in URL user info", [`GET https://${userinfo("%j")}@example.test/file\n`, leak], ["GET https://example.test/file\n", REDACTED]],
    ["%j in a key parameter", ["GET /x?key=%j&view=summary\n", leak], [`GET /x?key=${REDACTED}&view=summary\n`, REDACTED]],
    ["a Digest line after %j", [`Digest %j, response="${leak}"`, "test-user"], [`Digest ${REDACTED}`, REDACTED]],
    ["a Digest line after an object", [`Digest %o, response="${leak}"`, { user: "test-user" }], [`Digest ${REDACTED}`, REDACTED]],
    ["a JSON-escaped tab after Bearer", ['{"note":"Bearer\\t%s"}', leak], ['{"note":"Bearer\\t%s"}', REDACTED]],
    ["an embedded JSON-escaped tab after Bearer", ['saved {"note":"Bearer\\t%s"}', leak], ['saved {"note":"Bearer\\t%s"}', REDACTED]],
    ["a scheme spelled with a JSON escape before a placeholder", ['{"note":"\\u0042earer %s"}', leak], ['{"note":"Bearer %s"}', REDACTED]],
    ["a scheme spelled with a doubly escaped JSON escape", [`sent \\\\u0042earer ${leak}`], [`sent \\\\u0042earer ${REDACTED}`]],
    ["user info after JSON-escaped slashes", [`GET https:\\/\\/${userinfo(leak)}@example.test/x`], ["GET https:\\/\\/example.test/x"]],
    ["an embedded quoted name with a suffix", [`saved {"token!":"${leak}","user":"ann"}`], [`saved {"token!":"${REDACTED}","user":"ann"}`]],
    ["an escaped embedded quoted name with a suffix", [`saved {\\"token!\\":\\"${leak}\\",\\"user\\":\\"ann\\"}`], [`saved {\\"token!\\":\\"${REDACTED}\\",\\"user\\":\\"ann\\"}`]],
    ["an embedded quoted name longer than 200 characters", [`saved {"token ${"x ".repeat(110)}end":"${leak}","user":"ann"}`], [`saved {"token ${"x ".repeat(110)}end":"${REDACTED}","user":"ann"}`]],
    ["a name taken by a placeholder", ["%s: %s", "password", leak], ["%s: %s", "password", REDACTED]],
    // A %c argument has no width in the message, so at a cue's place it counts as after it.
    ["a name in the format before %c", ["%ctoken: %s", "color: red", leak], ["%ctoken: %s", REDACTED, REDACTED]],
    ["%c before a header holding %j", ["%cCookie: %j", `--private: ${leak}`, leak], ["%cCookie: [REDACTED]", REDACTED, REDACTED]],
    ["%c before a percent-encoded key", ["%c?%6Bey=%j", `--private: ${leak}`, leak], [`%c?%6Bey=${REDACTED}`, REDACTED, REDACTED]],
    ["an object after a name", ["token:", { a: leak }], ["token:", REDACTED]],
    ["a named argument holding a separator", ["password:", `prefix,${leak}`], ["password:", REDACTED]],
    ["a placeholder value holding a separator", ["password: %s", `prefix,${leak}`], ["password: %s", REDACTED]],
    ["a placeholder value starting with a line break", ["token: %s", `\n${leak}`], ["token: %s", REDACTED]],
    ["a header value holding a line break", ["Cookie: %s", `a\n${leak}`], ["Cookie: %s", REDACTED]],
    ["a JSON key with a sensitive word before a dot", [JSON.stringify({ "session.id": leak })], [`{"session.id":"${REDACTED}"}`]],
    ["a JSON key spelled with an escape", [`{"pass\\u0077ord":"${leak}"}`], [`{"password":"${REDACTED}"}`]],
    ["a scheme spelled with a JSON escape", [`{"note":"\\u0042earer ${leak}"}`], [`{"note":"Bearer ${REDACTED}"}`]],
    ["a format text named by an argument", ["%s: " + leak, "token"], [`%s: ${REDACTED}`, "token"]],
    ["a credential running from an argument into the format", ["Bearer %s" + leak, "prefix"], [`Bearer ${REDACTED}`, REDACTED]],
    ["a name split by a placeholder", ["pass%s: " + leak, "word"], [`pass%s: ${REDACTED}`, REDACTED]],
    ["a scheme after a scheme-like word", [`token Bearer ${leak}`, `Negotiate Bearer ${leak}`], [`token ${REDACTED} ${REDACTED}`, REDACTED]],
    ["a key parameter after another parameter", [`GET /api?page=2;key=${leak}`], [`GET /api?page=2;key=${REDACTED}`]],
    ["a %c argument a name takes", ["token: %c", `--private: ${leak}`], ["token: %c", REDACTED]],
    ["a JSON format with an escaped name", ['{"pass\\u0077ord":"%s"}', leak], ['{"password":"[REDACTED]"}', REDACTED]],
    ["an escaped JSON name inside a longer line", [`saved {"pass\\u0077ord":"${leak}"}`], [`saved {"pass\\u0077ord":"${REDACTED}"}`]],
    ["a lowercase value after a capitalized Token", [`HTTP Token ${leak.replaceAll("-", "")}`], [`HTTP Token ${REDACTED}`]],
    ["a parameter name with a malformed escape", [`GET /api?%74oken%ZZ=${leak}`], [`GET /api?%74oken%ZZ=${REDACTED}`]],
    ["a key value holding a semicolon", [`GET /api?key=prefix;${leak}&ok=1`], [`GET /api?key=${REDACTED}&ok=1`]],
    ["a key parameter inside a parameter value", [`GET /login?next=/x?key=${leak}&page=2`], [`GET /login?next=/x?key=${REDACTED}&page=2`]],
    ["an embedded JSON member named before a dot", [`saved {"session.id":"${leak}","user":"ann"}`], [`saved {"session.id":"${REDACTED}","user":"ann"}`]],
    // Whatever the format's text around a name says the value is, every argument printed after the name goes.
    ["%j then a percent-encoded key an empty argument fills", ["detail %j ?%6Bey=%s", "", leak], [`detail %j ?%6Bey=${REDACTED}`, REDACTED, REDACTED]],
    ["%j then a percent-encoded key a blank argument fills", ["detail %j ?%6Bey=%s", " ", leak], [`detail %j ?%6Bey=${REDACTED}`, REDACTED, REDACTED]],
    ["%j then a percent-encoded password parameter", ["detail %j &pass%77ord=%s", "", leak], [`detail %j &pass%77ord=${REDACTED}`, REDACTED, REDACTED]],
    ["%j then user info a blank argument fills", ["detail %j //user:%s@example.test", " ", leak], ["detail %j //example.test", REDACTED, REDACTED]],
    ["user info a placeholder fills, its value holding a slash", ["GET https://test-user:%s@example.test/x", `a/${leak}`], ["GET https://example.test/x", REDACTED]],
    ["an apostrophe inside a double-quoted name", ['{"pass' + "word':hint" + '":"%s"}', leak], [REDACTED, REDACTED]],
    ["a specifier inside a Bearer credential", ["Bearer x%j", leak], [`Bearer ${REDACTED}`, REDACTED]],
    ["a specifier inside a Basic credential", ["Basic ab%j", leak], [`Basic ${REDACTED}`, REDACTED]],
    ["a specifier inside a lowercase token credential", ["token abc%j", leak], [`token ${REDACTED}`, REDACTED]],
    ["a specifier inside a credential, a placeholder after it", ["Bearer x%j %s", leak, "test-diagnostic"], [`Bearer ${REDACTED} %s`, REDACTED, REDACTED]],
    // A masked part of the message that the format or another argument closes takes the argument it runs out of.
    ["user info the format closes", ["%s@example.test/x", `https://${userinfo(leak)}`], ["example.test/x", REDACTED]],
    ["a card number split across arguments", ["%s %s", "4111 1111", "1111 1111"], ["XXXX-XXXX-XXXX-XXXX", REDACTED, REDACTED]],
    ["a card number split across trailing arguments", ["card", "4111 1111", "1111 1111"], ["card", REDACTED, REDACTED]],
    // A `%` letter that may have taken an argument leaves which one a later name is for uncertain: all after it go.
    ["%j, a placeholder, then a header", ["%j %s Authorization: %s", leak, "test-other"], ["%j %s Authorization: %s", REDACTED, REDACTED]],
    ["%j, a placeholder, then a Cookie line", ["%j %s Cookie: %s", leak, "test-other"], ["%j %s Cookie: %s", REDACTED, REDACTED]],
    ["%j, a placeholder, then user info", ["%j %s https://test-user:%s@example.test", leak, "test-other"], ["%j %s https://example.test", REDACTED, REDACTED]],
    ["%j, a placeholder, then a key parameter", ["%j %s /api?key=%s", leak, "test-other"], [`%j %s /api?key=${REDACTED}`, REDACTED, REDACTED]],
    ["%j then user info holding quotes", ['detail %j https://test-user:"%s"@example.test/api', leak], ['detail %j https://example.test/api', REDACTED]],
    ["%j then user info holding apostrophes", ["detail %j https://test-user:'%s'@example.test/api", leak], ["detail %j https://example.test/api", REDACTED]],
    ["%j then user info holding angle brackets", ["detail %j https://test-user:<%s>@example.test/api", leak], ["detail %j https://example.test/api", REDACTED]],
    ["user info holding quotes written out", [`GET https://test-user:"${leak}"@example.test/api`], ["GET https://example.test/api"]],
    ["user info holding a backslash after %j", [String.raw`detail %j custom://test-user:\%s@example.test`, leak], ["detail %j custom://example.test", REDACTED]],
    ["an escaped quote inside a quoted name", [String.raw`saved {"plain":"session active","':session\":token":"${leak}","ok":"ready"}`], [String.raw`saved {"plain":"session active","':${REDACTED}":${REDACTED}":"${REDACTED}","ok":"ready"}`]],
    ["an escaped embedded JSON member named before a dot", [`saved {\\"session.id\\":\\"${leak}\\"}`], [`saved {\\"session.id\\":\\"${REDACTED}\\"}`]],
  ];

  it.each(cases)("masks %s", (_name, args, expected) => {
    const redacted = consoleArgs(args);
    expect(JSON.stringify(redacted)).not.toContain(leak);
    expect(redacted).toEqual(expected);
  });

  it("masks Basic credentials whose base64 is all lowercase", () => {
    const lowercase = Buffer.from(["j", "a"].join(":")).toString("base64");
    expect(lowercase).toMatch(/^[a-z]+$/);
    expect(redactText(`basic ${lowercase}`)).toBe(`basic ${REDACTED}`);
  });

  it("masks an event whole, and keeps it, when its JSON is nested too deep to redact", () => {
    const deep = `${"[".repeat(50_000)}${JSON.stringify({ token: leak })}${"]".repeat(50_000)}`;
    const errorEvent = { schemaVersion: 1, kind: "error", seq: 1, timestamp: 2, source: "error", message: deep } as EvidenceEvent;
    expect(JSON.stringify(consoleArgs([deep]))).not.toContain(leak);
    expect(JSON.stringify(redactEvent(errorEvent))).not.toContain(leak);
  });

  it("masks an embedded name whose double quotes hold apostrophes, escaped or not, in console and error events", () => {
    const names = [
      ...["pass" + "word':hint", "pass" + "word':token':session", "note':pass" + "word"].map((name) => `"${name}"`),
      // A single-quoted name holding a double quote is read whole.
      ...["pass" + 'word"!', 'session "main"', 'token"x', 'api key" hint', 'session".id'].map((name) => `'${name}'`),
    ];
    for (const name of names) {
      const text = `saved {${name}:"${leak}","user":"ann"}`;
      for (const written of [text, JSON.stringify(text).slice(1, -1)]) {
        const redacted = redactText(written);
        expect(redacted).not.toContain(leak);
        expect(redacted).toMatch(/^saved \{\\?["']/);
        expect(redacted).toMatch(/user\\?":\\?"ann\\?"\}$/);
        const error = { schemaVersion: 1, kind: "error", seq: 1, timestamp: 2, source: "error", message: written } as EvidenceEvent;
        expect(JSON.stringify(redactEvent(error))).not.toContain(leak);
      }
    }
    // An apostrophe that closes its own name after a quoted text is read as before.
    expect(redactText(`saved "note" {'token':'${leak}','user':'ann'}`)).toBe(`saved "note" {'token':'${REDACTED}','user':'ann'}`);
  });

  it("masks every argument printed after a sensitive word, scheme or URL part, and keeps those before it", () => {
    expect(consoleArgs(["basic setup done", "token expired"])).toEqual(["basic setup done", REDACTED]);
    expect(consoleArgs(["status %s, password: %s, retry %d", "ok", `${leak}%test`, 3])).toEqual(["status %s, password: %s, retry %d", "ok", REDACTED, REDACTED]);
    expect(consoleArgs(["GET /x?session=%E2%9C%93, status %o", { status: 200 }])).toEqual([`GET /x?session=${REDACTED} status %o`, REDACTED]);
  });

  it("keeps prose and the values nothing names", () => {
    expect(consoleArgs(["basic setup done"])).toEqual(["basic setup done"]);
    expect(consoleArgs(["user %s logged in %d times", "ann", 3])).toEqual(["user %s logged in %d times", "ann", 3]);
    expect(consoleArgs(["100%% done, %s", "ok", "extra"])).toEqual(["100%% done, %s", "ok", "extra"]);
    expect(consoleArgs([`{"note":"ok"} %s`, "page"])).toEqual([`{"note":"ok"} %s`, "page"]);
    // A path holding `//` and `@` is not user info, written out or JSON-escaped.
    expect(consoleArgs(["GET https://example.test/api//alice@example.test", "GET https:\\/\\/example.test\\/api\\/\\/alice@example.test"]))
      .toEqual(["GET https://example.test/api//alice@example.test", "GET https:\\/\\/example.test\\/api\\/\\/alice@example.test"]);
    expect(redactText('saved {"note":"Cookie: id=%s","status":"ready"}')).toBe(`saved {"note":"Cookie: ${REDACTED}","status":"ready"}`);
    expect(consoleArgs(["loaded %s in %d ms", "/api/items?page=2", 12])).toEqual(["loaded %s in %d ms", "/api/items?page=2", 12]);
  });

  it("masks every argument after a specifier of the format when a name or scheme follows it, whatever the placeholder took", () => {
    for (const args of [["detail %j\nCookie: %s\n", " ", leak], ["detail %j\nBearer %s\n", "", leak], ["detail %j\ntoken: %s", "\t", leak], ["detail %j\n/api?key=%s&ok=1", "", leak]]) {
      const redacted = consoleArgs(args) as unknown[];
      expect(JSON.stringify(redacted)).not.toContain(leak);
      expect(redacted.slice(1)).toEqual([REDACTED, REDACTED]);
      expect(redacted[0]).toMatch(/^detail %j\n/);
    }
  });

  it("masks a value that only looks like a specifier where nothing else is printed in its place", () => {
    expect(redactText("token: %x")).toBe(`token: ${REDACTED}`);
    expect(redactText('password: "%s "')).toBe(`password: "${REDACTED}"`);
    expect(redactText("Cookie: %x")).toBe(`Cookie: ${REDACTED}`);
    expect(redactText('saved {"password":"%x","note":"ready"}')).toBe(`saved {"password":"${REDACTED}","note":"ready"}`);
    expect(redactText(`GET https:///${userinfo(leak)}@example.test/api`)).toBe("GET https:///example.test/api");
  });
});
