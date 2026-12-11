import { expect, test } from "bun:test";
import { validate } from "./validate";

const career = `## Work Experience

### Engineer -- Alpha
**Dates:** March 2019 - August 2020

### Engineer -- Beta
**Dates:** September 2020 - January 2022

### Lead -- Alpha
**Dates:** February 2022 - Current
`;

const heading = (employer: string, role: string, dates: string) =>
  `\\headingBf{${employer}}{${dates}}\n\\headingIt{${role}}{}`;

const run = (careerDoc: string, ...blocks: string[]) =>
  validate(["\\begin{document}", ...blocks, "\\end{document}"].join("\n"), careerDoc).findings;
const findings = run;
const dates = (careerDoc: string, ...blocks: string[]) =>
  run(careerDoc, ...blocks).filter((f) => f.kind === "date").map((f) => f.token);

test("rejects dates swapped between employers with the same title", () => {
  const result = findings(career,
    heading("Alpha", "Engineer", "Sep 2020 - Jan 2022"),
    heading("Beta", "Engineer", "Mar 2019 - Aug 2020"),
  );
  expect(result.map(({ kind, line }) => [kind, line])).toEqual([
    ["date", 2], ["date", 2], ["date", 4], ["date", 4],
  ]);
});

test("rejects dates swapped between roles at the same employer", () => {
  const result = findings(career,
    heading("Alpha", "Engineer", "Feb 2022 - Present"),
    heading("Alpha", "Lead", "Mar 2019 - Aug 2020"),
  );
  expect(result.map(({ kind, line }) => [kind, line])).toEqual([
    ["date", 2], ["date", 2], ["date", 4], ["date", 4],
  ]);
});

test("accepts equivalent scoped ranges in month and year formats", () => {
  expect(findings(career,
    heading("Alpha", "Engineer", "03/2019 -- Aug. 2020"),
    heading("Beta", "Engineer", "2020 to 2022"),
    heading("Alpha", "Lead", "Feb 2022 - Present"),
  )).toEqual([]);
});

test("accepts nested headings and bullet entries for a dated role", () => {
  const nested = `## Work Experience

### Alpha
#### Engineer
**Dates:** March 2019 - August 2020

### Beta
- Engineer | September 2020 - January 2022
`;
  expect(findings(nested,
    heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"),
    heading("Beta", "Engineer", "Sep 2020 - Jan 2022"),
  )).toEqual([]);
});

test("rejects a reversed range within the same role", () => {
  const result = findings(career, heading("Alpha", "Engineer", "Aug 2020 - Mar 2019"));
  expect(result.map(({ kind, token }) => [kind, token])).toEqual([["date", "Aug 2020 - Mar 2019"]]);
});

// ---- layouts the first version of this patch rejected -----------------------

test("tenure on the employer heading with an undated role heading", () => {
  const mcd = `## Work Experience

### Alpha Corp
**Dates:** March 2019 - Present
**Title:** Senior Engineer
`;
  expect(run(mcd, "\\headingBf{Alpha Corp}{Mar 2019 -- Present}\n\\headingIt{Senior Engineer}{}")).toEqual([]);
  expect(dates(mcd, "\\headingBf{Alpha Corp}{Mar 2018 -- Present}\n\\headingIt{Senior Engineer}{}")).toEqual(["Mar 2018"]);
});

test.each([
  ["September 2015 through February 2019", "Sep 2015 - Feb 2019"],
  ["September 2015 until February 2019", "Sep 2015 - Feb 2019"],
  ["September 2015 \u2013 February 2019", "Sep 2015 - Feb 2019"],
  ["Sep 2015 - Feb 2019", "September 2015 through February 2019"],
  ["Sep 2015 - Feb 2019", "Sep 2015 until Feb 2019"],
  ["Sep 2015 - Feb 2019", "Sep 2015 \u2013 Feb 2019"],
  ["Sep 2015 - Feb 2019", "Sep 2015 -- Feb 2019"],
])("range written as %s in the career doc and %s on the resume", (source, written) => {
  const mcd = `## Work Experience\n\n### Engineer -- Alpha\n**Dates:** ${source}\n`;
  expect(run(mcd, heading("Alpha", "Engineer", written))).toEqual([]);
});

test("separate Start and End lines", () => {
  const mcd = `## Work Experience

### Engineer -- Alpha
**Start:** March 2019
**End:** August 2020
`;
  expect(run(mcd, heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"))).toEqual([]);
  // The endpoints have to come in order.
  expect(dates(mcd, heading("Alpha", "Engineer", "Aug 2020 - Mar 2019"))).toEqual(["Aug 2020 - Mar 2019"]);
});

test("table rows", () => {
  const mcd = `## Work Experience

| Role | Employer | Start | End |
|---|---|---|---|
| Engineer | Alpha | March 2019 | August 2020 |
| Engineer | Beta | September 2020 | January 2022 |
`;
  expect(run(mcd,
    heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"),
    heading("Beta", "Engineer", "Sep 2020 - Jan 2022"),
  )).toEqual([]);
  expect(dates(mcd, heading("Alpha", "Engineer", "Sep 2020 - Jan 2022"))).toEqual(["Sep 2020", "Jan 2022"]);
});

test("dates on the parent employer heading", () => {
  const mcd = `## Work Experience

### Alpha (March 2019 - Present)
#### Engineer
- Built the deploy pipeline
`;
  expect(run(mcd, heading("Alpha", "Engineer", "Mar 2019 - Present"))).toEqual([]);
  expect(dates(mcd, heading("Alpha", "Engineer", "Mar 2017 - Present"))).toEqual(["Mar 2017"]);
});

test("a parent heading lends only its own lines, never a sibling role's dates", () => {
  const mcd = `## Work Experience

### Alpha
**Dates:** March 2019 - Present
#### Engineer
**Dates:** March 2019 - August 2020
#### Lead
**Dates:** February 2022 - Current
`;
  expect(run(mcd,
    heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"),
    heading("Alpha", "Lead", "Feb 2022 - Present"),
  )).toEqual([]);
  // Engineer's dates on the Lead heading: only the parent's start date is its own.
  expect(dates(mcd, heading("Alpha", "Lead", "Mar 2019 - Aug 2020"))).toEqual(["Aug 2020"]);
});

// ---- swaps the first version of this patch still accepted -------------------

test("a role heading inherits the most recent employer heading, even after a bullet list", () => {
  const body = [
    heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"),
    "\\begin{itemize}\n\\item Shipped things\n\\end{itemize}",
    // Beta's Engineer dates under Alpha, in a second role heading with no employer line of its own.
    "\\headingIt{Engineer}{Sep 2020 - Jan 2022}",
  ];
  expect(dates(career, ...body)).toEqual(["Sep 2020", "Jan 2022"]);
  // The same position with Alpha's own second role is fine.
  expect(run(career, heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"), "\\headingIt{Lead}{Feb 2022 - Present}")).toEqual([]);
});

test("a new section ends the employer a role heading inherits", () => {
  const body = (title: string, range: string) => [
    "\\section{Experience}",
    heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"),
    "\\section{Projects}",
    `\\headingIt{${title}}{${range}}`,
  ];
  // Not under Alpha any more, and "Engineer" names two entries (Alpha's and Beta's),
  // so nothing says whose dates these are.
  expect(dates(career, ...body("Engineer", "Sep 2020 - Jan 2022"))).toEqual(["Sep 2020", "Jan 2022"]);
  expect(dates(career, ...body("Engineer", "Mar 2019 - Aug 2020"))).toEqual(["Mar 2019", "Aug 2020"]);
  // A title that names one entry is enough.
  expect(dates(career, ...body("Lead", "Feb 2022 - Present"))).toEqual([]);
  expect(dates(career, ...body("Lead", "Mar 2019 - Aug 2020"))).toEqual(["Mar 2019", "Aug 2020"]);
});

test("a role heading with an employer in scope keeps it, even when another employer heading follows directly", () => {
  const run2 = (...blocks: string[]) => dates(career, "\\section{Experience}", ...blocks);
  // Alpha's second role with Beta's dates, then Beta's own block right below it: still Alpha's role.
  expect(run2("\\headingBf{Alpha}{}\n\\headingIt{Lead}{Feb 2022 - Present}",
    "\\headingIt{Engineer}{Sep 2020 - Jan 2022}\n\\headingBf{Beta}{}\n\\headingIt{Engineer}{}")).toEqual(["Sep 2020", "Jan 2022"]);
});

test("a role heading above its employer heading takes that employer", () => {
  const above = (role: string, employer: string, range: string) =>
    `\\section{Experience}\n\\headingIt{${role}}{${range}}\n\\headingBf{${employer}}{}`;
  expect(run(career, above("Engineer", "Alpha", "Mar 2019 - Aug 2020"))).toEqual([]);
  expect(run(career, above("Engineer", "Beta", "Sep 2020 - Jan 2022"))).toEqual([]);
  // Beta's dates on Alpha's Engineer entry, in either order of the two headings.
  expect(dates(career, above("Engineer", "Alpha", "Sep 2020 - Jan 2022"))).toEqual(["Sep 2020", "Jan 2022"]);
  expect(dates(career, above("Engineer", "Beta", "Mar 2019 - Aug 2020"))).toEqual(["Mar 2019", "Aug 2020"]);
  expect(dates(career, "\\section{Experience}\n\\headingIt{Engineer}{Sep 2020 - Jan 2022}\n\\headingBf{Alpha}{}")).toEqual(["Sep 2020", "Jan 2022"]);
});

// ---- promotions, and what counts as "Present" --------------------------------

test("a tenure on the employer heading may span two separately dated role entries", () => {
  const nested = `## Work Experience

### Alpha
#### Engineer
**Dates:** March 2019 - August 2020
#### Lead
**Dates:** February 2022 - Current
`;
  for (const mcd of [career, nested]) {
    expect(run(mcd, "\\headingBf{Alpha}{Mar 2019 - Present}\n\\headingIt{Lead}{}")).toEqual([]);
    expect(run(mcd, "\\headingBf{Alpha}{Mar 2019 - Present}\n\\headingIt{Engineer}{}")).toEqual([]);
    // Both endpoints inside one role's entry is still a role given another role's dates.
    expect(dates(mcd, "\\headingBf{Alpha}{Mar 2019 - Aug 2020}\n\\headingIt{Lead}{}")).toEqual(["Mar 2019", "Aug 2020"]);
    // A tenure that starts in a month no entry of that employer has is still wrong.
    expect(dates(mcd, "\\headingBf{Alpha}{Mar 2018 - Present}\n\\headingIt{Lead}{}")).toEqual(["Mar 2018"]);
  }
});

test("a role heading's own date does not get the tenure allowance", () => {
  expect(dates(career, "\\headingBf{Alpha}{Mar 2019 - Present}\n\\headingIt{Lead}{}", "\\headingIt{Engineer}{Mar 2019 - Present}")).toEqual(["Present"]);
});

test("\"now\" or \"current\" in running text does not make an ended role open-ended", () => {
  const ended = `## Work Experience

### Engineer -- Alpha
**Dates:** March 2019 - August 2020
- Cut build time; this is now the standard, and the current process too
`;
  expect(dates(ended, heading("Alpha", "Engineer", "Mar 2019 - Present"))).toEqual(["Present"]);
  expect(run(ended, heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"))).toEqual([]);
});

test.each([
  "- Present findings to the board each quarter",
  "- Present at conferences; Focus: current",
  "Asked to present the results, and now the standard",
  "- Presented the roadmap | Current practice",
  "- Moved the fleet from Server 2012 to current Azure regions",
  "- Ran the 2015 audit through present day controls",
])("a bullet or sentence that merely starts with or contains Present or Current does not end a range (%#)", (line) => {
  const ended = `## Work Experience\n\n### Engineer -- Alpha\n**Dates:** March 2019 - August 2020\n${line}\n`;
  expect(dates(ended, heading("Alpha", "Engineer", "Mar 2019 - Present"))).toEqual(["Present"]);
  expect(run(ended, heading("Alpha", "Engineer", "Mar 2019 - Aug 2020"))).toEqual([]);
});

test.each([
  "**Dates:** March 2019 - Present",
  "**Dates:** March 2019 through Current",
  "**Dates:** March 2019 until Current",
  "**Start:** March 2019\n**End:** Current",
  "March 2019 - Today",
  "| Engineer | Alpha | March 2019 | Present |",
])("an open end after a separator or label still reads as Present (%#)", (line) => {
  const mcd = `## Work Experience\n\n### Engineer -- Alpha\n${line}\n`;
  expect(run(mcd, heading("Alpha", "Engineer", "Mar 2019 - Present"))).toEqual([]);
});
