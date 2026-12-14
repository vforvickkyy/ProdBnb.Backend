import { Request, Response } from "express";
import { ok } from "../../utils/respond";
import { SearchLocationsQuery } from "./search.schema";
import { listCityPages, searchLocations } from "./search.service";
import { getVocab, smartSearch, suggest } from "./smartSearch";

export async function getCityPages(_req: Request, res: Response): Promise<void> {
  ok(res, await listCityPages());
}

export async function getSearchResults(req: Request, res: Response): Promise<void> {
  const query = req.valid!.query as SearchLocationsQuery;
  // A sentence, or a picked kind of space, goes through smart search (which loosens an empty search).
  if (query.q || (query.space_type_ids && query.space_type_ids.length > 0)) {
    const { data, total, understood } = await smartSearch({ ...query, q: query.q ?? "" });
    ok(res, data, 200, { page: query.page, pageSize: query.pageSize, total, understood });
    return;
  }
  const { data, total } = await searchLocations(query);
  ok(res, data, 200, { page: query.page, pageSize: query.pageSize, total });
}

/** `GET /v1/search/suggest?q=` -- what to show under the search bar while someone types. */
export async function getSuggestions(req: Request, res: Response): Promise<void> {
  const { q } = req.valid!.query as { q: string };
  ok(res, await suggest(q));
}

/** `GET /v1/space-types` -- every kind of space, grouped, with the other words people use for each. */
export async function getSpaceTypes(_req: Request, res: Response): Promise<void> {
  const { spaceTypes } = await getVocab();
  res.set("Cache-Control", "public, max-age=300");
  ok(res, spaceTypes);
}

/**
 * `GET /v1/search/places` -- the places search knows and how wide each is ("Chandigarh" = 25 km, the tricity),
 * with how many listings are in each. Apps keep this list to suggest places instantly.
 */
export async function getSearchPlaces(_req: Request, res: Response): Promise<void> {
  const { places } = await getVocab();
  res.set("Cache-Control", "public, max-age=300");
  ok(res, places);
}
