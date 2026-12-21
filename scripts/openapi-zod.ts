/**
 * Adds `.openapi()` to zod before any schema module loads. With zod 4 the method only reaches schemas
 * created after this runs, so generate-openapi.ts imports this file first.
 */
import { extendZodWithOpenApi } from "@asteasolutions/zod-to-openapi";
import { z } from "zod";

extendZodWithOpenApi(z);
