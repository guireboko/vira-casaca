import { Ajv } from "ajv";
import { Ajv2019 } from "ajv/dist/2019.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { Json, JsonObject } from "../src/json.js";

/** A validator that shares nothing with the tool except the Ajv package. */
export function validator(schema: Json, draft = "07"): (value: Json) => boolean {
  const Class = draft === "2020-12" ? Ajv2020 : draft === "2019-09" ? Ajv2019 : Ajv;
  const validate = new Class({ strict: false, logger: false, ownProperties: true }).compile(schema as JsonObject);
  return (value) => validate(value) as boolean;
}
