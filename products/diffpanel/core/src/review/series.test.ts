import { Ajv2020 } from "ajv/dist/2020.js";
import { describe, expect, it } from "vitest";
import { reviewRequestJsonSchema, validateReviewRequest } from "../index.js";

type Json = Record<string, unknown>;

function reportItem(id: string, report: Json = {}): Json {
  return {
    id, type: "report", title: `Report ${id}`, summary: "Ran.",
    report: { source: "Example routine", blocks: [{ type: "text", text: "Nothing to add." }], ...report },
  };
}

function makeRequest(...items: Json[]): Json {
  return {
    schema: "diffpanel.review/1", reviewId: "example-status", revision: 1, title: "Example status", ask: "Read it.",
    requestedBy: { agent: "Example agent" }, createdAt: "2026-01-05T06:00:00Z", groups: [], items,
  };
}

const series = { id: "daily-status", title: "Daily status" };

function errorsOf(request: Json): string[] {
  const result = validateReviewRequest(request);
  return result.valid ? [] : result.errors;
}

describe("report series", () => {
  it("accepts a report with a series and an instance date, and one without a series", () => {
    expect(validateReviewRequest(makeRequest(reportItem("one", { series, instanceDate: "2026-01-05" }))).valid).toBe(true);
    expect(validateReviewRequest(makeRequest(reportItem("one", { series }))).valid).toBe(true);
    expect(validateReviewRequest(makeRequest(reportItem("one"))).valid).toBe(true);
  });

  it("names the JSON path of an instance date with no series", () => {
    expect(errorsOf(makeRequest(reportItem("one", { instanceDate: "2026-01-05" }))))
      .toEqual(["$.items[0].report.instanceDate: An instance date needs a series"]);
  });

  it.each(["2026-02-30", "2026-13-01", "05/01/2026", "2026-1-5", "2026-01-05T06:00:00Z", ""])("rejects the date %j", (instanceDate) => {
    const errors = errorsOf(makeRequest(reportItem("one", { series, instanceDate })));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/^\$\.items\[0\]\.report\.instanceDate: /);
  });

  it("accepts a leap day and rejects a day that is not in a common year", () => {
    expect(validateReviewRequest(makeRequest(reportItem("one", { series, instanceDate: "2028-02-29" }))).valid).toBe(true);
    expect(errorsOf(makeRequest(reportItem("one", { series, instanceDate: "2026-02-29" })))).toHaveLength(1);
  });

  it("names the JSON path of a missing or blank series id or title", () => {
    expect(errorsOf(makeRequest(reportItem("one", { series: { title: "Daily status" } }))))
      .toEqual(["$.items[0].report.series.id: Invalid input: expected string, received undefined"]);
    expect(errorsOf(makeRequest(reportItem("one", { series: { id: "daily-status" } }))))
      .toEqual(["$.items[0].report.series.title: Invalid input: expected string, received undefined"]);
    expect(errorsOf(makeRequest(reportItem("one", { series: { id: " ", title: "Daily status" } }))))
      .toEqual(["$.items[0].report.series.id: Expected non-blank text"]);
  });

  it("rejects an unknown series field", () => {
    expect(errorsOf(makeRequest(reportItem("one", { series: { ...series, color: "red" } }))))
      .toEqual(["$.items[0].report.series.color: Unknown field"]);
  });

  it("rejects two reports of one series on one date in a review, naming the series and the date", () => {
    const errors = errorsOf(makeRequest(
      reportItem("one", { series, instanceDate: "2026-01-05" }),
      reportItem("two", { series, instanceDate: "2026-01-05" }),
    ));
    expect(errors).toEqual(["$.items[1].report.instanceDate: Series daily-status already has an instance on 2026-01-05 in this review"]);
  });

  it("allows one series on different dates, and two series on one date, in a review", () => {
    expect(validateReviewRequest(makeRequest(
      reportItem("one", { series, instanceDate: "2026-01-05" }),
      reportItem("two", { series, instanceDate: "2026-01-06" }),
      reportItem("three", { series: { id: "weekly-pulse", title: "Weekly Pulse" }, instanceDate: "2026-01-05" }),
    )).valid).toBe(true);
  });
});

describe("the exported JSON Schema", () => {
  const schema = reviewRequestJsonSchema();
  const validate = new Ajv2020({ strict: false, validateFormats: false }).compile(schema);

  it("lists the series fields on a report", () => {
    const properties = JSON.stringify(schema);
    expect(properties).toContain('"instanceDate"');
    expect(properties).toContain('"series"');
    expect(properties).toContain('"dependentRequired":{"instanceDate":["series"]}');
  });

  it("accepts the valid requests", () => {
    for (const report of [{ series, instanceDate: "2026-01-05" }, { series }, {}]) {
      expect(validate(makeRequest(reportItem("one", report)))).toBe(true);
    }
  });

  it("rejects an instance date with no series and a series with no title", () => {
    expect(validate(makeRequest(reportItem("one", { instanceDate: "2026-01-05" })))).toBe(false);
    expect(validate(makeRequest(reportItem("one", { series: { id: "daily-status" } })))).toBe(false);
  });
});
