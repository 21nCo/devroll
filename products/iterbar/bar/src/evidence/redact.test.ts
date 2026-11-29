import { validateEvidenceEvent, type EvidenceEvent } from "catchfn";
import { describe, expect, it } from "vitest";
import { REDACTED, redactEvent, textCue } from "./redact.js";

// Obviously fake values, built at runtime so no committed literal looks like a credential.
const fake = (name: string): string => ["test", name, "value"].join("-");
// The one value that must never come out; it holds no cue of its own.
const leak = fake("leak");
const pw = ["pass", "word"].join("");
const userinfo = (password: string): string => ["test-user", password].join(":");
const percentEncoded = (text: string): string => text.replace(/[a-z]/g, (char) => `%${char.codePointAt(0)!.toString(16)}`);
const unicodeEscaped = (text: string): string => text.replace(/[a-z]/g, (char) => `\\u00${char.codePointAt(0)!.toString(16)}`);

type ConsoleEvent = Extract<EvidenceEvent, { kind: "console" }>;
type ErrorEvent = Extract<EvidenceEvent, { kind: "error" }>;
const consoleEvent = (args: unknown[]): ConsoleEvent =>
  ({ schemaVersion: 1, kind: "console", seq: 0, timestamp: 1, level: "log", args }) as ConsoleEvent;
const consoleArgs = (args: unknown[]): unknown => (redactEvent(consoleEvent(args)) as ConsoleEvent).args;
const errorEvent = (fields: Partial<ErrorEvent>): ErrorEvent =>
  ({ schemaVersion: 1, kind: "error", seq: 1, timestamp: 2, source: "error", message: "failed", ...fields }) as ErrorEvent;

describe("console events with a credential cue", () => {
  // Each shape has every argument replaced whole, keeping the arity, whatever Chromium's format specifiers do with it.
  const cases: [string, unknown[]][] = [
    ["a sensitive name and a placeholder", ["Authorization: Bearer %s", leak]],
    ["a placeholder in a Cookie line", ["Cookie: sid=%s; theme=dark", leak]],
    ["a lowercase bearer", [`sending bearer ${leak}`]],
    ["the header in one argument and the value in the next", ["Authorization: %s", `Bearer ${leak}`]],
    ["a name in the argument before the value", ["saved", { id: 1 }, "token", leak]],
    ["a name nested in an object's text", [{ note: `Cookie: sid=${leak}` }]],
    ["%_ splitting the name", [`${pw.slice(0, 4)}%_${pw.slice(4)}: %s`, "unused", leak]],
    ["an unknown letter splitting the name", [`${pw.slice(0, 4)}%z${pw.slice(4)}=%s`, leak]],
    ["the name split across arguments", ["%s%s: %s", "pass", "word", leak]],
    ["the name split around a substituted argument", ["pa%sord: %s", "ssw", leak]],
    ["%c inside the name", ["auth%cToken=%s", "color:red", leak]],
    ["%j before the header", ["detail %j, Authorization: Bearer %s", leak, "details"]],
    ["a percent-encoded name", [`${percentEncoded(pw)}=%s`, leak]],
    ["a percent-encoded key parameter after %j", [`detail %j ?${percentEncoded("key")}=%s`, " ", leak]],
    ["a partly percent-encoded name", ["detail %j &pass%77ord=%s", "", leak]],
    ["a unicode-escaped name in JSON text", [`{"${unicodeEscaped(pw)}":"%s"}`, leak]],
    ["a unicode-escaped scheme", ['{"note":"\\u0042earer %s"}', leak]],
    ["escaped JSON in text", [`{\\"${pw}\\":\\"${leak}\\"}`]],
    ["a quoted Cookie line", [`received "Cookie: id=a; refresh=${leak}"`]],
    ["a quoted name with an apostrophe", [`saved {"${pw}':'v'${leak}","ok":"ready"}`]],
    ["a quoted name with a suffix", [`{"token!":"${leak}"}`]],
    ["a long quoted name", [`{"${"x".repeat(210)}_token_${"y".repeat(10)}":"${leak}"}`]],
    ["URL user info", ["GET //admin:%s@api.example.test/x", leak]],
    ["URL user info with @ in the password", [`https://${userinfo(`p@${leak}`)}@example.test/x`]],
    ["URL user info after %j", ["detail %j //user:%s@host", " ", leak]],
    ["a key parameter", [`GET /api?key=${leak}&public=1`]],
    ["Basic credentials in the next argument", ["Basic %s", btoa(userinfo(leak))]],
    ["Basic before an unknown value", ["Basic ab%j", leak]],
    ["Bearer before an unknown value", ["Bearer x%j %s", leak, "kept"]],
    ["a capitalised Digest", [`Digest username="ann", response="${leak}"`]],
    ["a lowercase negotiate before a token", [`negotiate ${leak.toUpperCase()}`]],
    ["a name written as two words", [`api key: ${leak}`]],
    ["a camelCase name", [`authToken=${leak}`]],
    ["a plural name", [`passwords: ${leak}`]],
    ["a card number printed in pieces", ["%s %s", "4111 1111", "1111 1111"]],
    ["a card number printed across arguments", ["4111 1111", "1111 1111"]],
    ["a card number completed by a number", ["%s%d", "41111111", 11_111_111]],
    ["URL user info completed by the next argument", ["%s@example.test/x", `https://${userinfo(leak)}`]],
    ["Basic and its value as separate arguments", ["Basic", btoa(userinfo(leak))]],
    ["a scheme formed by a substituted argument", [`Bear%s ${leak}`, "er"]],
    ["a key parameter completed by an argument", ["GET /api?%s", `key=${leak}`]],
    ["a key parameter name completed by an argument", ["GET /api?ke%s", `y=${leak}`]],
    ["a raw quote in URL user info", [`GET https://${userinfo(`pa"${leak}`)}@example.test/x`]],
    ["a raw comma in URL user info", [`GET https://${userinfo(`pa,${leak}`)}@example.test/x`]],
    ["an apostrophe in URL user info", [`GET https://${userinfo(`pa'${leak}`)}@example.test/x`]],
    ["an angle bracket in URL user info", [`GET https://${userinfo(`pa<${leak}`)}@example.test/x`]],
    ["Basic credentials before a full stop", [`login failed with Basic ${btoa(userinfo(leak))}.`]],
    ["Basic credentials after the word basic", [`basic Basic ${btoa(userinfo(leak))}`]],
    ["base64url Basic credentials", [`Basic ${btoa(userinfo(`${leak}>>?`)).replace(/\+/g, "-").replace(/\//g, "_")}`]],
    ["a lowercase negotiate before a lowercase token", ["negotiate abc", leak]],
    ["a form-encoded key parameter", [`GET /api?+key+=${leak}`]],
    ...["passwordhash", "sessionid", "csrftoken", "accesstoken", "refreshtoken", "clientsecret", "newpassword", "PHPSESSID", "JSESSIONID"]
      .map((name): [string, unknown[]] => [`the compound name ${name}`, [`${name}=${leak}`]]),
    ...["oauth", "authentication", "tokenexpiry", "socialsecuritynumber"]
      .map((name): [string, unknown[]] => [`the name ${name}`, [`${name}=${leak}`]]),
    ["a quote and a comma in URL user info", [`GET https://${userinfo(`pa",${leak}`)}@example.test/x`]],
    ["an apostrophe and a comma in URL user info", [`GET https://${userinfo(`pa',${leak}`)}@example.test/x`]],
    ["a name split after %%", ["100%% %s%s=%s", "pass", "word", leak]],
    ["URL user info completed after %%", ["100%% %s%s@example.test", "x", `https://${userinfo(leak)}`]],
    ["Basic after a %c style", ["%cBasic %s", "color:green", btoa(userinfo(leak))]],
    ["a scheme completed after %j", ["%j Bear%s", `er ${leak}`]],
    ["a name completed after %j", ["%j tok%s", `en=${leak}`]],
    ["a unicode-escaped card number", ["4111111111111111".replace(/\d/g, (digit) => `\\u003${digit}`)]],
    ["a unicode-escaped card number in a member", [{ note: "4111111111111111".replace(/\d/g, (digit) => `\\u003${digit}`) }]],
    ["Basic before a plain token", [`Basic ${leak}`]],
    ["a lowercase basic before a plain token", [`basic ${leak}`]],
    ["Negotiate after a lowercase digest", [`digest negotiate ${leak}`]],
    ["a value printed into a sensitive path segment", ["GET /reset/token/%s", leak]],
    // URL user info as a URL parser reads it, whatever the password holds, and JSON text read member by member.
    ["a quote and a brace in URL user info", [`fetch https://${userinfo(`pa"}${leak}`)}@example.test/x`]],
    ["a quote and a bracket in URL user info", [`fetch https://${userinfo(`pa"]${leak}`)}@example.test/x`]],
    ["a quoted member separator in URL user info", [`fetch https://${userinfo(`pa",app:${leak}`)}@example.test/x`]],
    ["URL user info with a quote and a bracket in JSON text", [JSON.stringify([`https://${userinfo(`pa"]${leak}`)}@example.test/x`])]],
    ["URL user info with a quote and a brace in a JSON member", [`saved ${JSON.stringify({ url: `https://${userinfo(`pa"}${leak}`)}@example.test` })}`]],
    ["a path-like sensitive member name in JSON text", [`text {"/auth":"${leak}"}`]],
    ["a path-like sensitive member name in JS text", [`text {'/auth':'${leak}'}`]],
    ["a URL with an access token used as a key", ["obj", { [`https://api.example.test/items?access_token=${leak}`]: 1 }]],
    ["a key holding a name and a value", [{ [`token=${leak}`]: 1 }]],
    ["URL user info holding JSON text", [`GET https://${userinfo(`["@"]${leak}`)}@example.test/x`]],
    ["a cue before logged stack text", ["token=%s\n    at f (http://localhost:5173/src/a.ts:1:2)", leak]],
    ["a tab in URL user info", [`fetch https://test-user:pa\t${leak}@example.test/x`]],
    ["a cue in a JSON member written twice", [`{"detail":"Bearer ${leak}","detail":"ready"}`]],
    ["a name across JSON members", [`received {"type":"api","key":"${leak}"}`]],
    ["a name starting with authentic", [`GET /items?authenticCode=${leak}`]],
    ["a percent-encoded name across JSON members", [`["a%70i","key","${leak}"]`]],
    ["more JSON values than are read", [`${"[] ".repeat(3000)}done`]],
    ["a key holding a name and a value after a space", [{ [`token ${leak}`]: 1 }]],
    ["a key holding a name and a value after dashes", [{ [`token-${leak}`]: 1 }]],
  ];

  it.each(cases)("%s", (_, args) => {
    const out = consoleArgs(args) as unknown[];
    expect(JSON.stringify(out)).not.toContain(leak);
    expect(out).toEqual(args.map(() => REDACTED));
  });

  it("keeps the event a catchfn evidence event v1, and leaves the recorded event as it was", () => {
    const event = consoleEvent(["token:", leak]);
    const out = redactEvent(event);
    expect(out).toEqual({ ...event, args: [REDACTED, REDACTED] });
    expect(validateEvidenceEvent(out)).toEqual([]);
    expect(event.args).toEqual(["token:", leak]);
  });
});

describe("console events without a text cue", () => {
  it("replaces only a member under a sensitive key, whole", () => {
    expect(consoleArgs(["signed in", { user: { [pw]: leak }, id: 7 }])).toEqual(["signed in", { user: { [pw]: REDACTED }, id: 7 }]);
    expect(consoleArgs([{ apiKey: [leak], "Set-Cookie": leak, "api key": { a: leak }, title: "Draft" }]))
      .toEqual([{ apiKey: REDACTED, "Set-Cookie": REDACTED, "api key": REDACTED, title: "Draft" }]);
  });

  it("masks card numbers, as catchfn does", () => {
    expect(consoleArgs(["card 4111 1111 1111 1111", { note: "4111-1111-1111-1111" }])).toEqual(["card XXXX-XXXX-XXXX-XXXX", { note: "XXXX-XXXX-XXXX-XXXX" }]);
  });

  // Words that only look like names, paths and prose: posted byte-identical.
  const kept: [string, unknown[]][] = [
    ["a JSON url then an email", ['saved {"url":"https://api.example.test:8443","build":42,"owner":"ann@team.example.test","status":"ready"}']],
    ["Author", ["Author loaded", { id: 42 }]],
    ["basic as prose", ["basic setup done", { id: 43 }]],
    ["an auth path segment", ["GET /auth/session", { id: 44 }]],
    ["classname", ["classname changed", { id: 45 }]],
    ["plain diagnostics", ["fetch failed %d", 503, { route: "/api/items" }]],
    ["digest as prose", ["sha digest of the page", "tokenizer ready"]],
    ["a host named after a word", ["GET https://session.example.test/items?page=2"]],
    ["Vite's messages", ["[vite] connected."]],
    ["arguments printed apart that would spell a name together", ["status", "idle", "class", "name"]],
    ["a spaced JSON url then an email", ['saved {"url": "https://api.example.test", "owner": "ann@team.example.test"}']],
    ["an array of a url and an email", ['["https://api.example.test","ann@team.example.test"]']],
    ["an email after a path's double slash", ["GET https://example.test/api//alice@example.test"]],
    ["an auth path after an IPv6 host", ["GET https://[::1]/auth/session"]],
    ["words that start with a name", ["tokenizer ready", "secretary added", "authors listed", { id: 46 }]],
    ["numbers that form no card number", ["%s%d", "id", 42]],
    ["path parameters and an @ segment", ["GET /auth/session;v=2", "GET https://example.test/api/@session"]],
    ["words that start like auth", ["authority set", "authored by ann"]],
    ["a nested JSON url then an email", ['saved {"meta":{"url":"https://api.example.test"},"owner":"ann@team.example.test"}']],
    ["records holding a url and an email", ['[{"url":"https://api.example.test"},{"owner":"ann@team.example.test"}]']],
    ["nested arrays holding a url and an email", ['[["https://api.example.test"],["ann@team.example.test"]]']],
    ["ordinary words split by %_", ["Au%_thor loaded", "tokeni%_zer loaded"]],
    ["a scheme named file", ["/src/Bearer.js loaded"]],
    ["basic as prose before punctuation", ["this is basic.", "basic (default)"]],
    ["routes with a parenthesised segment", ["GET /app/(auth)/login", "GET https://example.test/src/(auth)/index.ts"]],
    ["ordinary words holding a name", ["possession of the draft", "obsession with retries", "carelessness and uselessness", { id: 1 }]],
    ["an array of a url, a number and an email", ['["https://api.example.test",42,"ann@team.example.test"]']],
    ["an array of a url, null, true and an email", ['["https://api.example.test",null,true,"ann@team.example.test"]']],
    ["prose before an array of a url, a number and an email", ['saved ["https://api.example.test",42,"ann@team.example.test"]']],
    ["a JS object url then an email", ["saved {url:'https://api.example.test',owner:'ann@team.example.test'}"]],
    ["a quoted route", ["GET '/auth/session'", 'GET "/auth/session"']],
    ["a time", ["at 12:34:56", "retry at 12:34"]],
    ["JSON arguments holding a url and an email", ['["https://example.test","ann@team.example.test"]', '["ok"]']],
    ["prose with an indented at", ["Diagnosis: why it failed\n    at noon"]],
    ["a host and port", ["GET https://api.example.test:8443/items", "connected to example.test:8443"]],
  ];

  it("masks a card number beside an escape as written, without treating it as encoded", () => {
    expect(consoleArgs(["GET /api/items?q=a%20b&order=4111111111111111"])).toEqual(["GET /api/items?q=a%20b&order=XXXX-XXXX-XXXX-XXXX"]);
  });

  it("replaces a member under a path-like or compound sensitive key", () => {
    expect(consoleArgs([{ "/session": leak, ssnlastfour: leak, classname: "row" }])).toEqual([{ "/session": REDACTED, ssnlastfour: REDACTED, classname: "row" }]);
  });

  it.each(kept)("%s", (_, args) => {
    expect(JSON.stringify(redactEvent(consoleEvent(args)))).toBe(JSON.stringify(consoleEvent(args)));
  });
});

// What a source location keeps: line and column numbers, never stack text, file names, paths or URLs.
const located = (out: unknown): void => {
  expect(JSON.stringify(out)).not.toMatch(/localhost|example\.test|https?:|src\/|\.ts|\.js|App\.tsx|\bat\s/);
};

describe("source locations", () => {
  it("keeps only the line:column pairs of stack text logged in a console argument", () => {
    const stack = "TypeError: boom\n    at f (http://localhost:5173/src/session.ts:12:3)\n    at g (C:\\src\\app.ts:4:5)\nh@http://localhost:5173/src/b.js:6:7";
    const out = consoleArgs(["    at load (http://localhost:5173/src/auth.ts:12:5)", { name: "TypeError", message: "boom", stack }]);
    expect(out).toEqual(["12:5", { name: "TypeError", message: "boom", stack: "12:3\n4:5\n6:7" }]);
    located(out);
  });

  it("reads stack text written in JSON, and masks a location with no line and column whole", () => {
    expect(consoleArgs([JSON.stringify({ stack: "Error: boom\n    at f (http://localhost:5173/src/a.ts:1:2)" })])).toEqual(["1:2"]);
    expect(consoleArgs([JSON.stringify({ stack: "Error: boom\n    at f (http://localhost:5173/src/a.ts:1:2)", id: 1 })])).toEqual(["1:2"]);
    expect(consoleArgs(["Error: boom\n    at load (/src/app.js:9)", { stack: "Error: boom\n    at <anonymous>" }])).toEqual([REDACTED, { stack: REDACTED }]);
    const crlf = "Error: boom\r\n    at f (C:\\src\\app.ts:9:4)  \r\n    at g (C:\\src\\app.ts:7:2)";
    expect(consoleArgs([crlf])).toEqual(["9:4\n7:2"]);
    const warning = ['Warning: Each child in a list should have a unique "key" prop.%s', "\n    in li (at App.tsx:9)"];
    expect(consoleArgs(warning)).toEqual([warning[0], REDACTED]);
  });

  it("keeps only the line:column pair of a source URL written in prose, and masks a key holding a frame", () => {
    const out = consoleArgs(["load failed (http://localhost:5173/src/a.ts:12:5) retrying", "see /src/b.ts:3 now"]);
    expect(out).toEqual(["load failed (12:5) retrying", `see ${REDACTED} now`]);
    located(out);
    expect(consoleArgs(["obj", { nested: { "    at load (/src/app.js:9:4)": 1 } }])).toEqual([REDACTED, REDACTED]);
    const forms = [
      "build failed src/components/App.tsx:12:5", "see ./src/a.ts:3:4", "load failed C:\\src\\app.ts:12:5", "error in App.tsx:12:5.",
      "failed http://localhost:5173/src/App.tsx?t=1700000000000:12:5", "load (https://example.test/a.js?mode=debug:12:3)",
      "at fn (\\\\server\\share\\a.ts:7:1)", "in App.tsx:9",
    ];
    const kept = consoleArgs(forms);
    expect(kept).toEqual([
      "build failed 12:5", "see 3:4", "load failed 12:5", "error in 12:5.", "failed 12:5", "load (12:3)", "at fn (7:1)", `in ${REDACTED}`,
    ]);
    expect(JSON.stringify(kept)).not.toMatch(/localhost|example\.test|https?:|src|\.ts|\.js|App\.tsx|server|share/);
    expect(consoleArgs([{ stack: "at fn (App.tsx:12:7)" }])).toEqual([{ stack: "at fn (12:7)" }]);
  });
});

describe("error events", () => {
  const frames = "    at f (http://localhost:5173/src/a.ts:1:2)\nload@http://localhost:5173/src/session.ts:3:4";

  it("replaces the message, name and value of an error with a cue, and keeps only line and column numbers", () => {
    const event = errorEvent({
      name: "Error", message: `token=${leak}`, value: { reason: "timeout" }, stack: `Error: token=${leak}\n${frames}`,
      filename: "http://localhost:5173/src/a.ts", lineno: 1, colno: 2,
    });
    const out = redactEvent(event);
    expect(out).toEqual({ ...event, name: REDACTED, message: REDACTED, value: REDACTED, stack: "1:2\n3:4", filename: REDACTED });
    expect(validateEvidenceEvent(out)).toEqual([]);
    located(out);
  });

  it("posts an error without a cue as it was, apart from its source locations", () => {
    const plain = errorEvent({
      name: "TypeError", message: "boom", stack: "TypeError: boom\n    at load (http://localhost:5173/src/session.ts:12:3)",
      filename: "http://localhost:5173/src/session.ts", lineno: 12, colno: 3,
    });
    const out = redactEvent(plain);
    expect(out).toEqual({ ...plain, stack: "12:3", filename: REDACTED });
    expect(validateEvidenceEvent(out)).toEqual([]);
    located(out);
  });

  it("keeps the frames catchfn collected with rewritten URLs as line:column pairs, and none from the copied message", () => {
    // catchfn rewrites stack URLs apart from the message, so the copied lines can differ from the message.
    const message = `boom\n    at fake (http://localhost:5173/src/a.ts?code=${leak}:7:7)`;
    const stack = [
      "Error: boom", "    at fake (http://localhost:5173/src/a.ts?code=%5BREDACTED%5D:7:7)",
      "    at load (http://localhost:5173/src/a.ts?token=%5BREDACTED%5D:21:9)", "    at async http://localhost:5173/src/b.ts:30:1",
      "    at <anonymous>",
    ].join("\n");
    const out = redactEvent(errorEvent({ name: "Error", message, stack })) as ErrorEvent;
    expect(out.stack).toBe("21:9\n30:1");
    expect(out.message).toBe("7:7");
    expect(JSON.stringify(out)).not.toContain(leak);
    located(out);
  });

  it("replaces the URLs and paths in an error's text, and takes no pair from a heading written like a frame", () => {
    const module = errorEvent({ name: "TypeError", message: "Failed to fetch dynamically imported module: http://localhost:5173/src/pages/Admin.tsx" });
    expect(redactEvent(module)).toEqual({ ...module, message: `Failed to fetch dynamically imported module: ${REDACTED}` });
    const heading = errorEvent({ name: "at stage", message: "/src/app.js:99:88", stack: "at stage: /src/app.js:99:88\n    at f (http://localhost:5173/src/a.ts:1:2)" });
    expect(redactEvent(heading)).toEqual({ ...heading, message: "99:88", stack: "1:2" });
    const query = errorEvent({ message: "Failed to load https://example.test/main.js?code=test-value, see ./Foo and C:\\src\\config.ts", value: { "https://example.test/src/private.js": "bad" } });
    expect(redactEvent(query)).toEqual({ ...query, message: `Failed to load ${REDACTED}, see ${REDACTED} and ${REDACTED}`, value: { [REDACTED]: "bad" } });
    const two = errorEvent({ message: "failed", value: { "https://example.test/a.js": "first", "https://example.test/b.js": "second" } });
    expect((redactEvent(two) as ErrorEvent).value).toEqual({ [REDACTED]: "first", [`${REDACTED} 2`]: "second" });
    const unnamed = errorEvent({ message: "failed\n    at f (http://localhost:5173/src/fake.ts:66:77)", stack: "Error: failed\n    at f (http://localhost:5173/src/fake.ts:66:77)\n    at g (http://localhost:5173/src/a.ts:11:22)" });
    expect((redactEvent(unnamed) as ErrorEvent).stack).toBe("11:22");
    const pair = errorEvent({ stack: "Error: failed\n    at render (https://example.test/app.js?v=:40:50,build:12:7)" });
    expect((redactEvent(pair) as ErrorEvent).stack).toBe("12:7");
    const native = errorEvent({ name: "Error", message: "connection failed", stack: "Error: connection failed\n    at tokenProvider (native)\n    at f (http://localhost:5173/src/a.ts:1:2)" });
    expect(redactEvent(native)).toEqual({ ...native, stack: "1:2" });
  });

  it("masks a location whole when no line and column can be verified", () => {
    const out = redactEvent(errorEvent({ stack: "Error: failed\n    at <anonymous>", filename: "http://localhost:5173/src/a.ts", lineno: 1.5, colno: 2 }));
    expect(out).toEqual(errorEvent({ stack: REDACTED, filename: REDACTED }));
    expect(validateEvidenceEvent(out)).toEqual([]);
  });

  it("finds a cue in the name, the value's text or a stack line that is not a frame", () => {
    for (const fields of [{ name: `Bearer ${leak}` }, { value: { note: `Cookie: ${leak}` } }, { stack: `Error: failed\n  secret: ${leak}` }]) {
      const out = redactEvent(errorEvent(fields)) as ErrorEvent;
      expect(out.message).toBe(REDACTED);
      expect(JSON.stringify(out)).not.toContain(leak);
    }
  });

  it("replaces only a member under a sensitive key of an error without a text cue", () => {
    const event = errorEvent({ message: "failed", value: { [pw]: leak, reason: "timeout" } });
    expect(redactEvent(event)).toEqual({ ...event, value: { [pw]: REDACTED, reason: "timeout" } });
    const compound = errorEvent({ message: "failed", value: { passwordhash: leak, reason: "timeout" } });
    expect(redactEvent(compound)).toEqual({ ...compound, value: { passwordhash: REDACTED, reason: "timeout" } });
    expect(consoleArgs([{ sessionid: leak, PHPSESSID: leak, title: "Draft" }])).toEqual([{ sessionid: REDACTED, PHPSESSID: REDACTED, title: "Draft" }]);
  });

  it("masks card numbers in the message, and keeps no frame holding one or URL user info", () => {
    const card = errorEvent({ message: "4111 1111\n1111 1111", stack: "Error: 4111 1111\n1111 1111\n    at load (http://localhost:5173/src/4111111111111111.js:1:2)" });
    expect(redactEvent(card)).toEqual({ ...card, message: "XXXX-XXXX-XXXX-XXXX", stack: "1:2" });
    const frame = errorEvent({ message: "boom", stack: `Error: boom\n    at load (https://${userinfo(`pa"}${leak}`)}@example.test/a.js:1:2)` });
    expect(redactEvent(frame)).toEqual({ ...frame, stack: "1:2" });
  });
});

describe("redactEvent", () => {
  it("leaves network events as catchfn redacted them", () => {
    const network = { schemaVersion: 1, kind: "network", seq: 2, timestamp: 3, transport: "fetch", method: "GET", url: "/api/fail", status: 500 } as EvidenceEvent;
    expect(redactEvent(network)).toBe(network);
  });

  it("masks an event whole, and keeps it, when its values are nested too deep to read", () => {
    let deep: unknown = { note: leak };
    for (let depth = 0; depth < 50_000; depth += 1) deep = [deep];
    expect(consoleArgs(["saved", deep])).toEqual([REDACTED, REDACTED]);
    const out = redactEvent(errorEvent({ message: "failed", value: deep as ErrorEvent["value"] })) as ErrorEvent;
    expect(out).toMatchObject({ kind: "error", seq: 1, message: REDACTED, value: REDACTED });
  });

  it("takes time linear in the text, also for the longest entry catchfn records", () => {
    const words = [
      "a".repeat(10_000), "Author".repeat(2000), `${"x-".repeat(5000)}=`, "a.".repeat(5000), `${"/-".repeat(5000)}=`, `${"/.".repeat(5000)}=`,
      `https://${"a".repeat(10_000)}=`, "%s".repeat(5000), "//".repeat(5000), `//${"@".repeat(10_000)}`, `?${"a".repeat(10_000)}`,
      "digest x ".repeat(1100), "basic ".repeat(2000), "\\".repeat(10_000), "\\u0041".repeat(2000), "%6B".repeat(5000), "%25".repeat(5000),
      `${"A".repeat(10_000)}a`, "1a".repeat(5000),
    ];
    const started = performance.now();
    for (const text of words) textCue(text);
    for (let event = 0; event < 100; event += 1) textCue("digest x ".repeat(1100));
    // Many seams where a split name could form, with the name nearby but never across one.
    const seams = consoleEvent(["Author%s ".repeat(3000), ...Array.from({ length: 3000 }, () => "x")]);
    for (let event = 0; event < 10; event += 1) redactEvent(seams);
    expect(performance.now() - started).toBeLessThan(1500);
  });
});
