// The JSON Schemas of a Project's files, made from the Link's schema and,
// for what a Template keeps in which file, the table of sides
// (link-sides.ts).

import { z } from "zod";

import { newestOf, releaseFormats } from "./formats.ts";
import { versionMark } from "./format-newer.ts";
import { jsonObject, linkApp, linkFileName, linkSchema } from "./link.ts";
import { localFileName } from "./link-files.ts";
import { linkSides, listedInApps } from "./link-sides.ts";

import type { Formats } from "./formats.ts";
import type { Json } from "./http/send.ts";
import type { JsonObject } from "./link.ts";
import type { FieldSides } from "./link-sides.ts";

/**
 * azine.json's JSON Schema, made from the schema `readLinkText` reads it with.
 * It describes the file as a person writes it:
 *
 * - every object takes keys it doesn't name, as the reader keeps them;
 * - an App's entry holds `path` or `from`, not both (`withSourcePaths`);
 * - each pattern matches as the reader's does, whatever the letters' case:
 *   JSON Schema's `pattern` takes no flags, so `caseless` spells the `i`
 *   flag out.
 *
 * - where the Project is deployed (its ID, the Azure part of `stages`) is
 *   required unless `template` is true: a Template has it in its local file.
 *
 * What only code checks (a schedule Azure takes, an App setting's range)
 * stays out: the schema allows a file the reader may still refuse, never
 * the other way round.
 */
export function linkJsonSchema(formats: Formats = releaseFormats): JsonObject {
  const { schema, elsewhere } = withoutLocalRequired(wholeSchema(formats), linkSides);

  return { ...schema, title: linkFileName, description: "An azine Project: its Apps and where each Stage's resources are.", if: { properties: { template: { const: true } }, required: ["template"] }, else: elsewhere };
}

/** The JSON Schema of a Template's local file: the fields the table of sides gives it, with the rules `linkJsonSchema` gives azine.json's. An App's entry may hold every field, as one that moved is whole here. */
export function localFileJsonSchema(formats: Formats = releaseFormats): JsonObject {
  const local = localPart(wholeSchema(formats), linkSides);
  const fields = Object.fromEntries(Object.entries(jsonObject.parse(local.properties)).filter(([field]) => !listedInApps.includes(field)));

  return { ...local, properties: fields, title: localFileName, description: "Where an azine Template is deployed: its Project ID, its resources in Azure and its CI. The rest is in azine.json beside it. Do not commit this file." };
}

/** The Link's schema as JSON Schema. */
function wholeSchema(formats: Formats): JsonObject {
  const schema = z.toJSONSchema(linkSchema, {
    io: "input",
    override: ({ zodSchema, jsonSchema }) => {
      // The descriptions mark code with backticks for the reference page: editors show `markdownDescription` as Markdown, `description` as plain text.
      if (jsonSchema.description?.includes("`") === true) {
        jsonSchema.markdownDescription = jsonSchema.description;
        jsonSchema.description = jsonSchema.description.replaceAll("`", "");
      }

      if (zodSchema === versionMark) {
        delete jsonSchema.minimum;
        delete jsonSchema.maximum;
        jsonSchema.type = "number";
        jsonSchema.const = newestOf(formats, "azine.json");
        // The mark is shared with the env record's (`versionMark`), so its description is azine.json's alone here.
        jsonSchema.description = "The version of the file's format, not of azine. azine writes it. An azine that is older than the file does not change it (FORMAT_NEWER).";

        return;
      }

      if (zodSchema !== linkApp) return;

      jsonSchema.required = (jsonSchema.required ?? []).filter((key) => key !== "path");
      jsonSchema.oneOf = [{ required: ["path"] }, { required: ["from"] }];
    },
  });

  return jsonObject.parse(patternsCaseless(jsonObject.parse(JSON.parse(JSON.stringify(schema)))));
}

const required = z.array(z.string()).catch([]);

const isObjectSchema = (schema: Json | undefined): schema is JsonObject => jsonObject.safeParse(schema).data?.type === "object";

/** An object's schema without the fields of the local file, or that hold some, in `required`; and `elsewhere`, the schema that requires them. */
type WithoutLocal = { schema: JsonObject; elsewhere: JsonObject };

function withoutLocalRequired(schema: JsonObject, sides: FieldSides): WithoutLocal {
  const properties = { ...jsonObject.catch({}).parse(schema.properties) };
  const nested: JsonObject = {};
  const isLocal = (key: string) => sides[key]?.side === "local" || (sides[key]?.side === "split" && isObjectSchema(properties[key]));

  for (const [key, own] of Object.entries(sides)) {
    const field = properties[key];

    if (own.side !== "split" || !isObjectSchema(field)) continue;

    const parts = withoutLocalRequired(field, own.fields);

    properties[key] = parts.schema;

    if (Object.keys(parts.elsewhere).length > 0) nested[key] = parts.elsewhere;
  }

  const all = required.parse(schema.required);
  const kept = all.filter((key) => !isLocal(key));
  const moved = all.filter(isLocal);
  const { required: _required, ...rest } = schema;

  return {
    schema: { ...rest, properties, ...(kept.length > 0 && { required: kept }) },
    elsewhere: { ...(moved.length > 0 && { required: moved }), ...(Object.keys(nested).length > 0 && { properties: nested }) },
  };
}

/** An object's schema with the local file's fields alone. */
function localPart(schema: JsonObject, sides: FieldSides): JsonObject {
  const properties = Object.fromEntries(
    Object.entries(jsonObject.catch({}).parse(schema.properties)).flatMap(([key, field]): [string, Json][] => {
      const own = sides[key];

      if (own === undefined || own.side === "committed") return [];

      if (own.side !== "split") return [[key, field]];

      return [[key, isObjectSchema(field) ? localPart(field, own.fields) : withNameAlone(jsonObject.parse(field))]];
    }),
  );

  // `apps` is there only where an App has something to say in it.
  const kept = required.parse(schema.required).filter((key) => isObjectSchema(properties[key]) || (Object.hasOwn(properties, key) && sides[key]?.side !== "split"));
  const { required: _required, ...rest } = schema;

  return { ...rest, properties, ...(kept.length > 0 && { required: kept }) };
}

/** `apps`'s schema with each entry's name required alone: the rest of an App is in azine.json. */
function withNameAlone(schema: JsonObject): JsonObject {
  const { oneOf: _oneOf, ...entry } = jsonObject.parse(schema.items);

  return { ...schema, items: { ...entry, required: ["name"] } };
}

const patternText = z.string();

/** `value` with every `pattern` string under it read by `caseless`. */
function patternsCaseless(value: Json): Json {
  if (Array.isArray(value)) return value.map(patternsCaseless);

  const object = jsonObject.safeParse(value).data;

  if (object === undefined) return value;

  return Object.fromEntries(
    Object.entries(object).map(([key, inner]) => {
      const pattern = key === "pattern" ? patternText.safeParse(inner).data : undefined;

      return [key, pattern === undefined ? patternsCaseless(inner) : caseless(pattern)];
    }),
  );
}

const letter = /\p{L}/u;

/** The letter in its other case, or "" for none. */
function otherCase(char: string): string {
  const other = char === char.toLowerCase() ? char.toUpperCase() : char.toLowerCase();

  return other === char || other.length !== 1 ? "" : other;
}

/** The escape at `at` in `source`: `\p{…}` whole, else the backslash and the one character after it. */
function escapeAt(source: string, at: number): string {
  return /^\\[pP]\{[^}]*\}/u.exec(source.slice(at))?.[0] ?? source.slice(at, at + 2);
}

/** A class's body (between `[` and `]`, a leading `^` left out) with each letter's and letter range's other case it lacks put first. */
function classCaseless(body: string): string {
  const added: string[] = [];

  for (let at = 0; at < body.length; at++) {
    const char = body.charAt(at);

    if (char === "\\") {
      at += escapeAt(body, at).length - 1;
      continue;
    }

    if (!letter.test(char)) continue;

    const end = body.charAt(at + 2);
    const ranged = body.charAt(at + 1) === "-" && letter.test(end);
    const [low, high] = [otherCase(char), otherCase(ranged ? end : char)];
    const other = low === "" || high === "" ? "" : ranged ? `${low}-${high}` : low;

    if (other !== "" && !body.includes(other) && !added.includes(other)) added.push(other);

    at += ranged ? 2 : 0;
  }

  return added.join("") + body;
}

/**
 * `source`, a pattern read with the `i` flag, as one that matches the same
 * without it: each letter outside a class becomes a class of both cases,
 * and a class gains the other case of each letter and letter range it
 * lacks. Escapes (`\.`, `\p{L}`) are kept as they are.
 */
export function caseless(source: string): string {
  let out = "";

  for (let at = 0; at < source.length; at++) {
    const char = source.charAt(at);

    if (char === "\\") {
      const escape = escapeAt(source, at);

      out += escape;
      at += escape.length - 1;
    } else if (char === "[") {
      const negated = source.charAt(at + 1) === "^";
      let end = at + (negated ? 2 : 1);

      while (end < source.length && source.charAt(end) !== "]") end += source.charAt(end) === "\\" ? escapeAt(source, end).length : 1;

      out += `[${negated ? "^" : ""}${classCaseless(source.slice(at + (negated ? 2 : 1), end))}]`;
      at = end;
    } else {
      const other = letter.test(char) ? otherCase(char) : "";

      out += other === "" ? char : `[${char}${other}]`;
    }
  }

  return out;
}
